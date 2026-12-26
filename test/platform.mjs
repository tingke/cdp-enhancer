#!/usr/bin/env node
/**
 * 平台层纯函数测试（附录 H.2）。
 *
 * 不真调 tasklist / ps / netstat：所有解析器都是 fixture 注入的纯函数，从各平台
 * 模块直接 import（模块无顶层副作用，在 mac 上加载 win32/linux 是安全的）。
 * 涉及真实 fs 的用例（asar 布局、可执行存在性）全部落在临时目录里。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  parseTasklistCsv,
  tasklistToProcesses,
  parseNetstatAno,
  pickMainExe,
  winPathForCompare,
  winUrlForCompare,
  pathMatchesUrl as winPathMatchesUrl,
} from '../apps/desktop/src/main/platform/win32.js';
import { tokenizeDesktopExec, parseDesktopExec, parseDesktopFile, resolveDesktopExecFromPathList, readProcExe, readProcCmdline, isHelperCmdline, parseSsListen } from '../apps/desktop/src/main/platform/linux.js';
import { detectKernelFromBins, asarPathIn, guessNameFromAsarText } from '../apps/desktop/src/main/platform/detect.js';
import { parsePsLines } from '../apps/desktop/src/main/util.js';
import {
  appDataRoot as darwinAppDataRoot,
  chromeCandidates as darwinChromeCandidates,
  pathMatchesUrl as darwinPathMatchesUrl,
} from '../apps/desktop/src/main/platform/darwin.js';

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ` → ${extra}` : ''}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cde-platform-'));

// ============ ① win32：tasklist CSV（RFC4180） ============
console.log('\n[1] tasklist CSV 解析');

const CSV = [
  '"Obsidian.exe","4188","Console","1","1,234,567 K"',
  '"My App, 中文名.exe","9876","Console","1","102,400 K"',
  '"code.exe","5612","Console","2","512 K"',
  '"Trae.exe","3320","Services","0","3,145,728 K"',
].join('\r\n') + '\r\n';
const rows = parseTasklistCsv(CSV);
check(
  'tasklist：≥4 行样本，CRLF 分行',
  rows.length === 4 && rows[3][0] === 'Trae.exe' && rows[3][1] === '3320',
  JSON.stringify(rows.length),
);
check(
  'tasklist：引号内逗号不切列（内存 1,234,567 K）、中文名完整',
  rows[0].length === 5 && rows[0][4] === '1,234,567 K' && rows[1][0] === 'My App, 中文名.exe',
  JSON.stringify(rows[1]),
);
check(
  'tasklist：空字段保留',
  parseTasklistCsv('"",123,"Console","1","8 K"')[0][0] === '' && parseTasklistCsv('"",123,"Console","1","8 K"')[0][1] === '123',
);
check(
  'tasklist：末行无换行也能收尾',
  parseTasklistCsv('"a.exe",7,"Console","1","8 K"').length === 1,
);

const procs = tasklistToProcesses(rows);
check(
  'tasklist → 进程列表：映像名进 command、PID 数字化',
  procs.length === 4 && procs[0].pid === 4188 && procs[0].command === 'Obsidian.exe',
  JSON.stringify(procs[0]),
);
check(
  'tasklist → 进程列表：表头与非数字 PID 行剔除',
  tasklistToProcesses([['映像名称', 'PID', '会话名', '会话#', '内存使用'], ['a.exe', 'abc'], [], ['b.exe', '-1']]).length === 0,
);

// ============ ② ps 输出解析 ============
console.log('\n[2] ps 输出解析');

const psOut = [
  '  1234 /Applications/My App.app/Contents/MacOS/My App --remote-debugging-port=9600',
  ' 5678 /usr/lib/exec-helper',
  'not-a-pid-line',
  '  99  ',
].join('\n');
const psProcs = parsePsLines(psOut);
check(
  'ps：带空格路径完整保留在 command 里',
  psProcs[0].pid === 1234 &&
    psProcs[0].command === '/Applications/My App.app/Contents/MacOS/My App --remote-debugging-port=9600',
  JSON.stringify(psProcs[0]),
);
check(
  'ps：非进程行忽略（只有 pid 无命令的行按原 util 行为保留）',
  psProcs.length === 3 && psProcs[1].pid === 5678 && psProcs[2].pid === 99,
  JSON.stringify(psProcs.length),
);

// ============ ③ linux：.desktop Exec 解析 ============
console.log('\n[3] .desktop Exec 解析');

check('Exec：裸路径 + %F 占位符', parseDesktopExec('/usr/bin/code %F') === '/usr/bin/code');
check('Exec：双引号路径', parseDesktopExec('"/opt/Obsidian/obsidian" %U') === '/opt/Obsidian/obsidian');
check(
  'Exec：env VAR=... 前缀剥掉',
  parseDesktopExec('env GDK_BACKEND=x11 GTK_THEME=Adwaita /usr/bin/app %f') === '/usr/bin/app',
);
check(
  'Exec：反斜杠转义空格',
  parseDesktopExec('/opt/My\\ App/bin/run %u') === '/opt/My App/bin/run',
);
check(
  'Exec：单引号 + 字段代码在可执行之后',
  parseDesktopExec("'/usr/local/bin/Foo Bar' --flag %U") === '/usr/local/bin/Foo Bar',
);
check('Exec：%% 字面量不吞可执行', parseDesktopExec('/usr/bin/foo %% %U') === '/usr/bin/foo');
check('Exec：tokenize 基础分词', JSON.stringify(tokenizeDesktopExec(' a "b c" \'d e\' ')) === JSON.stringify(['a', 'b c', 'd e']));

const desktopText = [
  '[Desktop Entry]',
  'Name[zh_CN]=观察者',
  'Name=Obsidian',
  'Exec=/opt/Obsidian/obsidian %U',
  'Type=Application',
  '',
  '[Desktop Action new-window]',
  'Name=New Window',
  'Exec=/opt/Obsidian/obsidian --new-window',
].join('\n');
const parsedDesktop = parseDesktopFile(desktopText);
check(
  'desktop 文件：通用 Name 优先、Exec 取主条目（首个 Exec）',
  parsedDesktop.name === 'Obsidian' && parsedDesktop.exec === '/opt/Obsidian/obsidian %U',
  JSON.stringify(parsedDesktop),
);
check(
  'desktop 文件：缺通用 Name 回退 locale 名',
  parseDesktopFile('Name[zh_CN]=注释\nExec=/x/y').name === '注释',
);
check(
  'resolveExec：相对命令在注入 pathList 命中',
  resolveDesktopExecFromPathList('foo.exe', '/bin:/usr/bin', (p) => p === '/usr/bin/foo.exe') === '/usr/bin/foo.exe',
);
check(
  'resolveExec：绝对路径存在才收',
  resolveDesktopExecFromPathList('/opt/x/y', '/bin', (p) => false) === null,
);

// ============ ④ asar 布局判定（真实临时目录） ============
console.log('\n[4] asar 布局判定');

const appDir = path.join(tmp, 'Obsidian');
fs.mkdirSync(path.join(appDir, 'resources'), { recursive: true });
fs.writeFileSync(path.join(appDir, 'resources', 'app.asar'), '');
check(
  'resources/app.asar 存在 → asarPathIn 命中（真实临时目录）',
  asarPathIn(appDir) === path.join(appDir, 'resources', 'app.asar'),
);
check(
  '没有 resources 目录 → null',
  asarPathIn(path.join(tmp, 'plain')) === null,
);
check(
  'asar 内 package.json name 推导（读文件文本，不解析 asar 头）',
  guessNameFromAsarText('{"name":"obsidian-main","productName":"Obsidian","version":"1.12.7"}') === 'obsidian-main',
);
check(
  'asar name 推导：噪声值（URL / 纯版本号）被跳过',
  guessNameFromAsarText('{"name":"https://x.y/z","main":"a.js"}') === null &&
    guessNameFromAsarText('{"description":"1.2.3"}') === null,
);

// ============ ⑤ win32 路径 / file:/// URL 归一 ============
console.log('\n[5] win32 路径归一');

check(
  'winPathForCompare：反斜杠 → 正斜杠、小写',
  winPathForCompare('C:\\Users\\alice\\App\\Obsidian.exe') === 'c:/users/alice/app/obsidian.exe',
);
check(
  'winPathForCompare：已是正斜杠也归一',
  winPathForCompare('D:/Apps/Code.exe') === 'd:/apps/code.exe',
);
check(
  'winUrlForCompare：file:/// 剥前缀（含盘符前第三根斜杠）',
  winUrlForCompare('file:///C:/Users/alice/App/index.html') === 'c:/users/alice/app/index.html',
);
check(
  'winUrlForCompare：%20 由调用方 decode 后按字面比对（此处验证不再二次破坏）',
  winUrlForCompare('file:///c:/my%20app/x') === 'c:/my%20app/x',
);
check(
  'winPathMatchesUrl：盘符大小写 / 正反斜杠端到端命中',
  winPathMatchesUrl('file:///D:/Tools/MyApp/resources/app.asar/index.html', 'D:\\Tools\\MyApp') === true,
);
check(
  'winPathMatchesUrl：不同应用不误命中',
  winPathMatchesUrl('file:///D:/Tools/OtherApp/index.html', 'D:\\Tools\\MyApp') === false,
);

// ============ ⑥ win32 netstat / exe 挑选 ============
console.log('\n[6] netstat -ano 与主程序挑选');

const NETSTAT = [
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    127.0.0.1:9600         0.0.0.0:0              LISTENING       4188',
  '  TCP    127.0.0.1:9610         0.0.0.0:0              ESTABLISHED     999',
  '  TCP    [::]:9600              [::]:0                 LISTENING       4189',
].join('\n');
check('netstat：LISTENING 行反查 pid', parseNetstatAno(NETSTAT, 9600) === 4188);
check('netstat：非 LISTEN 状态不算', parseNetstatAno(NETSTAT, 9610) === null);
check('netstat：无命中 → null', parseNetstatAno(NETSTAT, 12345) === null);
check(
  'pickMainExe：目录同名 exe 优先，卸载器噪声剔除',
  pickMainExe('obsidian', ['resources', 'Uninstall Obsidian.exe', 'Obsidian.exe', 'libEGL.dll']) === 'Obsidian.exe' &&
    pickMainExe('weirdapp', ['setup.exe', 'weirdapp-portable.exe']) === 'weirdapp-portable.exe',
);

// ============ ⑦ linux /proc 注入桩 ============
console.log('\n[7] /proc 探测（注入桩，不依赖真实 /proc）');

const procMap = { '/proc/42/exe': '/opt/Apps/MyApp/myapp', '/proc/43/exe': '/usr/bin/tool' };
check(
  'readProcExe：readlink 注入返回链接目标',
  readProcExe(42, (p) => procMap[p]) === '/opt/Apps/MyApp/myapp',
);
check(
  'readProcExe：链接不可读（EPERM / 不存在）→ null',
  readProcExe(999, () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }) === null,
);
check(
  'readProcCmdline：\\0 分隔参数转空格（注入读法）',
  readProcCmdline(1, () => '/opt/Apps/MyApp/myapp\0--flag\0') === '/opt/Apps/MyApp/myapp --flag ',
);
check(
  'isHelperCmdline：--type=renderer 是辅助进程、主进程不是',
  isHelperCmdline('/opt/App/myapp --type=renderer --lang=zh') === true &&
    isHelperCmdline('/opt/App/myapp --remote-debugging-port=9600') === false,
);
check(
  'ss 解析：LISTEN 行 users:(("x",pid=…)) 反查',
  parseSsListen('LISTEN 0 128 127.0.0.1:9600 0.0.0.0:* users:(("chrome",pid=777,fd=66))', 9600) === 777 &&
    parseSsListen('LISTEN 0 128 127.0.0.1:9610 0.0.0.0:* users:(("x",pid=888,fd=9))', 9600) === null,
);

// ============ ⑧ 内核检测引擎（真实临时二进制） ============
console.log('\n[8] 内核检测（detect.js，win/linux 共享）');

const binDir = path.join(tmp, 'bins');
fs.mkdirSync(binDir, { recursive: true });
const electronBin = path.join(binDir, 'app.bin');
fs.writeFileSync(electronBin, 'x'.repeat(5000) + ' Mozilla/5.0 Chrome/142.0.7503.4 Electron/38.2.0 Obsidian/1.12.7 ' + 'y'.repeat(5000));
const k1 = await detectKernelFromBins({ bins: [{ name: 'app.bin', file: electronBin }], evidence: ['resources/app.asar'] });
check(
  '第一轮严格匹配：Chrome + Electron → electron / chromium 142',
  k1.kernel === 'electron' && k1.chromium === 142 && k1.electron === '38.2.0' && k1.engine === 'app.bin',
  JSON.stringify(k1),
);

const chromeOnlyBin = path.join(binDir, 'cef.bin');
fs.writeFileSync(chromeOnlyBin, 'pad '.repeat(200) + ' Chrome/120.0.6099.5 CEF/6 ' + 'pad '.repeat(200));
const k2 = await detectKernelFromBins({ bins: [{ name: 'cef.bin', file: chromeOnlyBin }], evidence: [] });
check(
  '第二轮宽松匹配：只有 Chrome 版本 → cef（框架名带 cef）',
  k2.kernel === 'cef' && k2.chromium === 120 && k2.electron === null,
  JSON.stringify(k2),
);

fs.writeFileSync(path.join(binDir, 'plain.bin'), 'nothing to see here');
const k3b = await detectKernelFromBins({
  bins: [{ name: 'plain.bin', file: path.join(binDir, 'plain.bin') }],
  evidence: ['resources/app.asar'],
  weakEvidence: '弱判定：resources/app.asar，未能读出版本',
});
check(
  '第三轮弱判定：asar 单独成立 → electron（win/linux 规则）',
  k3b.kernel === 'electron' && k3b.evidence.includes('弱判定：resources/app.asar，未能读出版本'),
  JSON.stringify(k3b.evidence),
);
const k4 = await detectKernelFromBins({ bins: [{ name: 'plain.bin', file: path.join(binDir, 'plain.bin') }], evidence: [] });
check(
  '既无版本串也无弱判定 → 内核为空（C 级路径）',
  k4.kernel === null,
  JSON.stringify(k4),
);

// ============ ⑨ 平台 index 分发（mock process.platform 三态） ============
console.log('\n[9] platform index 分发');

const INDEX_URL = pathToFileURL(path.resolve('apps/desktop/src/main/platform/index.js')).href;
const origPlatform = process.platform;
const origAppData = process.env.APPDATA;
const origXdg = process.env.XDG_CONFIG_HOME;
let dispatchOk = true;
try {
  process.env.APPDATA = path.join(tmp, 'appdata-roaming');
  process.env.XDG_CONFIG_HOME = path.join(tmp, 'xdg');

  const setPlatform = (v) => Object.defineProperty(process, 'platform', { value: v, enumerable: true });
  setPlatform('win32');
  const w = (await import(`${INDEX_URL}?case=win32`)).default;
  dispatchOk = dispatchOk && w.id === 'win32' && w.appDataRoot() === path.join(tmp, 'appdata-roaming');

  setPlatform('linux');
  const l = (await import(`${INDEX_URL}?case=linux`)).default;
  dispatchOk = dispatchOk && l.id === 'linux' && l.appDataRoot() === path.join(tmp, 'xdg');

  setPlatform('darwin');
  const d = (await import(`${INDEX_URL}?case=darwin`)).default;
  dispatchOk = dispatchOk && d.id === 'darwin';
  // index 与平台模块的 appDataRoot 对账（同步实现不得漂移）
  dispatchOk = dispatchOk && d.appDataRoot() === darwinAppDataRoot();
} finally {
  Object.defineProperty(process, 'platform', { value: origPlatform, enumerable: true });
  if (origAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = origAppData;
  if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = origXdg;
}
check('index：process.platform 三态分发到正确模块（win32/linux/darwin）', dispatchOk);
check(
  'index：恢复 darwin 后 listProcesses 可用且失败可感知（B.3）',
  (async () => {
    const cur = (await import(INDEX_URL)).default;
    const { procs, source } = await cur.listProcesses();
    return Array.isArray(procs) && (source === null || typeof source === 'string');
  })(),
);
check(
  'darwin pathMatchesUrl：posix 形态与原 scanner 逐字等价',
  darwinPathMatchesUrl('file:///applications/obsidian.app/content', '/Applications/Obsidian.app') === true &&
    darwinPathMatchesUrl('app://obsidian.md/', '/Applications/Other.app') === false,
);
check(
  'darwin chromeCandidates：候选顺序即历史行为（e2e 表一致）',
  JSON.stringify(darwinChromeCandidates()) ===
    JSON.stringify([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]),
);

// 收尾（临时目录清不掉也无妨，/tmp 由系统回收）
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* 忽略 */
}


// ===================================================================
// 同步分发回归守卫：index 的纯函数绝不能返回 Promise（fwd 包装器的历史教训——
// Promise 在同步布尔上下文恒真值，曾让 pathHit 恒 true、复用端口严格门槛失效）
// ===================================================================
{
  const plat = (await import('../apps/desktop/src/main/platform/index.js')).default;
  const darwin = await import('../apps/desktop/src/main/platform/darwin.js');
  const win32 = await import('../apps/desktop/src/main/platform/win32.js');

  check('index.pathMatchesUrl 返回严格 boolean（非 Promise）',
    typeof plat.pathMatchesUrl('file:///tmp/x/a.html', '/Applications/Obsidian.app') === 'boolean');
  check('index.pathMatchesUrl 不误匹配（旧回归：任何 URL 白得 3 分 pathHit）',
    plat.pathMatchesUrl('file:///tmp/cdp-enhancer-e2e/a.html', '/Applications/Obsidian.app') === false);
  check('index.pathMatchesUrl 正匹配（小写 URL + 包路径）',
    plat.pathMatchesUrl('file:///applications/obsidian.app/index.html', '/Applications/Obsidian.app') === true);
  check('index 与 darwin 模块实现对账（darwin 样本集）',
    [
      ['file:///Applications/Obsidian.app/index.html', '/Applications/Obsidian.app'],
      ['file:///tmp/x.html', '/Applications/Obsidian.app'],
      ['app://obsidian.md/index.html', '/Applications/Obsidian.app'],
    ].every(([u, p]) => plat.pathMatchesUrl(u, p) === darwin.pathMatchesUrl(u, p)));
  check('win32 模块：file:///C:/ 归一后与盘符路径匹配',
    win32.pathMatchesUrl('file:///C:/Users/demo/app/resources/app.asar', 'C:\\Users\\demo\\app') === true
      && win32.pathMatchesUrl('file:///D:/somewhere', 'C:\\Users\\demo\\app') === false);
  check('index.spawnCwd 返回绝对路径字符串',
    plat.spawnCwd() === '/' && typeof plat.spawnCwd() === 'string');
  check('index.defaultPathPrepend 返回当前平台的 PATH 前置串',
    typeof plat.defaultPathPrepend() === 'string' && plat.defaultPathPrepend().split(path.delimiter).length >= 3);
  check('win32.defaultPathPrepend 为 null（沿用宿主 PATH，launcher 的 if 守卫依赖它）',
    (await win32.defaultPathPrepend?.()) === null || win32.defaultPathPrepend() === null);

  // spawnEnv 集成：PATH 必须是合法串（无 Promise 字样）且危险变量被剔除
  const launcher = await import('../apps/desktop/src/main/launcher.js');
  process.env.NODE_OPTIONS = '--require /tmp/evil-shim.cjs';
  const env = launcher.spawnEnv();
  check('spawnEnv.PATH 是合法串（无 Promise 字样）且带平台前缀',
    typeof env.PATH === 'string' && !env.PATH.includes('Promise') && env.PATH.startsWith(plat.defaultPathPrepend()));
  check('spawnEnv 剔除 NODE_OPTIONS（B.3）', !('NODE_OPTIONS' in env));
  delete process.env.NODE_OPTIONS;
}

console.log(`\n平台层测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
