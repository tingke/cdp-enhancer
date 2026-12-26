/**
 * Windows 平台实现（DESIGN 附录 H.1 / H.3）。
 *
 * 诚实边界：本仓库的验证环境是 macOS。win32 的 child_process 调用**不会在本机执行**，
 * 只被 index.js 在 win32 上惰性加载；所有解析逻辑都是 fixture 可注入的纯函数，
 * 由 test/platform.mjs 直接 import 本模块守住（RFC4180、盘符、归并去重等）。
 * 本模块**无顶层副作用**，在 mac 上被 import 也安全。
 *
 * 禁 wmic：Win11 24H2 起被移除，且同类工具的 WMI 周期轮询造成过 WmiPrvSE 持续高 CPU
 * —— 进程枚举只用 tasklist。代价是拿不到完整命令行（tasklist 无此列），因此：
 *   - win32 上「运行中」= tasklist 映像名 ↔ 安装目录候选的 exe 名连接；
 *   - --remote-debugging-port 在 win32 的枚举里不可见，B 级（零重启直连）在
 *     win32 上事实上退化为 A 级增强链路（退出 + 带参重启仍然完整可用）。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../../shared/log.js';
import {
  exists,
  safeReaddir,
  waitExit,
} from '../util.js';
import {
  asarPathIn,
  cachedKernel,
  detectKernelFromBins,
  findNwInEntries,
  guessNameFromAsarFile,
} from './detect.js';

const execFileAsync = promisify(execFile);
const log = createLogger('launcher'); // 退出链路的日志沿用 launcher 作用域，排障时好认

/** taskkill 优雅级的等待窗口（constants.js 不放平台专属键） */
const TASKKILL_WAIT = 5000;

/** exe 名里的噪声（安装器 / 卸载器 / 崩溃回收），选主程序时剔除 */
const EXE_NOISE =
  /^(uninstall|unins|setup|install|update|updater|crashpad|squirrel|elevator|notification|write|viewer)/i;

// ================================================================= ==
// tasklist CSV 解析（RFC4180：字段内逗号包裹于引号、"" 转义、CRLF）
// ================================================================= ==

export function parseTasklistCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text ?? '');
  const flushField = () => {
    row.push(field);
    field = '';
  };
  const flushRow = () => {
    if (row.length > 1 || (row.length === 1 && row[0] !== '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      flushField();
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i += 1;
      flushField();
      flushRow();
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length > 0) {
    flushField();
    flushRow();
  }
  return rows;
}

/** CSV 行 → { pid, command }。/nh 模式无表头，但容忍带表头的输出（列1=映像名，列2=PID）。 */
export function tasklistToProcesses(rows) {
  const out = [];
  for (const r of rows ?? []) {
    if (!Array.isArray(r) || r.length < 2) continue;
    const name = String(r[0] ?? '').trim();
    const pid = Number(String(r[1] ?? '').trim());
    if (/^(image name|映像名称)$/i.test(name)) continue;
    if (!name || !Number.isFinite(pid) || pid <= 0) continue;
    out.push({ pid, command: name });
  }
  return out;
}

let tasklistWarned = false;

/**
 * 进程枚举。chcp 65001：tasklist 输出走 OEM 代码页（简中 936），非 ASCII 映像名会
 * 乱码 —— 在一次性 cmd 里切 UTF-8 再跑；cmd 包装不可用时退回裸 tasklist。
 * 失败如实返回 source: null（B.3：上层据此拒绝增强，而不是把「不知道」当「没运行」）。
 */
export async function listProcesses() {
  const attempts = [
    ['cmd.exe', ['/d', '/s', '/c', 'chcp 65001>nul & tasklist /fo csv /nh']],
    ['tasklist', ['/fo', 'csv', '/nh']],
  ];
  let lastErr = null;
  for (const [file, args] of attempts) {
    try {
      const { stdout } = await execFileAsync(file, args, {
        maxBuffer: 32 * 1024 * 1024,
        timeout: 15000,
        windowsHide: true,
      });
      const procs = tasklistToProcesses(parseTasklistCsv(stdout));
      if (procs.length) return { procs, source: 'tasklist' };
    } catch (e) {
      lastErr = e;
    }
  }
  if (!tasklistWarned) {
    tasklistWarned = true;
    console.error(`[proc] tasklist 不可用（${lastErr?.code ?? lastErr?.message}）：无法判断应用是否在运行`);
  }
  return { procs: [], source: null };
}

// ================================================================= ==
// 发现 · 通道②：安装目录浅扫（两层深度，找 */resources/app.asar）
// ================================================================= ==

export function installRoots(env = process.env) {
  const roots = [];
  if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA, 'Programs'));
  if (env.ProgramFiles) roots.push(env.ProgramFiles);
  if (env['ProgramFiles(x86)']) roots.push(env['ProgramFiles(x86)']);
  return roots;
}

/** 目录项里挑主程序 exe：目录同名优先，其余剔除安装器噪声后取第一个（排序保证确定性） */
export function pickMainExe(dirName, entries) {
  const exes = (entries ?? []).filter((e) => /\.exe$/i.test(e)).sort();
  if (!exes.length) return null;
  const same = exes.find((e) => e.toLowerCase() === `${String(dirName)}.exe`.toLowerCase());
  if (same) return same;
  return exes.find((e) => !EXE_NOISE.test(e)) ?? exes[0];
}

export function exeBaseName(exePath) {
  return path.basename(String(exePath ?? '')).replace(/\.exe$/i, '');
}

// ================================================================= ==
// win32 路径 / file:/// URL 归一（归属校验用；纯函数）
// ================================================================= ==

/** 路径 → 比对形态：小写 + 反斜杠转正斜杠（file:/// URL 用的是正斜杠） */
export function winPathForCompare(p) {
  return String(p ?? '').toLowerCase().replace(/\\/g, '/');
}

/**
 * URL → 比对形态：剥掉 file:/// 前缀（含盘符前的第三根斜杠）。
 * `file:///C:/Users/x` → `c:/users/x`；非 file: 的字符串原样返回。
 * 调用方已对 URL 做 decodeSafe（%20 已还原）。
 */
export function winUrlForCompare(u) {
  let s = String(u ?? '').toLowerCase();
  if (s.startsWith('file:///')) s = s.slice('file:///'.length);
  else if (s.startsWith('file://')) s = s.slice('file://'.length);
  return s;
}

/** win32 的 URL-路径匹配：双方归一后再 includes */
export function pathMatchesUrl(url, appPath) {
  return winUrlForCompare(url).includes(winPathForCompare(appPath));
}

// ================================================================= ==
// netstat -ano 解析（pidOnPort 用；launcher 回滚要靠它认回真 pid，B.4）
// ================================================================= ==

/** 行形如 `  TCP    127.0.0.1:9600    0.0.0.0:0    LISTENING    1234` */
export function parseNetstatAno(text, port) {
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*(TCP|UDP)\s+(\S+):(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    if (Number(m[3]) !== Number(port)) continue;
    if (String(m[5]).toUpperCase() !== 'LISTENING') continue;
    const pid = Number(m[6]);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  }
  return null;
}

export async function pidOnPort(port) {
  try {
    const { stdout } = await execFileAsync('netstat', ['-ano', '-p', 'tcp'], {
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return parseNetstatAno(stdout, port);
  } catch {
    return null;
  }
}

// ================================================================= ==
// 发现主体：双通道归并去重
// ================================================================= ==

export async function scanInstalledApps(ctx) {
  const { procs, ancestors } = ctx;
  // 通道①的运行信息：tasklist 只有映像名（无完整命令行），按 exe 名连接安装目录候选
  const procByImage = new Map();
  for (const p of procs) {
    const key = String(p.command ?? '').toLowerCase();
    if (key && !procByImage.has(key)) procByImage.set(key, p);
  }

  const byKey = new Map();
  const push = (candidate) => {
    const key = winPathForCompare(candidate.execPath);
    if (byKey.has(key)) return;
    byKey.set(key, candidate);
  };

  for (const root of installRoots()) {
    for (const dir of safeReaddir(root).sort()) {
      const appDir = path.join(root, dir);
      // 深度1：<root>/<app>/resources/*.asar
      const c1 = await candidateFromDir(ctx, { appDir, procByImage, ancestors });
      if (c1) push(c1);
      // 深度2：<root>/<vendor>/<app>/resources/*.asar
      for (const sub of safeReaddir(appDir).sort()) {
        const c2 = await candidateFromDir(ctx, {
          appDir: path.join(appDir, sub),
          procByImage,
          ancestors,
        });
        if (c2) push(c2);
      }
    }
  }
  // 通道①里没连接上任何安装目录候选的映像（便携版 / scoop 等）无法反推路径，
  // 没有 execPath 就无法拉起 —— 如实跳过，不留半成品候选。
  return [...byKey.values()];
}

async function candidateFromDir(ctx, { appDir, procByImage, ancestors }) {
  const entries = safeReaddir(appDir);
  const exeName = pickMainExe(path.basename(appDir), entries);
  if (!exeName) return null;
  const execPath = path.join(appDir, exeName);
  if (!exists(execPath)) return null;

  const asarFile = asarPathIn(appDir);
  const nwFile = findNwInEntries(entries);
  // 候选门槛（H.1）：resources/*.asar（或 *.nw）本身就是 Electron/NW.js 的
  // 打包标志 —— 没有它就不是候选，也不烧二进制扫描（Program Files 里有 exe
  // 的目录太多，逐个扫描既慢又会把「嵌了 Chromium 的普通软件」误抬成 A 级）
  if (!asarFile && !nwFile) return null;
  const evidence = [];
  if (asarFile) evidence.push('resources/app.asar');
  if (nwFile) evidence.push(`${nwFile} (NW.js)`);

  const running = procByImage.get(exeName.toLowerCase()) ?? null;
  const pid = running?.pid ?? null;
  const isHostAncestor = !!pid && !!ancestors?.has(pid);
  // 自我识别：exe 名带 cdp-enhancer（打包后的主程序），或运行中的它正是本进程的祖先
  //（宿主场景，B.3：注入宿主等于切断自己）
  const isSelf =
    exeBaseName(execPath).toLowerCase().includes('cdp-enhancer') || isHostAncestor;

  const kernelInfo = await cachedKernel(ctx, appDir, () =>
    detectKernelFromBins({
      bins: [{ name: exeName, file: execPath }],
      evidence,
      nwEvidenceFile: nwFile,
      // *.asar 本身就是 Electron 打包的标志（H.1：通道①/②都以它判定候选）
      weakEvidence: asarFile ? '弱判定：resources/app.asar，未能读出版本' : undefined,
    }),
  );

  // 名称：优先 asar 里 package.json 的 name（读文件即可，不解析 asar 头），回退 exe 名
  const asarName = asarFile ? await guessNameFromAsarFile(asarFile) : null;
  const name = asarName || exeBaseName(exeName);

  return {
    id: execPath,
    name,
    bundleId: null,
    version: null,
    build: null,
    path: appDir,
    execPath,
    kernel: kernelInfo.kernel ?? 'native',
    electron: kernelInfo.electron,
    chromium: kernelInfo.chromium,
    engine: kernelInfo.engine ?? null,
    arch: 'unknown', // /usr/bin/file 在 win32 不存在；win 的 PE 架构读取不在本期范围
    running: !!running,
    pid,
    // tasklist 拿不到命令行，--remote-debugging-port 不可见（模块头注释）
    debugPort: null,
    debugPipe: false,
    isSelf,
    isHostAncestor,
    isSystem: false,
    evidence: kernelInfo.evidence,
    bundleName: null,
  };
}

// ================================================================= ==
// 退出：taskkill /pid（WM_CLOSE 优雅）→ 超时 → taskkill /F /T（H.1）
// ================================================================= ==

export async function quitAppGraceful(app) {
  if (!app.running && !app.pid) {
    log.info(`${app.name} 未在运行，跳过退出`);
    return { ok: true, method: 'not-running' };
  }
  const pid = app.pid;

  // 1) taskkill /pid 给窗口发 WM_CLOSE。对 Electron = 关窗口；
  //    能否触发应用自身的保存流程取决于应用（H.3：UI 的危险确认文案在 win32 上加强一档）。
  try {
    await execFileAsync('taskkill', ['/pid', String(pid)], {
      timeout: TASKKILL_WAIT,
      windowsHide: true,
    });
    if (await waitExit(pid, TASKKILL_WAIT)) {
      log.info(`${app.name} 已优雅退出（taskkill /pid，WM_CLOSE）`);
      return { ok: true, method: 'taskkill' };
    }
  } catch (e) {
    log.warn(`${app.name} taskkill 优雅退出失败：${e.message}`);
  }

  // 2) /F /T 强杀整棵树，最后手段
  try {
    await execFileAsync('taskkill', ['/F', '/T', '/pid', String(pid)], {
      timeout: TASKKILL_WAIT,
      windowsHide: true,
    });
    await waitExit(pid, 2000);
    log.error(`${app.name} 被 taskkill /F /T 强制退出，可能丢失未保存数据`);
    return { ok: true, method: 'taskkill-force', dataLossRisk: true };
  } catch (e) {
    return { ok: false, method: 'failed', reason: e.message };
  }
}

export async function killTree(pid) {
  try {
    await execFileAsync('taskkill', ['/F', '/T', '/pid', String(pid)], {
      timeout: TASKKILL_WAIT,
      windowsHide: true,
    });
  } catch {
    /* 已经死了 */
  }
}

// ================================================================= ==
// 杂项
// ================================================================= ==

export function appDataRoot() {
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
}

/** e2e / 探测用 Chrome 候选（与 test/e2e.js 的 win32 表一致） */
export function chromeCandidates() {
  const env = process.env;
  const out = [];
  if (env.ProgramFiles) out.push(path.join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  if (env['ProgramFiles(x86)'])
    out.push(path.join(env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'));
  if (env.LOCALAPPDATA)
    out.push(path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  return out;
}

/** GUI 拉起时的 cwd：Windows 无 POSIX 根目录约定，继承宿主 cwd */
export function spawnCwd() {
  return undefined;
}

/** spawnEnv 的 PATH 前置段：win32 沿用宿主 PATH，不注入 unix 目录 */
export function defaultPathPrepend() {
  return null;
}

/**
 * 把目标应用带到前台（「打开面板」前置步骤）。win32 用 WScript 的
 * AppActivate 按 pid 激活；失败/不可用返回 false，调用方照常继续。
 */
export async function activateApp(app) {
  if (!app?.pid) return false;
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).AppActivate(${Number(app.pid)})`],
      { timeout: 5000 },
    );
    return /^true/i.test(String(stdout).trim());
  } catch {
    return false;
  }
}
