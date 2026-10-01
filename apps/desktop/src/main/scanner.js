import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createLogger } from '../shared/log.js';
import { APP_ID } from '../shared/constants.js';
import {
  IS_MAC,
  ancestorPids,
  appSupportDir,
  exists,
  extractDebugPorts,
  listProcesses,
  readArch,
  readPlist,
  safeReaddir,
  scanBinary,
} from './util.js';

const log = createLogger('scanner');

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

/**
 * 判定逻辑版本。**改任何识别规则都必须 +1**。
 *
 * 缓存键只含 mtime/size 是不够的：应用没升级、但我们的识别规则变了时，
 * 旧缓存会继续返回错误结论（实测：改了 Tauri 误判规则后，控制台仍显示
 * Doubao 是 Electron、Fork 是 CEF 34）。把版本号编进键里，规则一变缓存自动失效。
 */
const DETECT_VERSION = 4;
const CACHE_FILE = () => path.join(appSupportDir(), 'scan-cache.json');

/**
 * 浏览器类目标。技术上完全可附着，但风险画像和普通桌面应用不同：
 * 它们承载着用户的全部登录态、扩展与密码管理器，而 CDP 端口没有任何鉴权。
 * 仍然列为 A 级（用户可能就是想让浏览器可控），但必须显式标注。
 */
const BROWSER_IDS = [
  'com.google.chrome',
  'com.google.chromecanary',
  'org.chromium.chromium',
  'com.microsoft.edgemac',
  'com.brave.browser',
  'com.vivaldi.vivaldi',
  'com.operasoftware.opera',
  'company.thebrowser.browser',
  'ai.perplexity.comet',
  'com.sidekick.app',
  'com.pushplaylabs.sidekick',
];

function isBrowserApp(bundleId, name) {
  if (bundleId && BROWSER_IDS.includes(bundleId.toLowerCase())) return true;
  return /\b(chrome|chromium|edge|brave|vivaldi|opera|arc browser)\b/i.test(name ?? '');
}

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

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE(), 'utf8'));
    // 旧格式 / 旧判定版本一律丢弃，宁可重扫也不能返回错误结论
    if (raw?.v !== DETECT_VERSION || typeof raw.entries !== 'object') {
      log.info(`扫描缓存版本不匹配（期望 v${DETECT_VERSION}），将全量重扫`);
      return { entries: {} };
    }
    return { entries: raw.entries };
  } catch {
    return { entries: {} };
  }
}

function writeCache(cache, seen) {
  try {
    // 剪掉已卸载应用的残留条目，否则缓存会无限膨胀
    const entries = {};
    for (const [k, v] of Object.entries(cache.entries)) {
      if (seen.has(k)) entries[k] = v;
    }
    fs.writeFileSync(CACHE_FILE(), JSON.stringify({ v: DETECT_VERSION, entries }));
  } catch (e) {
    log.warn('缓存写入失败:', e.message);
  }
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
 * 扫描本机全部 .app，输出三级分类。
 * A = 可增强（Chromium 内核），B = 已在调试态（零重启直连），C = 不可用。
 */
export async function scanApps({ useCache = true } = {}) {
  if (!IS_MAC) {
    log.warn('当前仅完整支持 macOS，其它平台只做最小判定');
    return [];
  }

  const { procs, source: procSource } = await listProcesses();
  const debugProcs = extractDebugPorts(procs);
  const ancestors = await ancestorPids();
  if (!procSource) {
    log.error('进程枚举不可用：本次扫描无法判断「是否在运行」与「是否已开调试端口」，结果可能误导');
  }
  const cache = useCache ? readCache() : { entries: {} };
  const dirs = scanRoots();
  const results = [];
  const seen = new Set();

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

  results.sort((a, b) => {
    const rank = { B: 0, A: 1, C: 2 };
    if (rank[a.grade] !== rank[b.grade]) return rank[a.grade] - rank[b.grade];
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  if (useCache) writeCache(cache, seen);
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

  const app = {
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
    evidence: kernelInfo.evidence,
    bundleName: plist?.CFBundleName ?? null,
    browser: isBrowserApp(bundleId, name),
    // 进程枚举不可用时 running 一定是 false，但那是「不知道」而不是「没运行」。
    // 必须把这两种情况区分开，否则会误判成「未运行」去重复拉起。
    processInfoUnavailable: !procSource,
  };

  if (isSelf) {
    app.grade = 'C';
    app.reason = isHostAncestor
      ? '本工具正运行在该应用内部（祖先进程），注入它等于切断当前会话'
      : '本工具自身，禁止注入';
    return app;
  }
  if (isSystem && !kernelInfo.kernel) {
    app.grade = 'C';
    app.reason = '系统组件';
    return app;
  }
  if (['electron', 'chromium', 'cef', 'nwjs'].includes(app.kernel)) {
    app.grade = app.debugPort ? 'B' : 'A';
    const label = { electron: 'Electron', chromium: 'Chromium', cef: 'CEF', nwjs: 'NW.js' }[app.kernel];
    const ver = app.electron ? ` ${app.electron}` : '';
    if (app.browser) {
      app.reason = app.debugPort
        ? `浏览器内核${ver}，已开调试端口 ${app.debugPort}，可零重启直连（无鉴权，本机任意进程可接管）`
        : `浏览器内核${ver}。重启会带上全部登录态与扩展，且调试端口对任意本机进程开放`;
      return app;
    }
    app.reason = app.debugPort
      ? `已开启调试端口 ${app.debugPort}，可零重启直连`
      : `${label} 内核${ver}，需以增强模式重启`;
    return app;
  }
  if (app.kernel === 'webkit') {
    app.grade = 'C';
    app.reason = 'WKWebView / Tauri 外壳，无独立渲染进程可附着';
    return app;
  }
  app.grade = 'C';
  app.reason = '未检测到 Chromium 内核（原生 AppKit 或自绘 UI）';
  return app;
}

/** 只返回 A/B 级目标 */
export async function scanInjectable(opts) {
  const all = await scanApps(opts);
  return all.filter((a) => a.grade === 'A' || a.grade === 'B');
}

/**
 * 端口归属校验（强制）。
 * WorkDaddy 曾把注入发进 Antigravity——任意开着的 Chromium 都可能被误认成目标。
 * 两步都过才算命中；只过第一步说明端口开着但不是我们的目标。
 *
 * 匹配一律**大小写不敏感**：Electron 应用在 UA 里通常把产品名写成小写
 * （Obsidian 是 `... obsidian/1.12.7 Chrome/142 ...`），而 plist 里的名字是首字母大写。
 * 早先按大小写敏感比对，导致归属校验对 Obsidian 这类应用恒定失败。
 */
const GENERIC_TOKENS = new Set([
  'chrome', 'chromium', 'electron', 'app', 'application', 'desktop', 'browser',
  'client', 'helper', 'macos', 'mac', 'darwin', 'framework', 'main', 'core',
]);

function ownershipTokens(app) {
  const raw = [app.name, app.bundleId, app.bundleName, path.basename(app.execPath ?? '')];
  // bundleId 尾段常是产品名（md.obsidian → obsidian），但 chrome/chromium 这类太泛，排除
  const tail = (app.bundleId ?? '').split('.').pop();
  if (tail && tail.length >= 4) raw.push(tail);
  return [...new Set(raw.filter(Boolean).map((s) => s.toLowerCase()))].filter(
    (t) => t.length >= 3 && !GENERIC_TOKENS.has(t),
  );
}

export async function verifyPortOwnership(port, app, { getJson, strict = false } = {}) {
  const get = getJson ?? (await import('./util.js')).getJson;
  const version = await get(`http://127.0.0.1:${port}/json/version`, 2000);
  if (!version) {
    return { ok: false, step: 'version', reason: `端口 ${port} 无响应` };
  }

  const ua = `${version.Browser ?? ''} ${version['User-Agent'] ?? ''}`.toLowerCase();
  const tokens = ownershipTokens(app);
  const uaHit = tokens.find((t) => ua.includes(t)) ?? null;

  // Chromium 大版本指纹。
  // 对 Electron 应用，产品名 token 就够了；但浏览器类目标（Chrome/Edge/Brave）的
  // 页面 URL 里没有任何身份信息、UA 里也没有自家产品名 —— 唯一可用的区分依据就是
  // 扫描阶段读到的内核版本。所以它单独算一条信号。
  const chromiumHit =
    app.chromium && new RegExp(`chrome/${app.chromium}\\.`).test(ua) ? `Chrome/${app.chromium}` : null;

  const list = (await get(`http://127.0.0.1:${port}/json/list`, 2000)) ?? [];
  const pages = list.filter((t) => t.type === 'page');
  const urls = pages.map((t) => decodeSafe(t.url ?? '').toLowerCase());
  // 页面 URL 通常带自定义 scheme 或包路径（app://obsidian.md/、file:///Applications/X.app/）
  const pathHitUrl = urls.find(
    (u) => u.includes(app.path.toLowerCase()) || tokens.some((t) => u.includes(t)),
  );
  const pathHit = !!pathHitUrl;
  const titleHit = uaHit
    ? (pages.find((t) => (t.title ?? '').toLowerCase().includes(app.name.toLowerCase())) ?? null)
    : null;

  const score = (uaHit ? 2 : 0) + (pathHit ? 3 : 0) + (titleHit ? 1 : 0) + (chromiumHit ? 2 : 0);
  // 复用别人已经开着的调试端口时门槛更高：那个端口不是我们开的，
  // 有可能是完全另一个应用，仅凭「同类 Chromium」就附着风险太大。
  const threshold = strict ? 3 : 2;
  const ok = score >= threshold;

  return {
    ok,
    score,
    threshold,
    uaHit,
    chromiumHit,
    pathHit,
    pathHitUrl: pathHitUrl ?? null,
    tokens,
    browser: version.Browser ?? null,
    userAgent: version['User-Agent'] ?? null,
    pages: pages.length,
    reason: ok
      ? `归属校验通过（得分 ${score}/${threshold}）`
      : `归属校验失败（得分 ${score}，需要 ${threshold}）：端口上的实例与目标应用不匹配。` +
        `UA 命中=${uaHit ?? '无'}，内核版本命中=${chromiumHit ?? '无'}，URL 命中=${pathHitUrl ?? '无'}，比对词=${tokens.join('/')}`,
  };
}

/** URL 里的 %20 要还原成空格再匹配包路径 */
export function decodeSafe(url = '') {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}
