/**
 * 平台抽象层入口（DESIGN 附录 H.2）。
 *
 * 按 process.platform 分发到 darwin.js / win32.js / linux.js：
 *   - `id` 同步可读（scanner / UI 直接引用）；
 *   - 其余方法转发到对应模块，**惰性 import**——mac 上永远不会加载 win32.js /
 *     linux.js（它们虽无顶层副作用，但加载本身就是不该发生的平台越界）；
 *   - 未识别的平台（freebsd 等）按 linux（POSIX）处理，如实回报 'linux'。
 *
 * 对 win32/linux 只存在「纯函数单测 + 语法检查」级别的验证（诚实边界，附录 H 序）；
 * 真机验收走 docs/platform-checklist.md。
 */
import os from 'node:os';
import path from 'node:path';

const PLATFORM_ID =
  process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux';

let modPromise = null;

async function load() {
  // 动态 import 的路径按平台唯一确定；模块内无顶层副作用，加载顺序无关紧要
  modPromise ??= import(`./${PLATFORM_ID}.js`);
  return modPromise;
}

/** 转发到平台模块的同名方法 */
const fwd = (name) => (...args) => load().then((m) => m[name](...args));

const platform = {
  get id() {
    return PLATFORM_ID;
  },
  /**
   * appSupport 顶层目录（appSupportDir = join(appDataRoot(), 'cdp-enhancer')）。
   * 纯路径计算、无进程调用，**同步**实现——util.appSupportDir() / prefs.prefsDir()
   * 是同步契约（stateFile、扫描缓存等都是同步路径拼接），不能等一次动态 import。
   * 与各平台模块的同名实现语义一致（test/platform.mjs 有对账断言）。
   */
  appDataRoot() {
    switch (PLATFORM_ID) {
      case 'darwin':
        return path.join(os.homedir(), 'Library/Application Support');
      case 'win32':
        return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      default:
        return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    }
  },
  /**
   * 已安装应用发现 → 候选数组（元数据 + 内核证据 + 运行态）。
   * 三级分类（A/B/C）与 reason 措辞由 scanner 统一给出。
   * @param {object} ctx { procs, debugProcs, ancestors, procSource, cache, seen }
   */
  scanInstalledApps: fwd('scanInstalledApps'),
  /** 平台退出链路（darwin: osascript→SIGTERM→SIGKILL；win32: taskkill→/F /T；linux: SIGTERM→SIGKILL） */
  quitAppGraceful: fwd('quitAppGraceful'),
  /** 把目标应用带到前台（「打开面板」前置步骤；尽力而为，失败返回 false） */
  activateApp: fwd('activateApp'),
  /** 最后手段：杀整棵进程树 */
  killTree: fwd('killTree'),
  /**
   * 进程枚举。返回 { procs, source }（source 为 null 表示完全不可用，B.3：
   * 调用方必须据此拒绝增强，而不是把「不知道」当「没运行」）。
   * 注：H.2 草图写的是裸数组，这里保留 util 时代就有的失败感知形状——
   * processInfoUnavailable 依赖它。
   */
  listProcesses: fwd('listProcesses'),
  /** 端口反查 pid（回滚 / 对账用，B.4） */
  pidOnPort: fwd('pidOnPort'),
  /** e2e / 探测用 Chrome 候选（H.1「e2e Chrome 路径」） */
  chromeCandidates: fwd('chromeCandidates'),
  /**
   * 归属校验的 URL-路径匹配（纯函数，**同步**分发——scanner 的打分表达式在同步布尔
   * 上下文里使用它；走 fwd() 会得到 Promise 恒真值，导致任何 URL 都白得 3 分 pathHit，
   * 复用端口的严格门槛被架空（e2e「复用端口时门槛提高到 3」抓到的回归）。
   * 与各平台模块同名实现逐字等价（test/platform.mjs 有对账断言）。
   */
  pathMatchesUrl(url, appPath) {
    const u = String(url ?? '');
    const p = String(appPath ?? '').toLowerCase();
    if (PLATFORM_ID === 'win32') {
      // 与 platform/win32.js 的 winUrlForCompare / winPathForCompare 逐字等价
      let s = u.toLowerCase();
      if (s.startsWith('file:///')) s = s.slice('file:///'.length);
      else if (s.startsWith('file://')) s = s.slice('file://'.length);
      return s.includes(p.replace(/\\/g, '/'));
    }
    return u.includes(p);
  },
  /** GUI 拉起目标应用时的 cwd（纯函数，同步分发——spawn options 不接受 Promise） */
  spawnCwd() {
    return PLATFORM_ID === 'win32' ? undefined : '/';
  },
  /** spawnEnv 的 PATH 前置段（纯函数，同步分发；win32 为 null：沿用宿主 PATH） */
  defaultPathPrepend() {
    switch (PLATFORM_ID) {
      case 'darwin':
        return '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
      case 'win32':
        return null;
      default:
        return '/usr/local/bin:/usr/bin:/bin';
    }
  },
};

export default platform;
export { PLATFORM_ID };
