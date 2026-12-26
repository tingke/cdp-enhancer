/**
 * macOS 平台实现。scanner / launcher 的既有 mac 逻辑**逐行原样迁入**（DESIGN 附录 H.2
 * 的硬约束：行为零变化，现有单测与 e2e 全靠它）。
 *
 * 本模块只暴露平台能力；三级分类（A/B/C）、reason 措辞、端口归属打分仍在
 * scanner.js —— 平台层只负责「发现候选 + 读内核证据 + 进程/退出/路径」。
 *
 * 对外接口见 index.js：
 *   id / appDataRoot / scanInstalledApps / quitAppGraceful / killTree /
 *   listProcesses / pidOnPort / chromeCandidates / spawnCwd /
 *   defaultPathPrepend / pathMatchesUrl
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../../shared/log.js';
import { APP_ID, TIMEOUT } from '../../shared/constants.js';
import {
  exists,
  isPidAlive,
  parsePsLines,
  readArch,
  readPlist,
  safeReaddir,
  scanBinary,
  waitExit,
} from '../util.js';

const execFileAsync = promisify(execFile);
const log = createLogger('launcher'); // 退出链路的日志沿用 launcher 作用域，排障时好认

// ================================================================= ==
// 已安装应用发现（原 scanner.js 的 mac 逻辑，逐行未动）
// ================================================================= ==

/** 严格版：必须同时出现 Chrome 与 Electron 版本 */
const ELECTRON_RE = /Chrome\/(\d+)\.([\d.]+)\s+Electron\/([\d.]+)/;
/** 宽松版：只有 Chrome 版本（CEF / NW.js / 重命名框架） */
const CHROME_RE = /Chrome\/(\d+)\.([\d.]+)/;
/**
 * 引擎框架的体积下限。Paddle 这类第三方 SDK 也会内嵌一份老 Chromium
 * （实测 Fork 命中 "Paddle: Chrome/34.0.1847.116"），必须靠体积滤掉。
 * 真正的 Electron / Chromium 框架都在 100MB 以上。
 */
const MIN_ENGINE_BYTES = 20 * 1024 * 1024;

/** 扫描根。/Applications 下再探一层（有些工具装在子目录） */
function scanRoots() {
  const roots = ['/Applications', path.join(os.homedir(), 'Applications')];
  const dirs = [];
  for (const root of roots) {
    if (!exists(root)) continue;
    for (const entry of safeReaddir(root)) {
      const full = path.join(root, entry);
      if (entry.endsWith('.app')) dirs.push(full);
      else {
        // 一层子目录
        for (const sub of safeReaddir(full)) {
          if (sub.endsWith('.app')) dirs.push(path.join(full, sub));
        }
      }
    }
  }
  return [...new Set(dirs)];
}

/** 列出 app 内所有 *.framework 的主二进制 */
function frameworkBinaries(appPath) {
  const fwDir = path.join(appPath, 'Contents/Frameworks');
  const out = [];
  for (const d of safeReaddir(fwDir)) {
    if (!d.endsWith('.framework')) continue;
    const base = d.replace(/\.framework$/, '');
    const versionsDir = path.join(fwDir, d, 'Versions');
    for (const v of safeReaddir(versionsDir)) {
      if (v === 'Current') continue;
      const bin = path.join(versionsDir, v, base);
      try {
        const st = fs.statSync(bin);
        if (st.isFile() && st.size >= MIN_ENGINE_BYTES) out.push({ name: base, file: bin });
      } catch {
        /* 忽略 */
      }
    }
  }
  // 没有 Versions 子目录的框架（部分 CEF 分发）
  if (!out.length) {
    for (const d of safeReaddir(fwDir)) {
      if (!d.endsWith('.framework')) continue;
      const base = d.replace(/\.framework$/, '');
      const bin = path.join(fwDir, d, base);
      try {
        const st = fs.statSync(bin);
        if (st.isFile() && st.size >= MIN_ENGINE_BYTES) out.push({ name: base, file: bin });
      } catch {
        /* 忽略 */
      }
    }
  }
  return out;
}

function hasRendererHelper(appPath) {
  const dir = path.join(appPath, 'Contents/Frameworks');
  return safeReaddir(dir).some((d) => /Helper \(Renderer\)\.app$/.test(d));
}

function hasAsar(appPath) {
  const dir = path.join(appPath, 'Contents/Resources');
  return safeReaddir(dir).some((f) => f.endsWith('.asar'));
}

function hasNwPackage(appPath) {
  const dir = path.join(appPath, 'Contents/Resources');
  return safeReaddir(dir).some((f) => f.endsWith('.nw'));
}

async function detectKernel(appPath, plist) {
  const evidence = [];
  let electron = null;
  let chromium = null;
  let kernel = null;
  let engine = null;

  const asar = hasAsar(appPath);
  const helper = hasRendererHelper(appPath);
  const nw = hasNwPackage(appPath);
  if (asar) evidence.push('app.asar');
  if (helper) evidence.push('Helper (Renderer)');
  if (nw) evidence.push('package.nw (NW.js)');
  // 单独出现不成立：Chromium 系 NSApplication 子类，Tauri 应用也可能带这个键
  if (plist?.NSPrincipalClass === 'BrowserCrApplication') evidence.push('NSPrincipalClass=BrowserCrApplication');

  const bins = frameworkBinaries(appPath);

  // 第一轮：严格匹配 Chrome + Electron。
  // 不能只用宽松正则 —— 二进制里大量存在不带 Electron 后缀的 UA 串，
  // 取第一个匹配会把 Electron 版本吞掉。
  for (const fw of bins) {
    const m = await scanBinary(fw.file, ELECTRON_RE);
    if (!m) continue;
    chromium = Number(m[1]);
    electron = m[3];
    engine = fw.name;
    evidence.push(`${fw.name}: Chrome/${m[1]}.${m[2]} Electron/${m[3]}`);
    kernel = 'electron';
    break;
  }

  // 第二轮：只有 Chrome 版本
  if (!kernel) {
    for (const fw of bins) {
      const m = await scanBinary(fw.file, CHROME_RE);
      if (!m) continue;
      chromium = Number(m[1]);
      engine = fw.name;
      evidence.push(`${fw.name}: Chrome/${m[1]}.${m[2]}`);
      kernel = /nwjs/i.test(fw.name) || nw ? 'nwjs' : /cef/i.test(fw.name) ? 'cef' : 'chromium';
      break;
    }
  }

  // 第三轮：拿不到版本时的弱判定，必须两条独立证据
  if (!kernel && asar && helper) {
    kernel = 'electron';
    evidence.push('弱判定：app.asar + Helper (Renderer)，未能读出版本');
  }
  if (!kernel && nw) {
    kernel = 'nwjs';
  }

  return { kernel, electron, chromium, evidence, engine };
}

/** 进程是否在运行：匹配 app 包内路径 */
function matchRunning(processes, appPath) {
  const needle = `${appPath}/`;
  return processes.find((p) => p.command.includes(needle)) ?? null;
}

function cacheKey(appPath) {
  try {
    const st = fs.statSync(appPath);
    return `${appPath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${appPath}:?`;
  }
}

/**
 * 扫描本机全部 .app，产出候选（不含三级分类 —— 分级与措辞由 scanner 统一给出）。
 * 原 inspectApp 的元数据 / 缓存 / 进程匹配逻辑逐行迁入，只有 grade 赋值移回 scanner。
 */
export async function scanInstalledApps({ procs, debugProcs, ancestors, procSource, cache, seen }) {
  const dirs = scanRoots();
  const results = [];

  // 限并发，避免同时读多个大二进制把磁盘打满
  const CONC = 4;
  let cursor = 0;
  async function worker() {
    while (cursor < dirs.length) {
      const appPath = dirs[cursor++];
      const app = await inspectApp(appPath, { procs, debugProcs, cache, seen, procSource, ancestors });
      if (app) results.push(app);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, dirs.length) }, worker));

  return results;
}

async function inspectApp(appPath, { procs, debugProcs, cache, seen, procSource, ancestors }) {
  const plist = await readPlist(path.join(appPath, 'Contents/Info.plist'));
  const bundleId = plist?.CFBundleIdentifier ?? null;
  const name = plist?.CFBundleDisplayName || plist?.CFBundleName || path.basename(appPath, '.app');
  const execName = plist?.CFBundleExecutable ?? path.basename(appPath, '.app');
  const execPath = path.join(appPath, 'Contents/MacOS', execName);

  if (!exists(execPath)) return null;

  // 排除系统组件（除非确实命中 Chromium 特征，走完检测再判断）
  const isSystem = appPath.startsWith('/System/') || appPath.startsWith('/usr/');

  const key = cacheKey(appPath);
  seen?.add(key);
  let kernelInfo = cache.entries[key];
  if (!kernelInfo) {
    kernelInfo = await detectKernel(appPath, plist);
    cache.entries[key] = kernelInfo;
  }

  const running = matchRunning(procs, appPath);
  const debugProc = debugProcs.find((p) => p.command.includes(`${appPath}/`)) ?? null;

  const pid = running?.pid ?? debugProc?.pid ?? null;
  const isHostAncestor = !!pid && !!ancestors?.has(pid);
  const isSelf =
    bundleId === APP_ID ||
    appPath.includes('cdp-enhancer.app') ||
    appPath.includes('CDP Enhancer.app') ||
    isHostAncestor;

  void procSource; // processInfoUnavailable 由 scanner 统一标注

  return {
    id: bundleId ?? appPath,
    name,
    bundleId,
    version: plist?.CFBundleShortVersionString ?? null,
    build: plist?.CFBundleVersion ?? null,
    path: appPath,
    execPath,
    kernel: kernelInfo.kernel ?? 'native',
    electron: kernelInfo.electron,
    chromium: kernelInfo.chromium,
    engine: kernelInfo.engine ?? null,
    arch: await readArch(execPath),
    running: !!running,
    pid: running?.pid ?? null,
    debugPort: debugProc?.port ?? null,
    debugPipe: debugProc?.pipe ?? false,
    isSelf,
    isHostAncestor,
    isSystem,
    evidence: kernelInfo.evidence,
    bundleName: plist?.CFBundleName ?? null,
  };
}

// ================================================================= ==
// 进程枚举（原 util.js 的 mac 逻辑，逐行未动；ps → pgrep 兜底，B.3）
// ================================================================= ==

let psWarned = false;

export async function listProcesses() {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-Ao', 'pid=,command='], { maxBuffer: 32 * 1024 * 1024 });
    const out = parsePsLines(stdout);
    if (out.length) return { procs: out, source: 'ps' };
  } catch (e) {
    if (!psWarned) {
      psWarned = true;
      console.error(`[proc] /bin/ps 不可用（${e.code ?? e.message}），改用 pgrep 兜底`);
    }
  }

  // 兜底：pgrep -fl . 匹配任意非空命令行
  try {
    const { stdout } = await execFileAsync('/usr/bin/pgrep', ['-fl', '.'], { maxBuffer: 32 * 1024 * 1024 });
    const out = parsePsLines(stdout);
    if (out.length) return { procs: out, source: 'pgrep' };
  } catch (e) {
    if (!psWarned) {
      psWarned = true;
      console.error(`[proc] 进程枚举完全不可用（${e.code ?? e.message}）：无法判断应用是否在运行`);
    }
  }

  return { procs: [], source: null };
}

// ================================================================= ==
// 端口反查（原 util.js 的 lsof 实现，逐行未动）
// ================================================================= ==

export async function pidOnPort(port) {
  try {
    const { stdout } = await execFileAsync('/usr/sbin/lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
      timeout: 3000,
    });
    const pid = Number(String(stdout).trim().split('\n')[0]);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// ================================================================= ==
// 退出（原 launcher.js 的三级降级，逐行未动：osascript → SIGTERM → SIGKILL）
// ================================================================= ==

export async function quitAppGraceful(app) {
  if (!app.running && !app.pid) {
    log.info(`${app.name} 未在运行，跳过退出`);
    return { ok: true, method: 'not-running' };
  }
  const pid = app.pid;

  // 1) AppleScript 优雅退出。首次会触发 TCC「自动化」授权弹窗，失败静默降级。
  try {
    const target = app.bundleId ? `id "${app.bundleId}"` : `"${app.path}"`;
    await execFileAsync('/usr/bin/osascript', ['-e', `tell application ${target} to quit`], {
      timeout: TIMEOUT.appleScriptQuit,
    });
    if (await waitExit(pid, TIMEOUT.appleScriptQuit)) {
      log.info(`${app.name} 已优雅退出`);
      return { ok: true, method: 'applescript' };
    }
  } catch (e) {
    log.warn(`${app.name} AppleScript 退出失败（可能未授权「自动化」）：${e.message}`);
  }

  // 2) SIGTERM
  try {
    if (isPidAlive(pid)) process.kill(pid, 'SIGTERM');
    if (await waitExit(pid, TIMEOUT.sigtermWait)) {
      log.warn(`${app.name} 通过 SIGTERM 退出`);
      return { ok: true, method: 'sigterm' };
    }
  } catch (e) {
    log.warn(`${app.name} SIGTERM 失败：${e.message}`);
  }

  // 3) SIGKILL，最后手段
  try {
    if (isPidAlive(pid)) process.kill(pid, 'SIGKILL');
    await waitExit(pid, 2000);
    log.error(`${app.name} 被 SIGKILL 强制退出，可能丢失未保存数据`);
    return { ok: true, method: 'sigkill', dataLossRisk: true };
  } catch (e) {
    return { ok: false, method: 'failed', reason: e.message };
  }
}

/**
 * 最后手段：杀整棵进程树。先经 pgrep -P 逐层收集后代（pgrep 不可用就只杀自己），
 * 先子后父，避免子进程重新托管后变孤儿。
 */
export async function killTree(pid) {
  const all = new Set([pid]);
  let frontier = [pid];
  for (let depth = 0; depth < 6 && frontier.length; depth += 1) {
    const next = [];
    for (const p of frontier) {
      try {
        const { stdout } = await execFileAsync('/usr/bin/pgrep', ['-P', String(p)], { timeout: 2000 });
        for (const line of String(stdout).split('\n')) {
          const c = Number(line.trim());
          if (Number.isFinite(c) && c > 0 && !all.has(c)) {
            all.add(c);
            next.push(c);
          }
        }
      } catch {
        /* pgrep 不可用：退化成只杀已知 pid */
      }
    }
    frontier = next;
  }
  const order = [...all].filter((p) => p !== pid);
  order.push(pid);
  for (const p of order) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* 已经死了 */
    }
  }
}

// ================================================================= ==
// 杂项：目录 / 候选 Chrome / spawn 环境 / URL 归属匹配
// ================================================================= ==

/** appSupport 顶层目录（appSupportDir() = join(appDataRoot(), 'cdp-enhancer')） */
export function appDataRoot() {
  return path.join(os.homedir(), 'Library/Application Support');
}

/** e2e / 探测用 Chrome 候选（darwin 候选顺序即历史行为，与 test/e2e.js 的表一致） */
export function chromeCandidates() {
  return [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
}

/** GUI 拉起目标应用时的 cwd。mac 沿用 '/'（原行为）。 */
export function spawnCwd() {
  return '/';
}

/** spawnEnv 的 PATH 前置段（原 launcher.js 的 DEFAULT_PATH，逐字未动）。 */
export function defaultPathPrepend() {
  return '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
}

/**
 * 归属校验的 URL-路径匹配（posix 形态，与原 scanner 逐字等价：
 * urls 已经 decodeSafe + toLowerCase，这里只做 includes）。
 */
export function pathMatchesUrl(url, appPath) {
  return url.includes(String(appPath).toLowerCase());
}

/**
 * 把目标应用带到前台（「打开面板」的前置步骤：面板在被注入的页面里，
 * 应用不在前台时用户根本看不到）。尽力而为：失败（未授权自动化 / 应用没起来）
 * 返回 false，调用方照常继续 —— 面板展开本身不依赖前台。
 */
export async function activateApp(app) {
  try {
    const target = app?.bundleId ? `id "${app.bundleId}"` : app?.path ? `"${app.path}"` : null;
    if (!target) return false;
    await execFileAsync('/usr/bin/osascript', ['-e', `tell application ${target} to activate`], {
      timeout: 5000,
    });
    return true;
  } catch (e) {
    log.debug(`${app?.name ?? '应用'} 激活失败（可能未授权「自动化」）: ${e.message}`);
    return false;
  }
}
