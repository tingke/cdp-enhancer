#!/usr/bin/env node
/**
 * CLI 入口。Electron 外壳就位之前，用它驱动与验证全链路。
 *
 *   node src/cli.js scan [--json]
 *   node src/cli.js serve [--port 47311]           启动控制面常驻
 *   node src/cli.js enhance <appId|名称|路径> [--force]
 *   node src/cli.js restore <appId>
 *   node src/cli.js status
 *   node src/cli.js probe <port>                   端口归属校验
 */
import { createLogger, setLevel } from './shared/log.js';
import { CONTROL_PORT_DEFAULT } from './shared/constants.js';
import { ControlPlane } from './main/control-plane.js';
import { PluginHost } from './main/plugin-host.js';
import { SessionManager } from './main/session.js';
import { scanApps, verifyPortOwnership } from './main/scanner.js';
import { getJson, readState } from './main/util.js';

const log = createLogger('cli');

/** 组装宿主：控制面 + 插件 + 会话管理 */
async function boot({ port, withPlugins = true }) {
  const control = new ControlPlane();
  const pluginHost = withPlugins ? new PluginHost({ controlPlane: control }) : null;
  const sessions = new SessionManager({ controlPlane: control, pluginHost });
  control.context = {
    sessions,
    pluginHost,
    scan: () => sessions.scan(),
    emit: (msg) => log.info(`事件: ${JSON.stringify(msg).slice(0, 200)}`),
  };
  await control.start(port);

  if (pluginHost) {
    // 必须是数组：main 插件拿它当 sessions.map(...) 用。
    // 早先这里给的是 sessions.status()（{sessions, orphans} 对象），
    // 结果 CLI 模式下 host-heartbeat 一启动就报 "sessions.map is not a function"。
    pluginHost.getSessionsHook = () => sessions.status().sessions;
    pluginHost.getCdpHook = (appId) => sessions.getCdpHandle(appId);
    const { plugins, errors } = await pluginHost.load();
    if (plugins.length) console.log(`  插件   ${plugins.map((p) => p.id).join(', ')}`);
    if (errors.length) console.log(`  ⚠️ 插件校验失败: ${errors.join(' | ')}`);
    await pluginHost.startMain();
    sessions.enableHotReload();
  }
  return { control, sessions, pluginHost };
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

const GRADE_LABEL = { A: 'A 可增强', B: 'B 调试态', C: 'C 不可用' };

async function cmdScan({ flags }) {
  const apps = await scanApps({ useCache: !flags.noCache });
  if (flags.json) {
    console.log(JSON.stringify(apps, null, 2));
    return;
  }
  console.log(`\n扫描到 ${apps.length} 个应用：\n`);
  console.log('  等级      名称                           内核            Chromium  状态');
  console.log('  ' + '-'.repeat(84));
  for (const a of apps) {
    const kernel =
      a.kernel === 'electron'
        ? `Electron ${a.electron ?? '?'}`
        : a.kernel === 'cef'
          ? 'CEF'
          : a.kernel;
    const state = a.isSelf ? '自身' : a.running ? (a.debugPort ? `端口 ${a.debugPort}` : '运行中') : '未运行';
    console.log(
      `  ${GRADE_LABEL[a.grade].padEnd(10)}${a.name.padEnd(30)}${kernel.padEnd(16)}${String(a.chromium ?? '-').padEnd(10)}${state}`,
    );
    if (flags.verbose) console.log(`            └ ${a.reason}`);
  }
  console.log('');
}

async function cmdProbe({ positional }) {
  const port = Number(positional[0]);
  if (!port) {
    console.error('用法: node src/cli.js probe <port>');
    process.exit(1);
  }
  const apps = await scanApps();
  for (const app of apps) {
    if (app.grade === 'C') continue;
    const r = await verifyPortOwnership(port, app, { getJson });
    if (r.score > 0) {
      console.log(`${r.ok ? '✅' : '⚠️ '} ${app.name}: 得分 ${r.score} · ${r.reason}`);
      console.log(`   Browser=${r.browser} UA=${r.userAgent} pages=${r.pages}`);
    }
  }
}

async function cmdServe({ flags }) {
  const { control, sessions } = await boot({ port: Number(flags.port ?? CONTROL_PORT_DEFAULT) });
  const origin = control.origin;

  console.log(`\n  ${'CDP Enhancer'} 控制面已启动`);
  console.log(`  地址   ${origin}`);
  console.log(`  令牌   ${control.token}`);
  console.log(`\n  API:`);
  console.log(`    GET  /api/apps      扫描本机可增强应用`);
  console.log(`    GET  /api/plugins   已加载插件`);
  console.log(`    POST /api/enhance   { appId }`);
  console.log(`    POST /api/inject    { appId, targetId? }`);
  console.log(`    GET  /api/status    会话状态`);
  console.log(`    GET  /api/logs?tail=N\n`);

  const shutdown = async () => {
    console.log('\n正在清理注入…');
    await sessions.pluginHost?.stopWatch();
    await sessions.pluginHost?.stopMain();
    await sessions.restoreAll({ relaunch: flags.restore === true });
    await control.stop();
    process.exit(0);
  };
  control.context.shutdown = shutdown;
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdEnhance({ flags, positional }) {
  const { control, sessions, pluginHost } = await boot({ port: Number(flags.port ?? CONTROL_PORT_DEFAULT) });

  const target = positional[0];
  if (!target) {
    console.error('用法: node src/cli.js enhance <appId|名称|路径>');
    process.exit(1);
  }
  const r = await sessions.enhance(target, { forceRelaunch: flags.force === true });
  console.log(JSON.stringify(r, null, 2));

  if (!flags.once) {
    console.log('\n保持连接中（Ctrl+C 结束，注入会被清理但应用不重启）…');
    const shutdown = async () => {
      await pluginHost?.stopWatch();
      await pluginHost?.stopMain();
      await sessions.restoreAll({ relaunch: flags.restore === true });
      await control.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } else {
    await pluginHost?.stopMain();
    await sessions.restoreAll({ relaunch: false });
    await control.stop();
  }
}

async function cmdStatus() {
  const apps = await scanApps();
  const enhanced = apps.filter((a) => a.debugPort);
  if (!enhanced.length) {
    console.log('当前没有处于调试态的应用。');
    return;
  }
  for (const a of enhanced) {
    const r = await verifyPortOwnership(a.debugPort, a, { getJson });
    console.log(`${a.name} · 端口 ${a.debugPort} · ${r.ok ? '归属校验通过' : r.reason}`);
  }
}

/** 读取正在运行的宿主（GUI 或 serve）的端口与令牌 */
function hostInfo() {
  const st = readState();
  if (!st.controlPort || !st.controlToken) {
    throw new Error('没有正在运行的增强宿主。先执行 pnpm app 或 pnpm serve。');
  }
  return { port: st.controlPort, token: st.controlToken, pid: st.controlPid };
}

/** 与正在运行的宿主对话：node src/cli.js host <status|apps|plugins|logs|enhance|restore> */
async function cmdHost({ positional, flags }) {
  const { port, token, pid } = hostInfo();
  const base = `http://127.0.0.1:${port}`;
  const [action = 'status', arg] = positional;

  const get = async (p) => {
    const res = await fetch(`${base}${p}`, { headers: { 'x-cde-token': token } });
    return res.json();
  };
  const post = async (p, body) => {
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cde-token': token },
      body: JSON.stringify(body ?? {}),
    });
    return res.json();
  };

  console.log(`宿主 pid=${pid} ${base}`);
  let out;
  switch (action) {
    case 'status':
      out = await get('/api/status');
      break;
    case 'apps': {
      out = await get('/api/apps');
      if (!flags.json && Array.isArray(out.apps)) {
        const ab = out.apps.filter((a) => a.grade !== 'C');
        console.log(`\nA/B 级目标 ${ab.length} 个：`);
        for (const a of ab) {
          console.log(
            `  ${a.grade} | ${a.name.padEnd(24)} | ${String(a.kernel).padEnd(9)} | electron ${String(a.electron ?? '-').padEnd(8)} | ${a.running ? '运行中' : '未运行'}`,
          );
        }
        return;
      }
      break;
    }
    case 'plugins':
      out = await get('/api/plugins');
      break;
    case 'logs':
      out = await get(`/api/logs?tail=${flags.tail ?? 60}`);
      if (Array.isArray(out.logs)) {
        for (const l of out.logs.slice(-Number(flags.tail ?? 60))) {
          console.log(`  ${new Date(l.at).toISOString().slice(11, 23)} ${l.level.toUpperCase().padEnd(5)} [${l.scope}] ${l.text}`);
        }
        return;
      }
      break;
    case 'enhance':
      if (!arg) throw new Error('用法: node src/cli.js host enhance <appId>');
      out = await post('/api/enhance', { appId: arg, forceRelaunch: flags.force === true });
      break;
    case 'inject':
      out = await post('/api/inject', { appId: arg });
      break;
    case 'restore':
      out = await post('/api/restore', { appId: arg });
      break;
    case 'stop':
      // 让宿主自行退出：退出时它会还原全部增强
      out = await post('/api/shutdown', {});
      break;
    default:
      throw new Error(`未知 host 子命令: ${action}`);
  }
  console.log(JSON.stringify(out, null, 2));
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  if (flags.debug) setLevel('debug');
  const [cmd = 'scan'] = positional;
  const ctx = { flags, positional: positional.slice(1) };

  switch (cmd) {
    case 'scan':
      return cmdScan(ctx);
    case 'probe':
      return cmdProbe(ctx);
    case 'serve':
      return cmdServe(ctx);
    case 'enhance':
      return cmdEnhance(ctx);
    case 'status':
      return cmdStatus();
    case 'host':
      return cmdHost(ctx);
    default:
      console.error(`未知命令: ${cmd}`);
      process.exit(1);
  }
}

main().catch((e) => {
  log.error(e.stack ?? e.message);
  process.exit(1);
});
