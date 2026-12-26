import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../shared/log.js';
import platform from './platform/index.js';
import { ancestorPids, appSupportDir, extractDebugPorts } from './util.js';

const log = createLogger('scanner');

/**
 * 判定逻辑版本。**改任何识别规则都必须 +1**。
 *
 * 缓存键只含 mtime/size 是不够的：应用没升级、但我们的识别规则变了时，
 * 旧缓存会继续返回错误结论（实测：改了 Tauri 误判规则后，控制台仍显示
 * Doubao 是 Electron、Fork 是 CEF 34）。把版本号编进键里，规则一变缓存自动失效。
 *
 * v4 → v5（R4.1）：发现逻辑三平台化——win32 走 tasklist/安装目录双通道、linux 走
 * /proc + .desktop，且 win/linux 的内核弱判定放宽为 resources/*.asar 单独成立。
 * 规则整体变了，旧缓存必须全量失效。
 */
const DETECT_VERSION = 5;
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

/**
 * 扫描本机全部 Chromium 内核应用，输出三级分类。
 * A = 可增强（Chromium 内核），B = 已在调试态（零重启直连），C = 不可用。
 *
 * 平台差异（发现 / 进程枚举 / 内核证据的物理形态）全部收口在 platform 层；
 * 本模块只负责平台无关的三级分类语义：grade、reason 措辞、browser 标注、
 * processInfoUnavailable、扫描缓存与端口归属打分。
 */
export async function scanApps({ useCache = true } = {}) {
  log.debug(`平台 ${platform.id}，开始扫描`);

  const { procs, source: procSource } = await platform.listProcesses();
  const debugProcs = extractDebugPorts(procs);
  const ancestors = await ancestorPids();
  if (!procSource) {
    log.error('进程枚举不可用：本次扫描无法判断「是否在运行」与「是否已开调试端口」，结果可能误导');
  }
  const cache = useCache ? readCache() : { entries: {} };
  const seen = new Set();

  // 候选发现（含限并发读大二进制）随平台分发；ctx 只带进程态与缓存
  const candidates = await platform.scanInstalledApps({
    procs,
    debugProcs,
    ancestors,
    procSource,
    cache,
    seen,
  });

  const results = candidates
    .map((c) => gradeCandidate(c, procSource))
    .filter((a) => a !== null);

  results.sort((a, b) => {
    const rank = { B: 0, A: 1, C: 2 };
    if (rank[a.grade] !== rank[b.grade]) return rank[a.grade] - rank[b.grade];
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  if (useCache) writeCache(cache, seen);
  return results;
}

/**
 * 三级分类（与原 inspectApp 的判定块逐字等价，只是入参从「路径 + 进程态」
 * 换成了平台层产出的候选对象）。
 */
function gradeCandidate(c, procSource) {
  if (!c) return null;
  const app = {
    ...c,
    browser: isBrowserApp(c.bundleId, c.name),
    // 进程枚举不可用时 running 一定是 false，但那是「不知道」而不是「没运行」。
    // 必须把这两种情况区分开，否则会误判成「未运行」去重复拉起。
    processInfoUnavailable: !procSource,
  };

  if (app.isSelf) {
    app.grade = 'C';
    app.reason = app.isHostAncestor
      ? '本工具正运行在该应用内部（祖先进程），注入它等于切断当前会话'
      : '本工具自身，禁止注入';
    return app;
  }
  // 原语义：isSystem 且没检出任何内核（kernelInfo.kernel 为空 → 候选里落成 'native'）
  if (app.isSystem && app.kernel === 'native') {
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
 * 同类工具曾把注入发进 Antigravity——任意开着的 Chromium 都可能被误认成目标。
 * 两步都过才算命中；只过第一步说明端口开着但不是我们的目标。
 *
 * 匹配一律**大小写不敏感**：Electron 应用在 UA 里通常把产品名写成小写
 * （Obsidian 是 `... obsidian/1.12.7 Chrome/142 ...`），而清单里的名字是首字母大写。
 * 早先按大小写敏感比对，导致归属校验对 Obsidian 这类应用恒定失败。
 * URL 与包路径的比对随平台分发：win32 的 file:///C:/... 要处理盘符与分隔符。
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
    (u) => platform.pathMatchesUrl(u, app.path) || tokens.some((t) => u.includes(t)),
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
