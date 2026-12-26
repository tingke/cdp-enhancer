import { spawn } from 'node:child_process';
import { createLogger } from '../shared/log.js';
import { CDP_PORT_MAX, CDP_PORT_MIN, TIMEOUT } from '../shared/constants.js';
import platform from './platform/index.js';
import {
  getJson,
  isPortFree,
  pidOnPort,
  readState,
  sleep,
  writeState,
} from './util.js';

const log = createLogger('launcher');

/** 从状态里取已分配的端口，没有则在池内找一个空闲的 */
export async function acquirePort(app) {
  const state = readState();
  const saved = state.apps?.[app.id]?.port;
  if (saved && !(await isPortFree(saved))) {
    log.debug(`${app.name} 复用已持久化端口 ${saved}`);
    return saved;
  }
  for (let p = CDP_PORT_MIN; p <= CDP_PORT_MAX; p += 1) {
    if (await isPortFree(p)) return p;
  }
  throw new Error(`CDP 端口池 ${CDP_PORT_MIN}-${CDP_PORT_MAX} 已耗尽`);
}

export function persistPort(app, port, extra = {}) {
  const state = readState();
  state.apps ??= {};
  state.apps[app.id] = { ...(state.apps[app.id] ?? {}), port, name: app.name, path: app.path, ...extra };
  writeState(state);
}

export function clearPersisted(app) {
  const state = readState();
  if (state.apps?.[app.id]) delete state.apps[app.id];
  writeState(state);
}

/**
 * 退出目标应用。三级降级的**形状随平台不同**（darwin: AppleScript → SIGTERM →
 * SIGKILL；win32: taskkill WM_CLOSE → taskkill /F /T；linux: SIGTERM → SIGKILL），
 * 实现全部收口在 platform 层；这里保持原签名与返回形状（{ ok, method }，
 * method ∈ not-running / applescript|taskkill|sigterm / sigkill|taskkill-force / failed），
 * session.js 不改就能用。
 */
export async function quitApp(app) {
  return platform.quitAppGraceful(app);
}

/**
 * 给目标应用构造一份干净的环境变量。
 *
 * 直接 `{...process.env}` 是错的：宿主从终端启动时会继承一堆开发工具注入的变量，
 * 其中 NODE_OPTIONS 最致命 —— 它常被写成 `--require /path/to/shim.cjs`，
 * 而目标应用（也是 Electron/Node 内核）会照单全收去 require 那个文件。
 * 实测：带上本机终端里的 NODE_OPTIONS 后，Obsidian 的渲染/GPU 子进程全部起不来，
 * 表现是「应用拉起来了但调试端口永远不就绪」，极难排查。
 *
 * 另外反过来也要补：从 Finder 双击启动时 PATH 是不完整的（拿不到 /usr/local/bin
 * 这类 shell 才有的路径），所以这里显式补全，而不是听天由命。
 */
const ENV_DENY = [
  /^NODE_OPTIONS$/i,
  /^NODE_REPL_/i,
  /^ELECTRON_RUN_AS_NODE$/i,
  /^ELECTRON_NO_ATTACH_CONSOLE$/i,
  /^ELECTRON_ENABLE_LOGGING$/i,
  /^CODEBUDDY_/i,
  /^CLAUDE_/i,
  /^DYLD_/i,
  /^LD_PRELOAD$/i,
  /^__CF/,
];

export function spawnEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (ENV_DENY.some((re) => re.test(k))) continue;
    env[k] = v;
  }
  // PATH 前置段随平台（darwin 沿用原 DEFAULT_PATH；win32 为 null：沿用宿主 PATH）
  const pathPrepend = platform.defaultPathPrepend();
  if (pathPrepend) {
    env.PATH = env.PATH ? `${pathPrepend}:${env.PATH}` : pathPrepend;
  }
  env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
  return { ...env, ...extra };
}

/** 带调试参数拉起。GUI 环境下拿不到 shell 的 PATH，必须绝对路径 + 不经过 shell。 */
export function launchApp(app, port, extraArgs = []) {
  const args = [`--remote-debugging-port=${port}`, ...extraArgs];
  log.info(`拉起 ${app.name}: ${app.execPath} ${args.join(' ')}`);
  const child = spawn(app.execPath, args, {
    detached: true,
    stdio: 'ignore',
    shell: false,
    cwd: platform.spawnCwd(),
    env: spawnEnv(),
  });
  child.unref();
  return child;
}

export async function waitForPort(port, timeoutMs = TIMEOUT.portReady) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await getJson(`http://127.0.0.1:${port}/json/version`, 1200);
    if (v?.webSocketDebuggerUrl || v?.Browser) return v;
    await sleep(TIMEOUT.pollInterval);
  }
  return null;
}

/**
 * 确保目标处于「可附着」状态。
 * 幂等分支（采纳同类工具）：已开着调试端口且归属校验通过 → 零重启直连。
 */
export async function ensureEnhanced(app, { verifyOwnership, forceRelaunch = false } = {}) {
  if (!forceRelaunch && app.debugPort) {
    // 这个端口不是我们开的，归属校验用更严的门槛
    const check = await verifyOwnership(app.debugPort, app, { strict: true });
    if (check.ok) {
      log.info(`${app.name} 已在调试态（端口 ${app.debugPort}），零重启直连`);
      return { port: app.debugPort, reused: true, ownership: check };
    }
    log.warn(`${app.name} 端口 ${app.debugPort} 归属校验未通过：${check.reason}`);
  }

  const port = await acquirePort(app);
  const quit = await quitApp(app);
  if (!quit.ok) {
    return { ok: false, reason: `无法退出 ${app.name}：${quit.reason}`, quit };
  }
  await sleep(400);

  const child = launchApp(app, port);
  // 记下我们自己拉起的那个 pid：崩溃恢复时靠它判断进程是否还在
  const launchedPid = child.pid ?? null;
  const version = await waitForPort(port);
  if (!version) {
    // 最常见的一种失败：我们以为目标没在运行，于是又拉起一个，
    // 而目标有单实例锁 —— 新进程立刻自杀，端口永远不会开。
    const hint =
      quit.method === 'not-running'
        ? '。注意：本次是在「判定目标未运行」的前提下拉起的，若目标其实已在运行，' +
          '新实例会因单实例锁立即退出 —— 请检查进程枚举是否可用（ps / pgrep）'
        : '';
    return {
      ok: false,
      port,
      pid: launchedPid,
      quit,
      reason: `端口 ${port} 在 ${TIMEOUT.portReady}ms 内未就绪${hint}`,
    };
  }

  const check = await verifyOwnership(port, app);
  if (!check.ok) {
    // 走到这里说明「已经把它退掉、带调试参数重新拉起」之后才发现归属不匹配。
    // 如果就这么返回失败，用户的应用会停在「开着调试端口、却没被增强」的中间态，
    // 而且没有任何记录能把它还原回去。所以必须回滚成普通模式。
    log.error(`${app.name} 归属校验未通过，回滚为普通模式：${check.reason}`);
    const realPid = (await pidOnPort(port)) ?? launchedPid;
    await restoreApp({ ...app, pid: realPid, running: true }).catch((e) =>
      log.error(`回滚失败，${app.name} 可能仍处于增强模式: ${e.message}`),
    );
    return { ok: false, port, pid: realPid, reason: check.reason, ownership: check, version, rolledBack: true };
  }

  persistPort(app, port, { launchedAt: Date.now(), pid: launchedPid });
  return { ok: true, port, pid: launchedPid, reused: false, quit, ownership: check, version };
}

/** 还原：退出增强态实例，以普通模式重新打开 */
export async function restoreApp(app) {
  const quit = await quitApp(app);
  await sleep(400);
  // 同样要过一遍干净环境：还原后留下的不该是「带调试参数」的痕迹，
  // 也不该继承宿主终端里的钩子变量
  const child = spawn(app.execPath, [], {
    detached: true,
    stdio: 'ignore',
    shell: false,
    cwd: platform.spawnCwd(),
    env: spawnEnv(),
  });
  child.unref();
  clearPersisted(app);
  log.info(`${app.name} 已还原为普通模式`);
  return { ok: quit.ok, method: quit.method };
}
