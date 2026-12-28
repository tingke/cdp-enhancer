#!/usr/bin/env node
/**
 * 性能优化（事件推送 / 自适应轮询 / 插件缓存）与 match 语义回归测试。
 *
 * 不起 Electron，全部在临时目录里跑：
 *  ① sessionDigest：同状态同指纹、变角色/URL/失败计数变指纹、target 顺序无关
 *  ② pollDelayMs：静默轮数阈值前后分别取 FAST / SLOW
 *  ③ PluginHost 目录签名缓存：签名未变复用同一条校验记录（不重跑 src 树），
 *     manifest 变化 / 停用状态变化照常生效
 *  ④ match 语义：OR 子串匹配、大小写不敏感、host 按 URL、空值/未知键校验拒绝、
 *     app 缺失时放行
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginHost } from '../apps/desktop/src/main/plugin-host.js';
import { pollDelayMs, sessionDigest } from '../apps/desktop/src/main/session.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cde-perf-push-'));
process.env.HOME = tmp;
process.env.CDE_DEV_ORIGIN = 'http://127.0.0.1:1'; // 死端口：探活立即失败，不碰本机 5180
process.env.CDE_APP_SUPPORT_DIR = path.join(tmp, 'app-support');
fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

// —— ① sessionDigest ——

function fakeSession(targets, extra = {}) {
  return {
    app: { id: 'com.test.app' },
    port: 9600,
    targets: new Map(
      targets.map(([id, rec]) => [
        id,
        { injectedRole: 'main', lastResult: { ok: true }, target: { url: 'https://x/y' }, ...rec },
      ]),
    ),
    portFailures: 0,
    ...extra,
  };
}

const d1 = sessionDigest(fakeSession([['aaaa-bbbb', {}]]));
check('同状态 → 同指纹', d1 === sessionDigest(fakeSession([['aaaa-bbbb', {}]])));
check(
  '角色变化 → 指纹变化',
  d1 !== sessionDigest(fakeSession([['aaaa-bbbb', { injectedRole: 'aux' }]])),
);
check(
  '注入失败 → 指纹变化',
  d1 !== sessionDigest(fakeSession([['aaaa-bbbb', { lastResult: { ok: false } }]])),
);
check(
  '端口失败计数 → 指纹变化',
  d1 !== sessionDigest(fakeSession([], { portFailures: 2 })),
);
check(
  'URL 变化 → 指纹变化',
  d1 !==
    sessionDigest(fakeSession([['aaaa-bbbb', { target: { url: 'https://x/z' } }]])),
);
const t1 = fakeSession([
  ['id-1111', {}],
  ['id-2222', { injectedRole: 'aux' }],
]);
const t2 = fakeSession([
  ['id-2222', { injectedRole: 'aux' }],
  ['id-1111', {}],
]);
check('target 顺序无关', sessionDigest(t1) === sessionDigest(t2));

// —— ② pollDelayMs ——

check('静默 0 轮 → FAST(2000)', pollDelayMs(0) === 2000);
check('静默 7 轮 → FAST(2000)', pollDelayMs(7) === 2000);
check('静默 8 轮 → SLOW(6000)', pollDelayMs(8) === 6000);
check('静默 99 轮 → SLOW(6000)', pollDelayMs(99) === 6000);

// —— ③ PluginHost 目录签名缓存 ——

const pluginsRoot = path.join(tmp, 'plugins');
const pdir = path.join(pluginsRoot, 'com.test.a');
fs.mkdirSync(path.join(pdir, 'dist'), { recursive: true });
fs.writeFileSync(
  path.join(pdir, 'manifest.json'),
  JSON.stringify({ id: 'com.test.a', name: '测试插件', version: '1.0.0', apiVersion: 1 }),
);
fs.writeFileSync(
  path.join(pdir, 'dist', '.build-info.json'),
  JSON.stringify({ builtAt: new Date().toISOString() }),
);

const host = new PluginHost({
  dirs: [pluginsRoot],
  stateFile: path.join(tmp, 'plugin-state.json'),
  trashDir: path.join(tmp, 'trash'),
  grantsFile: path.join(tmp, 'grants.json'),
});

const r1 = (await host.load()).plugins.find((p) => p.id === 'com.test.a');
const r2 = (await host.load()).plugins.find((p) => p.id === 'com.test.a');
check('签名未变 → 复用同一条校验记录（缓存命中）', r1 && r1 === r2);

// 停用状态属于「每次 load 重新应用」的动态字段：缓存命中也要如实反映
fs.writeFileSync(
  path.join(tmp, 'plugin-state.json'),
  JSON.stringify({ disabled: ['com.test.a'] }),
);
const r3 = (await host.load()).plugins.find((p) => p.id === 'com.test.a');
check('缓存命中时停用状态照常生效', r3 === r1 && r3.enabled === false);

// manifest 变化 → 签名变化 → 重新校验（新对象、新版本号）
fs.writeFileSync(
  path.join(pdir, 'manifest.json'),
  JSON.stringify({ id: 'com.test.a', name: '测试插件', version: '2.0.0', apiVersion: 1 }),
);
const r4 = (await host.load()).plugins.find((p) => p.id === 'com.test.a');
check('manifest 变化 → 缓存失效并取到新版本', r4 !== r3 && r4.version === '2.0.0');

// —— ④ match 语义（v0.1.2：空值/未知键 fail fast、缺 app 放行、面板过滤同源） ——

const matchRoot = path.join(tmp, 'match-plugins');
const mkMatch = (id, match) => {
  const dir = path.join(matchRoot, id);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id, name: id, version: '1.0.0', apiVersion: 1,
      ...(match === undefined ? {} : { match }),
      entry: { page: 'src/page.ts' },
    }),
  );
  fs.writeFileSync(path.join(dir, 'src', 'page.ts'), 'export default {};');
  fs.writeFileSync(path.join(dir, 'dist', 'page.mjs'), 'export const mountPage=()=>{};export default {};');
};
mkMatch('com.m.wb', { bundleId: 'com.tencent.workbuddy.mac' });
mkMatch('com.m.trae', { bundleId: 'TRAE', name: 'trae', host: 'trae.cn' }); // 大小写不敏感
mkMatch('com.m.free', {});
mkMatch('com.m.empty', { bundleId: '' }); // 空值 → 校验失败（fail fast）
mkMatch('com.m.badkey', { appId: 'x' }); // 未知键 → 校验失败

const mhost = new PluginHost({
  dirs: [matchRoot],
  stateFile: path.join(tmp, 'match-state.json'),
  trashDir: path.join(tmp, 'match-trash'),
  grantsFile: path.join(tmp, 'match-grants.json'),
});
const mres = await mhost.load();
const mloaded = mres.plugins.map((p) => p.id).sort();
check(
  '合法 match 插件装载、非法形状被拒',
  JSON.stringify(mloaded) === JSON.stringify(['com.m.free', 'com.m.trae', 'com.m.wb']) &&
    mres.errors.length === 2,
  `loaded=${JSON.stringify(mloaded)} errors=${JSON.stringify(mres.errors)}`,
);

const wbApp = { bundleId: 'com.tencent.workbuddy.mac', name: 'WorkBuddy' };
const idsIn = (app, url = null) => mhost.pagePlugins({ app, targetUrl: url }).map((p) => p.id).sort();
check(
  'WorkBuddy 会话：匹配 + 无 match 进载荷，其余排除',
  JSON.stringify(idsIn(wbApp)) === JSON.stringify(['com.m.free', 'com.m.wb']),
  JSON.stringify(idsIn(wbApp)),
);
check(
  'Trae 会话：OR 语义按 name 命中（大小写不敏感）',
  JSON.stringify(idsIn({ bundleId: 'cn.trae.ide', name: 'Trae CN' })) ===
    JSON.stringify(['com.m.free', 'com.m.trae']),
);
check(
  'host 维度按页面 URL 命中',
  JSON.stringify(idsIn({ bundleId: 'other.app', name: 'Other' }, 'https://trae.cn/ide')) ===
    JSON.stringify(['com.m.free', 'com.m.trae']),
);
check(
  'app/targetUrl 缺失 → 放行（不再静默吞掉带 match 的插件）',
  JSON.stringify(mhost.pagePlugins({}).map((p) => p.id).sort()) ===
    JSON.stringify(['com.m.free', 'com.m.trae', 'com.m.wb']),
);
check('matchesApp 空对象 = 无条件匹配', mhost.matchesApp({}, wbApp) === true);
check('matchesApp 非对象 = 无条件匹配', mhost.matchesApp(null, wbApp) === true);

// —— 收尾 ——

console.log(`\n性能与推送测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
