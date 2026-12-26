/**
 * Linux 平台实现（DESIGN 附录 H.1 / H.4）。
 *
 * 诚实边界：与 win32 相同——child_process 调用不在 mac 上执行，index.js 惰性加载；
 * 解析逻辑全部是 fixture 可注入的纯函数，由 test/platform.mjs 守住。本模块
 * **无顶层副作用**。
 *
 * 发现 = 双通道归并：
 *   ① /proc/<pid>/exe readlink → 同目录 resources/*.asar（只有运行中的能看到）
 *   ② /usr/share/applications 等目录的 *.desktop `Exec=` 解析（可执行存在才收）
 * 候选对象带 `discovery: 'process' | 'desktop'`，供 UI 标注「未运行的应用可能发现不全」。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../../shared/log.js';
import { APP_ID, TIMEOUT } from '../../shared/constants.js';
import { isPidAlive, parsePsLines, readArch, safeReaddir, waitExit } from '../util.js';
import {
  asarPathIn,
  cachedKernel,
  detectKernelFromBins,
  guessNameFromAsarFile,
} from './detect.js';

const execFileAsync = promisify(execFile);
const log = createLogger('launcher'); // 退出链路的日志沿用 launcher 作用域，排障时好认

// ================================================================= ==
// .desktop 解析（纯函数）
// ================================================================= ==

/** 桌面条目词法：处理单双引号、反斜杠转义、空白分词（Desktop Entry Spec 子集） */
export function tokenizeDesktopExec(exec) {
  const s = String(exec ?? '');
  const tokens = [];
  let cur = '';
  let has = false;
  let q = null; // '"' | "'" | null
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === '\\' && '"`$\\'.includes(s[i + 1] ?? '')) {
        cur += s[i + 1];
        i += 1;
      } else cur += c;
    } else if (q === "'") {
      if (c === "'") q = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      has = true;
    } else if (c === '\\' && i + 1 < s.length) {
      // 未加引号处的反斜杠转义（`\ ` 是带空格路径的常见写法）
      cur += s[i + 1];
      i += 1;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) {
        tokens.push(cur);
        cur = '';
        has = false;
      }
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) tokens.push(cur);
  return tokens;
}

/**
 * Exec= → 可执行 token。剥掉：
 *   - `env VAR=... cmd` 前缀（env 本身与一连串 VAR=VALUE）
 *   - 开头的字段代码 token（%U/%F/%u/%f… 桌面条目规范里的占位符是独立 token）
 * 注：%% → % 的转义只影响参数部分，我们只取可执行 token，无需展开。
 */
export function parseDesktopExec(exec) {
  const tokens = tokenizeDesktopExec(exec);
  let i = 0;
  if (tokens[i] === 'env') {
    i += 1;
    while (i < tokens.length && /^\w+=/.test(tokens[i])) i += 1;
  }
  while (i < tokens.length && /^%[a-zA-Z]$/.test(tokens[i])) i += 1;
  return tokens[i] ?? null;
}

/** 按注入的 pathList + existsFn 解析可执行（纯函数，测试不依赖真实 PATH） */
export function resolveDesktopExecFromPathList(token, pathList, existsFn) {
  if (!token) return null;
  if (token.includes('/')) return existsFn(token) ? token : null;
  for (const dir of String(pathList ?? '').split(':')) {
    if (!dir) continue;
    const full = `${dir}/${token}`;
    if (existsFn(full)) return full;
  }
  return null;
}

function executableExists(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveDesktopExec(token) {
  const resolved = resolveDesktopExecFromPathList(token, process.env.PATH, executableExists);
  if (!resolved) return null;
  // /usr/bin/code 这类 wrapper 通常是指向真身的符号链接；realpath 与
  // /proc/<pid>/exe readlink 的目标归一到同一键，双通道去重才不会出双条目
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** 解析 .desktop 文本：Name（通用名优先，回退带 locale 的 Name[zh_CN] 等）+ Exec */
export function parseDesktopFile(text) {
  const out = { name: null, exec: null };
  let localName = null;
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*([^=]+?)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].trim();
    const val = m[2].trim();
    if (key === 'Name' && out.name == null) out.name = val;
    else if (/^Name\[/.test(key) && localName == null) localName = val;
    else if (key === 'Exec' && out.exec == null) out.exec = val;
  }
  if (out.name == null) out.name = localName;
  return out;
}

function desktopRoots() {
  return [
    '/usr/share/applications',
    '/usr/local/share/applications',
    path.join(os.homedir(), '.local/share/applications'),
  ].filter((p) => existsDir(p));
}

function existsDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ================================================================= ==
// /proc 探测（readlink / cmdline 可注入桩，测试不依赖真实 /proc）
// ================================================================= ==

export function readProcExe(pid, readlinkFn = (p) => fs.readlinkSync(p)) {
  try {
    const target = readlinkFn(`/proc/${pid}/exe`);
    return target || null;
  } catch {
    return null;
  }
}

export function readProcCmdline(pid, readFn = (p) => fs.readFileSync(p, 'utf8')) {
  try {
    // /proc/<pid>/cmdline 以 \0 分隔参数
    return readFn(`/proc/${pid}/cmdline`).replace(/\0/g, ' ');
  } catch {
    return '';
  }
}

/** 渲染 / GPU 等辅助进程（同一二进制 + --type=xxx），不应代表主应用 */
export function isHelperCmdline(cmdline) {
  return /(^|\s)--type=/.test(String(cmdline ?? ''));
}

// ================================================================= ==
// 进程枚举：ps → pgrep 兜底（B.3，与 darwin 同构；linux 用 PATH 解析）
// ================================================================= ==

const PS_TRIES = ['ps', '/bin/ps', '/usr/bin/ps'];
const PGREP_TRIES = ['pgrep', '/usr/bin/pgrep'];
let psWarned = false;

export async function listProcesses() {
  for (const ps of PS_TRIES) {
    try {
      const { stdout } = await execFileAsync(ps, ['-Ao', 'pid=,command='], { maxBuffer: 32 * 1024 * 1024 });
      const out = parsePsLines(stdout);
      if (out.length) return { procs: out, source: 'ps' };
    } catch {
      /* 换下一个候选路径 */
    }
  }
  if (!psWarned) {
    psWarned = true;
    console.error('[proc] ps 不可用，改用 pgrep 兜底');
  }

  for (const pgrep of PGREP_TRIES) {
    try {
      const { stdout } = await execFileAsync(pgrep, ['-fl', '.'], { maxBuffer: 32 * 1024 * 1024 });
      const out = parsePsLines(stdout);
      if (out.length) return { procs: out, source: 'pgrep' };
    } catch {
      /* 换下一个候选路径 */
    }
  }
  psWarned = true;
  console.error('[proc] 进程枚举完全不可用：无法判断应用是否在运行');
  return { procs: [], source: null };
}

// ================================================================= ==
// 端口反查：lsof → ss 兜底（launcher 回滚认回真 pid，B.4）
// ================================================================= ==

/** `LISTEN 0 128 127.0.0.1:9600 0.0.0.0:* users:(("chrome",pid=1234,fd=66))` */
export function parseSsListen(text, port) {
  for (const line of String(text ?? '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    if (String(cols[0]).toUpperCase() !== 'LISTEN') continue;
    const localPort = Number(String(cols[3] ?? '').split(':').pop());
    if (localPort !== Number(port)) continue;
    const pm = /pid=(\d+)/.exec(line);
    if (pm) {
      const pid = Number(pm[1]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
  }
  return null;
}

export async function pidOnPort(port) {
  try {
    const { stdout } = await execFileAsync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
      timeout: 3000,
    });
    const pid = Number(String(stdout).trim().split('\n')[0]);
    if (Number.isFinite(pid) && pid > 0) return pid;
  } catch {
    /* lsof 缺席 / 受限，走 ss */
  }
  try {
    const { stdout } = await execFileAsync('ss', ['-lptn', `sport = :${port}`], {
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return parseSsListen(stdout, port);
  } catch {
    return null;
  }
}

// ================================================================= ==
// 发现主体：/proc + .desktop 双通道归并
// ================================================================= ==

export async function scanInstalledApps(ctx) {
  const { procs, ancestors } = ctx;
  const byExec = new Map();
  const push = (candidate) => {
    const key = String(candidate.execPath);
    const prev = byExec.get(key);
    if (!prev) {
      byExec.set(key, candidate);
      return;
    }
    // 归并：process 通道的运行态优先，desktop 通道的人读名称优先
    if (prev.discovery === 'desktop' && candidate.discovery === 'process') {
      byExec.set(key, { ...candidate, name: prev.name || candidate.name });
    } else if (candidate.discovery === 'desktop' && prev.discovery === 'process') {
      byExec.set(key, { ...prev, name: candidate.name || prev.name });
    }
  };

  // 通道①：/proc/<pid>/exe readlink → 同目录 resources/*.asar
  const procApps = new Map(); // appDir → { exePath, pid, cmdline }
  for (const p of procs) {
    const exePath = readProcExe(p.pid);
    if (!exePath) continue;
    const appDir = path.dirname(exePath);
    const cmdline = readProcCmdline(p.pid);
    const prev = procApps.get(appDir);
    if (!prev) {
      procApps.set(appDir, { exePath, pid: p.pid, cmdline });
    } else if (isHelperCmdline(prev.cmdline) && !isHelperCmdline(cmdline)) {
      // 主进程优先（无 --type= 的那条）
      procApps.set(appDir, { exePath, pid: p.pid, cmdline });
    }
  }
  for (const [appDir, info] of procApps) {
    const asarFile = asarPathIn(appDir);
    if (!asarFile) continue; // H.1：进程通道以 resources/*.asar 判定 Electron 候选
    push(
      await buildCandidate(ctx, {
        exePath: info.exePath,
        appDir,
        discovery: 'process',
        knownPid: info.pid,
      }),
    );
  }

  // 通道②：*.desktop 的 Exec= 解析（可执行存在才收；未运行的也能发现）
  for (const root of desktopRoots()) {
    for (const f of safeReaddir(root).sort()) {
      if (!f.endsWith('.desktop')) continue;
      let parsed;
      try {
        parsed = parseDesktopFile(fs.readFileSync(path.join(root, f), 'utf8'));
      } catch {
        continue;
      }
      if (!parsed.exec) continue;
      const exePath = resolveDesktopExec(parseDesktopExec(parsed.exec));
      if (!exePath) continue; // H.4：验证可执行存在，否则不留候选
      const appDir = path.dirname(exePath);
      push(
        await buildCandidate(ctx, {
          exePath,
          appDir,
          discovery: 'desktop',
          desktopId: f.replace(/\.desktop$/, ''),
          desktopName: parsed.name,
          // .desktop 数量可能几百个，二进制扫描给个上限控制整体延迟
          scanMaxBytes: 128 * 1024 * 1024,
        }),
      );
    }
  }

  return [...byExec.values()];
}

async function buildCandidate(ctx, { exePath, appDir, discovery, knownPid, desktopId, desktopName, scanMaxBytes }) {
  const { procs, debugProcs, ancestors } = ctx;
  const asarFile = asarPathIn(appDir);
  const evidence = [];
  if (asarFile) evidence.push('resources/app.asar');

  const kernelInfo = await cachedKernel(ctx, appDir, () =>
    detectKernelFromBins({
      bins: [{ name: path.basename(exePath), file: exePath }],
      evidence,
      // *.asar 本身就是 Electron 打包的标志
      weakEvidence: asarFile ? '弱判定：resources/app.asar，未能读出版本' : undefined,
      maxBytes: scanMaxBytes,
    }),
  );

  // ps 的命令行可能是 wrapper 路径（exec -a 保留 argv[0]），真身路径也要试
  const needles = [exePath];
  try {
    needles.push(fs.realpathSync(exePath));
  } catch {
    /* 已经是真实路径 */
  }
  const running = knownPid
    ? { pid: knownPid }
    : (procs.find((p) => needles.some((n) => p.command.includes(n))) ?? null);
  const debugProc = debugProcs.find((p) => needles.some((n) => p.command.includes(n))) ?? null;
  const pid = running?.pid ?? debugProc?.pid ?? null;
  const isHostAncestor = !!pid && !!ancestors?.has(pid);
  const asarName = asarFile ? await guessNameFromAsarFile(asarFile) : null;
  const name = desktopName || asarName || path.basename(exePath);
  const bundleId = desktopId ?? null;

  return {
    id: bundleId ?? exePath,
    name,
    bundleId,
    version: null,
    build: null,
    path: appDir,
    execPath: exePath,
    kernel: kernelInfo.kernel ?? 'native',
    electron: kernelInfo.electron,
    chromium: kernelInfo.chromium,
    engine: kernelInfo.engine ?? null,
    arch: await readArch(exePath),
    running: !!running,
    pid: running?.pid ?? null,
    debugPort: debugProc?.port ?? null,
    debugPipe: debugProc?.pipe ?? false,
    isSelf:
      bundleId === APP_ID ||
      path.basename(exePath).toLowerCase().includes('cdp-enhancer') ||
      isHostAncestor,
    isHostAncestor,
    isSystem: exePath.startsWith('/usr/') || exePath.startsWith('/lib/'),
    evidence: kernelInfo.evidence,
    bundleName: null,
    // UI 标注依据：desktop 通道发现的应用「未运行时也可能发现不全」（发行版差异）
    discovery,
  };
}

// ================================================================= ==
// 退出：SIGTERM → SIGKILL 两级（H.1；无桌面协议参与，dataLossRisk 显式标注）
// ================================================================= ==

export async function quitAppGraceful(app) {
  if (!app.running && !app.pid) {
    log.info(`${app.name} 未在运行，跳过退出`);
    return { ok: true, method: 'not-running' };
  }
  const pid = app.pid;

  // 1) SIGTERM。Linux 没有 WM_CLOSE 等价物，应用只能靠自身信号处理收尾。
  try {
    if (isPidAlive(pid)) process.kill(pid, 'SIGTERM');
    if (await waitExit(pid, TIMEOUT.sigtermWait)) {
      log.info(`${app.name} 已优雅退出（SIGTERM）`);
      return { ok: true, method: 'sigterm' };
    }
  } catch (e) {
    log.warn(`${app.name} SIGTERM 失败：${e.message}`);
  }

  // 2) SIGKILL，最后手段
  try {
    if (isPidAlive(pid)) process.kill(pid, 'SIGKILL');
    await waitExit(pid, 2000);
    log.error(`${app.name} 被 SIGKILL 强制退出，可能丢失未保存数据`);
    return { ok: true, method: 'sigkill', dataLossRisk: true };
  } catch (e) {
    return { ok: false, method: 'failed', reason: e.message };
  }
}

/** 最后手段：杀整棵树。pgrep -P 逐层收集后代，先子后父（与 darwin 同构）。 */
export async function killTree(pid) {
  const all = new Set([pid]);
  let frontier = [pid];
  for (let depth = 0; depth < 6 && frontier.length; depth += 1) {
    const next = [];
    for (const p of frontier) {
      for (const pgrep of PGREP_TRIES) {
        try {
          const { stdout } = await execFileAsync(pgrep, ['-P', String(p)], { timeout: 2000 });
          for (const line of String(stdout).split('\n')) {
            const c = Number(line.trim());
            if (Number.isFinite(c) && c > 0 && !all.has(c)) {
              all.add(c);
              next.push(c);
            }
          }
          break;
        } catch {
          /* 换下一个 pgrep 路径 */
        }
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
// 杂项
// ================================================================= ==

/** appSupport 顶层目录：XDG 优先（H.1） */
export function appDataRoot() {
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

/** e2e / 探测用 Chrome 候选（与 test/e2e.js 的 linux 表一致） */
export function chromeCandidates() {
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
}

/** GUI 拉起目标应用时的 cwd（与 darwin 同构） */
export function spawnCwd() {
  return '/';
}

/** spawnEnv 的 PATH 前置段：从桌面环境拉起时 PATH 常缺 /usr/local/bin */
export function defaultPathPrepend() {
  return '/usr/local/bin:/usr/bin:/bin';
}

/** 归属校验的 URL-路径匹配（posix 形态，与 darwin 等价） */
export function pathMatchesUrl(url, appPath) {
  return url.includes(String(appPath).toLowerCase());
}

/**
 * 把目标应用带到前台（「打开面板」前置步骤）。linux 桌面环境碎片化，
 * 没有可靠的通用激活通道：尽力尝试 wmctrl（-a pid），没有就返回 false。
 */
export async function activateApp(app) {
  if (!app?.pid) return false;
  try {
    await execFileAsync('wmctrl', ['-i', '-a', String(app.pid)], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}
