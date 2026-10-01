import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const IS_MAC = process.platform === 'darwin';

export function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 从 target URL 取页面源（origin），用于控制面的动态白名单。
 *
 * http/https 返回真实 origin（浏览器会带真实的 Origin 头，静态白名单放不进去）；
 * `file:` / `app:` / `about:` / `data:` 要么发 `Origin: null`，要么不发 —— 静态白名单已覆盖。
 * 其余自定义 scheme（`vscode-file://vscode-app`、`chrome-extension://<id>` 等）Chromium
 * 会带上完整协议前缀的 Origin 头，静态白名单覆盖不到 —— 必须按真实源返回、走动态白名单。
 * v2.2.2 实测：Trae 的 workbench 页面就是 vscode-file 源，漏掉它整个浮层上行全是
 * Failed to fetch（面板显示「连接不上」）。
 */
export function originOfUrl(url) {
  try {
    const u = new URL(String(url ?? ''));
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    if (['file:', 'app:', 'about:', 'data:'].includes(u.protocol)) return null;
    // Node 的 URL 对非特殊 scheme 的 .origin 恒为 "null"，只能手工拼
    if (u.host) return `${u.protocol}//${u.host}`;
    return null;
  } catch {
    return null;
  }
}

/**
 * 挑出该拿 main 角色的 target。
 *
 * 输入 [{ id, width, height, visibilityState, hasFocus? }]；
 * 排序键 = (可见 ? 1 : 0) * visibleWeight + (有焦点 ? 1 : 0) * focusedWeight + 面积。
 *
 * 焦点权重是实测补出来的（v2.2）：即时设计开两个 1440x860 的窗口时，
 * 可见性和面积完全打平，main 的归属近似随机 —— 用户正盯着 workspace 窗口，
 * 徽标却挂在 fastPreview 上，看起来就是「没注入成功」。
 * document.hasFocus() 是唯一能区分「用户正在看哪个窗口」的页面内信号；
 * 没有任何窗口聚焦时（用户在别的应用里）全体为 false，自然退回可见性+面积。
 * 取不到任何合法输入时返回 null（调用方保持原状）。
 */
export function pickMainView(views, { visibleWeight = 1e12, focusedWeight = 1e11 } = {}) {
  let best = null;
  let bestScore = -1;
  for (const v of views ?? []) {
    if (!v?.id) continue;
    const area = Math.max(0, Number(v.width) || 0) * Math.max(0, Number(v.height) || 0);
    const score =
      (v.visibilityState === 'visible' ? visibleWeight : 0) +
      (v.hasFocus === true ? focusedWeight : 0) +
      area;
    if (score > bestScore) {
      bestScore = score;
      best = v.id;
    }
  }
  return best;
}

/** 读 plist 为 JSON。依赖 macOS 的 plutil。 */
export async function readPlist(file) {
  if (!exists(file)) return null;
  try {
    const { stdout } = await execFileAsync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', file], {
      maxBuffer: 8 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/** 判断可执行文件架构：arm64 / x86_64 / universal / unknown */
export async function readArch(binary) {
  if (!exists(binary)) return 'unknown';
  try {
    const { stdout } = await execFileAsync('/usr/bin/file', ['-b', binary]);
    const s = stdout.toLowerCase();
    if (s.includes('universal')) return 'universal';
    if (s.includes('arm64')) return 'arm64';
    if (s.includes('x86_64')) return 'x86_64';
  } catch {
    /* 忽略 */
  }
  return 'unknown';
}

/**
 * 在大二进制里搜文本特征串。分块读取 + 边界重叠，避免整文件进内存。
 * 早退：命中第一个匹配即返回。
 */
export async function scanBinary(file, regex, { maxBytes = 512 * 1024 * 1024, chunk = 4 * 1024 * 1024 } = {}) {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    const limit = Math.min(size, maxBytes);
    const overlap = 4096;
    let pos = 0;
    let carry = '';
    const buf = Buffer.allocUnsafe(chunk);
    while (pos < limit) {
      const toRead = Math.min(chunk, limit - pos);
      const { bytesRead } = await handle.read(buf, 0, toRead, pos);
      if (!bytesRead) break;
      const text = carry + buf.subarray(0, bytesRead).toString('latin1');
      re.lastIndex = 0;
      const m = re.exec(text);
      if (m) return m;
      carry = text.slice(Math.max(0, text.length - overlap));
      pos += bytesRead;
    }
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** HTTP GET JSON（仅用于 127.0.0.1 的 CDP 端点） */
export async function getJson(url, timeoutMs = 3000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** HTTP POST JSON */
export async function postJson(url, body, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: ctrl.signal,
    });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  } catch (e) {
    return { status: 0, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

/** 端口是否空闲（尝试监听） */
export function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, host);
  });
}

/** 进程是否存活 */
export function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 查出正在监听某个本机端口的进程 pid。
 * 用 spawn 返回的 pid 并不可靠 —— 有些应用会立刻 re-exec 或转交给已有实例，
 * 真正持有端口的往往是另一个 pid。回滚/还原时必须认准它。
 */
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

/**
 * 枚举本机进程（pid + 完整命令行）。
 *
 * 只用 `ps` 是不够的：`ps` 在某些受限环境下会直接 EPERM（沙箱、部分 MDM 策略、
 * 企业安全软件）。一旦枚举失败，调用方会误以为「应用没在运行」，于是带调试参数
 * 重新拉起一个 —— 而目标应用有单实例锁，新进程立刻自杀，端口永远不就绪。
 * 现象是「应用被拉起但调试端口 15 秒超时」，极难定位。
 * 所以这里补一条 `pgrep -fl` 兜底，并把「到底走通了没有」如实返回。
 */
let psWarned = false;

export async function listProcesses() {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-Ao', 'pid=,command='], { maxBuffer: 32 * 1024 * 1024 });
    const out = [];
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) out.push({ pid: Number(m[1]), command: m[2] });
    }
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
    const out = [];
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (m) out.push({ pid: Number(m[1]), command: m[2] });
    }
    if (out.length) return { procs: out, source: 'pgrep' };
  } catch (e) {
    if (!psWarned) {
      psWarned = true;
      console.error(`[proc] 进程枚举完全不可用（${e.code ?? e.message}）：无法判断应用是否在运行`);
    }
  }

  return { procs: [], source: null };
}

/** 解析进程列表，找出命令行里带 --remote-debugging-port 的进程 */
export function extractDebugPorts(procs) {
  const out = [];
  for (const { pid, command } of procs) {
    const pm = /--remote-debugging-port[=\s](\d+)/.exec(command);
    const pipe = /--remote-debugging-pipe/.test(command);
    if (!pm && !pipe) continue;
    out.push({ pid, command, port: pm ? Number(pm[1]) : null, pipe });
  }
  return out;
}

/**
 * 本进程的祖先 pid 集合。
 *
 * 用途：把「本工具的父/祖父应用」从可增强目标里摘出去。
 * 比如本工具是被某个 Electron 宿主拉起来的（或被别的注入工具拉起来、跑在它内部），
 * 那个宿主必然出现在祖先链上 —— 一旦用户对它点「以增强模式打开」，
 * 等于把自己的宿主杀掉，整个会话当场断掉，而且无法自愈。
 * 按 pid 判断比按 bundleId 硬编码可靠得多，换宿主也不用改代码。
 */
export async function ancestorPids(maxDepth = 12) {
  const out = new Set();
  // 第一跳不依赖任何外部命令：Node 自己就知道父进程是谁。
  if (process.ppid && process.ppid > 1) out.add(process.ppid);

  let pid = process.pid;
  for (let i = 0; i < maxDepth; i += 1) {
    try {
      const { stdout } = await execFileAsync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: 2000 });
      const ppid = Number(String(stdout).trim());
      if (!Number.isFinite(ppid) || ppid <= 1 || out.has(ppid)) break;
      out.add(ppid);
      pid = ppid;
    } catch {
      // ps 不可用（受限环境）只能拿到第一跳。
      // 这是可接受的退化：正常分发形态下 ps 一定可用，且真正的致命场景
      // （目标无调试端口、我们会杀掉并重启它）本来就会被更严的检查挡住。
      break;
    }
  }
  return out;
}

export function appSupportDir() {
  const base = IS_MAC ? path.join(os.homedir(), 'Library/Application Support') : os.homedir();
  const dir = path.join(base, 'cdp-enhancer');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function stateFile() {
  return path.join(appSupportDir(), 'state.json');
}

export function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  } catch {
    return { apps: {}, controlPort: null };
  }
}

export function writeState(state) {
  try {
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2));
  } catch (e) {
    // 写不进去不能让主流程挂掉
    console.error('[state] 写入失败:', e.message);
  }
}

export { execFileAsync };
