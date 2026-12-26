/**
 * P0 + P1 端到端验证。
 *
 * 靶子：临时 profile 的 Chrome（不动你正在跑的任何应用，用完即杀）。
 * 覆盖：端口归属校验 → 附着 → 注入 → 回读双确认 → Shadow DOM →
 *       刷新后自动重挂 → 跳转后自动重挂 → HTTP 反向通道 → 异常可见性。
 *
 * 运行: pnpm e2e
 *
 * 靶子 Chrome 路径三平台解析：CDE_E2E_CHROME 显式指定优先；否则按
 * process.platform 从候选列表取第一个存在的（darwin 保持 /Applications 下
 * Chrome / Chromium 的历史行为，win / linux 见下方候选表）。全部落空时
 * 报错列出已尝试路径并提示设 CDE_E2E_CHROME。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ControlPlane } from '../apps/desktop/src/main/control-plane.js';
import { SessionManager, isBlankView } from '../apps/desktop/src/main/session.js';
import { PluginHost, buildPageRuntime } from '../apps/desktop/src/main/plugin-host.js';
import { verifyPortOwnership } from '../apps/desktop/src/main/scanner.js';
import { buildPayload, cleanupExpression, verifyExpression } from '../apps/desktop/src/main/payload.js';
import { getJson, isPortFree, originOfUrl, pickMainView, readState, sleep, stateFile } from '../apps/desktop/src/main/util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = '/tmp/cdp-enhancer-e2e';

// ---------- Chrome 路径解析（三平台） ----------
// 附录 H.1「e2e Chrome 路径」：env 优先，否则平台候选列表取第一个存在的。
// darwin 候选顺序即历史行为（本机装了 Chrome 就和从前完全一致）。
const CHROME_CANDIDATES = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  win32: [
    process.env.ProgramFiles
      ? path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    process.env['ProgramFiles(x86)']
      ? path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
  ].filter(Boolean),
  linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
};

/** PATH 上查找（linux 发行版包管理器装的 chrome / chromium 没有固定绝对路径） */
function whichPath(command) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, command);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      /* 换下一个目录 */
    }
  }
  return null;
}

/** 返回 { exe, tried }；exe 为 null 表示没找到 —— import 阶段不抛错，由 main() 报错 */
function resolveChrome() {
  const tried = [];
  const candidates = process.env.CDE_E2E_CHROME
    ? [process.env.CDE_E2E_CHROME]
    : (CHROME_CANDIDATES[process.platform] ?? []);
  for (const candidate of candidates) {
    const resolved = path.isAbsolute(candidate)
      ? (fs.existsSync(candidate) ? candidate : null)
      : whichPath(candidate);
    if (resolved) return { exe: resolved, tried };
    tried.push(candidate);
  }
  return { exe: null, tried };
}

const CHROME_RESOLVED = resolveChrome();
const CHROME = CHROME_RESOLVED.exe;
// darwin 保留 bundle 目录语义（APP.path / 端口归属的「包路径」证据用它）；
// 其余平台没有 bundle 概念，直接用可执行文件路径
const CHROME_APP = process.platform === 'darwin' && CHROME
  ? path.resolve(CHROME, '..', '..', '..')
  : CHROME;
export { CHROME, CHROME_APP, CHROME_RESOLVED };

// 落盘全部圈进临时目录（util.appSupportDir / shared.prefs 都在调用时读这两个 env），
// 不碰真实 ~/Library/Application Support —— 沙箱 / 无头环境里那里面经常不可写（EPERM）
process.env.CDE_APP_SUPPORT_DIR = path.join(TMP, 'app-support');
process.env.CDE_PREFS_DIR = path.join(TMP, 'app-support');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function page(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { margin:0; padding:48px; font-family:-apple-system,"PingFang SC",sans-serif; background:#f6f7f9; color:#222; }
  h1 { font-size:22px; font-weight:600; margin:0 0 8px; }
  p { color:#666; margin:0 0 20px; }
  .card { background:#fff; border:1px solid #e4e6eb; border-radius:10px; padding:20px 24px; max-width:520px; }
</style></head>
<body><div class="card"><h1>${title}</h1><p>${body}</p></div></body></html>`;
}

/**
 * 兜底清扫：Chrome 有自己的 re-exec / 进程转交行为，负 pid 组杀与 child.kill
 * 都可能扑空，残留的临时实例会一直占着端口池（实测 9600 被占到下一轮 e2e）。
 * 靶子的唯一指纹是临时 profile 目录，按它 pgrep 再补一刀。
 */
function killLeftoverTargets() {
  try {
    const out = execFileSync('pgrep', ['-f', TMP], { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      const pid = Number.parseInt(line, 10);
      if (!Number.isInteger(pid) || pid === process.pid) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* 已经退出 */
      }
    }
  } catch {
    /* pgrep 无匹配或不可用 —— 没有残留，正合适 */
  }
}

/** 合成一个「目标应用」描述，等价于扫描器输出的 A 类条目 */
const APP = {
  id: 'com.google.Chrome',
  name: 'Google Chrome',
  bundleId: 'com.google.Chrome',
  bundleName: 'Chrome',
  path: CHROME_APP,
  execPath: CHROME,
  kernel: 'chromium',
  electron: null,
  chromium: null,
  grade: 'A',
  isSelf: false,
  running: false,
  debugPort: null,
};

async function freePort(from = 9600) {
  for (let p = from; p < 9700; p += 1) if (await isPortFree(p)) return p;
  throw new Error('无空闲端口');
}

async function waitFor(fn, { timeout = 15000, interval = 150 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(interval);
  }
  return false;
}

/** 带自定义 Origin 头发请求。浏览器 forbid 手工设置 Origin，只有 node 能这么干 */
function rawRequest(url, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method: 'GET', headers },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  if (!CHROME) {
    throw new Error(
      `找不到 Chrome 可执行文件（已尝试: ${CHROME_RESOLVED.tried.join(' , ') || '无候选'}）。` +
      '请安装 Chrome/Chromium，或设 CDE_E2E_CHROME=/绝对路径/chrome 后重试',
    );
  }
  if (!fs.existsSync(path.join(ROOT, 'packages/overlay/dist/overlay.iife.js'))) {
    throw new Error('缺少 packages/overlay/dist/overlay.iife.js，请先运行 pnpm build');
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, 'profile'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'a.html'), page('测试页 A', '这是被注入的目标页面。浮层应出现在右上角。'));
  fs.writeFileSync(path.join(TMP, 'b.html'), page('测试页 B', '页面已跳转，注入应当自动重新执行。'));

  // 会话登记会写真实的状态文件；测试跑完必须还原，否则会抹掉正在跑的宿主记录
  const stateBackup = fs.existsSync(stateFile()) ? fs.readFileSync(stateFile(), 'utf8') : null;
  const restoreStateFile = () => {
    try {
      if (stateBackup !== null) fs.writeFileSync(stateFile(), stateBackup);
      else if (fs.existsSync(stateFile())) fs.rmSync(stateFile(), { force: true });
    } catch (e) {
      console.warn('状态文件还原失败:', e.message);
    }
  };

  const port = await freePort();
  // 受限沙箱（无 GUI 会话 / 禁止 Chrome 自身 sandbox）里 Chrome 会因 GPU 进程起不来而直接退出：
  // 表现为「端口一直不就绪」，完全指不到真因。用 CDE_E2E_NO_SANDBOX=1 显式降级，仅限调试 / CI 环境。
  const sandboxArgs = process.env.CDE_E2E_NO_SANDBOX ? ['--no-sandbox', '--disable-dev-shm-usage'] : [];
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      ...sandboxArgs,
      '--hide-scrollbars',
      '--window-size=1280,800',
      `--user-data-dir=${path.join(TMP, 'profile')}`,
      `--remote-debugging-port=${port}`,
      `file://${path.join(TMP, 'a.html')}`,
    ],
    { detached: true, stdio: 'ignore' },
  );
  chrome.unref();

  const control = new ControlPlane({ persistState: false });
  const sessions = new SessionManager({ controlPlane: control, pluginHost: null });
  // 用临时 plugin-state.json，避免被 ~/Library/Application Support/cdp-enhancer/plugin-state.json
  // 里的 disabled 数组影响（之前踩过：element-picker 被停用 → 功能面板只剩「状态」页 → 这两
  // 项「面板含插件注册的功能页 / 插件功能页已挂载内容」必挂）。同时把 trashDir 指向 tmp，
  // 万一有插件被删也是丢在临时目录里。
  const tmpPluginState = path.join(TMP, 'plugin-state.json');
  const tmpTrash = path.join(TMP, 'plugins-trash');
  fs.mkdirSync(tmpTrash, { recursive: true });
  fs.writeFileSync(tmpPluginState, JSON.stringify({ disabled: [] }, null, 2));
  const pluginHost = new PluginHost({
    controlPlane: control,
    stateFile: tmpPluginState,
    trashDir: tmpTrash,
  });
  pluginHost.getSessionsHook = () => sessions.status().sessions;
  sessions.pluginHost = pluginHost;
  control.context = { sessions, pluginHost, scan: () => sessions.scan() };

  try {
    console.log(`\n[1] 拉起 Chrome（端口 ${port}）并等待调试端点`);
    const ready = await waitFor(async () => !!(await getJson(`http://127.0.0.1:${port}/json/version`, 1500)), {
      timeout: 20000,
    });
    check('调试端点可达', ready);
    if (!ready) throw new Error('端口未就绪，后续无法进行');
    const version = await getJson(`http://127.0.0.1:${port}/json/version`);
    console.log(`      Browser: ${version.Browser}`);

    console.log('\n[2] 端口归属校验（防止注入到错误的 Chromium 实例）');
    // 归属校验会用到扫描阶段读到的内核大版本，这里按真实端点回填，避免写死版本号
    const major = Number((version.Browser ?? '').match(/Chrome\/(\d+)/)?.[1]);
    if (Number.isFinite(major)) APP.chromium = major;
    const own = await verifyPortOwnership(port, APP, { getJson });
    check('目标端口归属校验通过', own.ok, `得分 ${own.score} · ${own.browser}`);
    // 同一个目标：默认门槛接受「内核版本指纹」这一条信号，严格门槛不接受
    const strictSame = await verifyPortOwnership(port, APP, { getJson, strict: true });
    check('复用端口时门槛提高到 3', strictSame.score >= 2 && !strictSame.ok,
      `得分 ${strictSame.score}/${strictSame.threshold} · 内核命中=${strictSame.chromiumHit ?? '无'}`);
    const wrong = await verifyPortOwnership(port, {
      ...APP,
      name: 'Obsidian',
      bundleId: 'md.obsidian',
      bundleName: 'Obsidian',
      path: '/Applications/Obsidian.app',
      chromium: null,
    }, { getJson });
    check('非目标应用被拒绝', !wrong.ok, `得分 ${wrong.score}`);

    console.log('\n[2.6] 视图角色判定（纯函数，多 view 应用的核心）');
    // 同一个窗口里的标签条 BrowserView 只有 40px 高 —— 绝不能让浮层落在它上面
    const strip = { id: 'strip', width: 1440, height: 40, visibilityState: 'visible' };
    const content = { id: 'content', width: 1440, height: 860, visibilityState: 'visible' };
    check('同可见：大视口胜出', pickMainView([strip, content]) === 'content');
    // 即时设计实测：两个 1440x860 窗口可见性面积全打平，main 归属近似随机，
    // 用户盯着 workspace 窗口徽标却挂在 fastPreview 上 —— 焦点是唯一裁决信号
    const winA = { id: 'a', width: 1440, height: 860, visibilityState: 'visible', hasFocus: false };
    const winB = { id: 'b', width: 1440, height: 860, visibilityState: 'visible', hasFocus: true };
    check('同尺寸双窗口：有焦点的拿到 main', pickMainView([winA, winB]) === 'b');
    check('焦点压过面积', pickMainView([winB, { id: 'big', width: 3840, height: 2160, visibilityState: 'visible' }]) === 'b');
    check(
      '都没焦点时退回可见性+面积（平局取先出现者）',
      pickMainView([winA, { ...winB, hasFocus: false }]) === 'a',
    );
    check(
      '隐藏的大 view 让位给可见的小 view',
      pickMainView([
        { id: 'hidden', width: 1440, height: 900, visibilityState: 'hidden' },
        strip,
      ]) === 'strip',
    );
    check('无 target 时返回 null', pickMainView([]) === null);
    check('originOfUrl 只认 http(s) 与带 host 的自定义 scheme',
      originOfUrl('https://js.design/app') === 'https://js.design'
      && originOfUrl('file:///tmp/a.html') === null
      && originOfUrl('about:blank') === null
      // vscode-file 源（Trae workbench）必须走动态白名单 —— v2.2.2 实测漏它全断
      && originOfUrl('vscode-file://vscode-app/Applications/Trae%20CN.app/out/vs/code/electron-browser/workbench/workbench.html') === 'vscode-file://vscode-app'
      && originOfUrl('chrome-extension://abcdef/page.html') === 'chrome-extension://abcdef');
    // 隐藏且 0x0 = 还没有可用 UI（窗口没建出来 / 后台辅助渲染进程）→ 不注入
    check('无 UI 的 view 不注入', isBlankView({ width: 0, height: 0, visibilityState: 'hidden' }) === true);
    check('隐藏但已布局的 view 照样注入（最小化窗口）',
      isBlankView({ width: 1280, height: 800, visibilityState: 'hidden' }) === false);
    check('可见的 view 不跳过', isBlankView({ width: 1280, height: 800, visibilityState: 'visible' }) === false);

    console.log('\n[3] 启动控制面并附着');
    const loaded = await pluginHost.load();
    check('示例插件全部通过校验', loaded.plugins.length >= 2 && loaded.errors.length === 0,
      `${loaded.plugins.length} 个 page/main 插件`);
    await pluginHost.startMain();
    check('main 侧插件已启动', pluginHost.mainInstances.size >= 1, `${pluginHost.mainInstances.size} 个`);

    const origin = await control.start(47311);
    check('控制面已监听 127.0.0.1', origin.startsWith('http://127.0.0.1:'), origin);

    const unauth = await fetch(`${origin}/api/status`).then((r) => r.status);
    check('无 token 请求被拒绝', unauth === 401, `HTTP ${unauth}`);

    console.log('\n[3.5] 页面源白名单（https 页面拿不到 CORS 头 → 面板 Failed to fetch）');
    const pageOrigin = 'https://js.design';
    const before = await rawRequest(`${origin}/api/health`, { headers: { origin: pageOrigin } });
    check('未登记的页面源被拒', before.status === 403, `HTTP ${before.status}`);
    const evil = await rawRequest(`${origin}/api/health`, { headers: { origin: 'https://evil.example' } });
    check('伪造源同样被拒', evil.status === 403, `HTTP ${evil.status}`);
    control.allowOrigin(pageOrigin);
    const after = await rawRequest(`${origin}/api/health`, { headers: { origin: pageOrigin } });
    check('注入期登记后放行', after.status === 200, `HTTP ${after.status}`);
    check('且回显 Access-Control-Allow-Origin', after.headers['access-control-allow-origin'] === pageOrigin,
      String(after.headers['access-control-allow-origin']));
    const loopback = await rawRequest(`${origin}/api/health`, { headers: { origin: 'null' } });
    check('file:// 页面（Origin: null）始终免登记', loopback.status === 200, `HTTP ${loopback.status}`);
    control.revokeOrigin(pageOrigin);
    const revoked = await rawRequest(`${origin}/api/health`, { headers: { origin: pageOrigin } });
    check('摘掉 target 后撤销白名单', revoked.status === 403, `HTTP ${revoked.status}`);

    const attached = await sessions.attach(APP, port, { reused: true });
    check('已建立会话', attached.ok, `${attached.targets?.length ?? 0} 个 target`);

    // B 类目标（复用已有调试端口）不该被登记进增强态 —— 不是我们拉起来的
    const stAfterReuse = readState();
    check('复用型会话不写增强态登记', !stAfterReuse.enhanced?.[APP.id], JSON.stringify(stAfterReuse.enhanced ?? {}));

    const session = sessions.sessions.get(APP.id);
    const gotTarget = await waitFor(
      () => [...session.targets.values()].some((t) => (t.target.url ?? '').includes('a.html')),
      { timeout: 10000 },
    );
    check('已附着到 a.html', gotTarget);

    const rec = [...session.targets.values()].find((t) => (t.target.url ?? '').includes('a.html'));
    if (!rec) throw new Error('没抓到 a.html 的 target');
    const tid = rec.target.id;

    console.log('\n[4] 注入结果回读双确认');
    const v = await sessions.evaluate(APP.id, tid, verifyExpression());
    check('DOM 根节点存在', v.value?.root === true);
    check('全局守卫已建立', v.value?.widget === true);
    check('注入版本已写入', !!v.value?.version, `v${v.value?.version}`);
    check('注入尝试次数合理', rec.injector.stats.attempts >= 1, `attempts=${rec.injector.stats.attempts}`);

    console.log('\n[5] 隔离与渲染');
    const shadowClosed = await sessions.evaluate(
      APP.id,
      tid,
      "document.querySelector('.cde-root')?.shadowRoot === null",
    );
    check('Shadow DOM 为封闭模式', shadowClosed.value === true);

    // 封闭 Shadow DOM 连 CDP DOM 域的 pierce 都穿透不进去 —— 断言 nodeId 为 0
    // 正是在验证隔离是真实生效的，而不是在验证渲染失败。
    // 拿常驻的徽标来查：它一定在，所以 nodeId=0 只可能是隔离造成的。
    await rec.conn.send('DOM.enable');
    const { root } = await rec.conn.send('DOM.getDocument', { depth: -1, pierce: true });
    const panel = await rec.conn.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.badge' });
    check('封闭 Shadow DOM 对 CDP DOM 域不可见', panel.nodeId === 0, `nodeId=${panel.nodeId}`);

    // 通过隔离世界里的 shadow 引用验证徽标与面板确实渲染出来了
    const badgeShown = await sessions.evaluate(
      APP.id,
      tid,
      "!!window.__CDE_WIDGET__.shadow.querySelector('.badge')",
    );
    check('徽标已渲染（功能面板入口）', badgeShown.value === true);
    // v2.2.2：徽标默认钉在窗口右下角（right/bottom 定位），面板向上生长，
    // 跟宿主应用自己的右下角常驻控件（VSCode 类、即时设计、Apifox 等）错开。
    const badgeRect = await sessions.evaluate(
      APP.id,
      tid,
      `(()=>{const r=window.__CDE_WIDGET__.shadow.querySelector('.dock').getBoundingClientRect();
        return {b: window.innerHeight-r.bottom, l: r.left, w: window.innerWidth-r.right};})()`,
    );
    check(
      '徽标钉在窗口右下角',
      badgeRect.value.b > 0 && badgeRect.value.b < 100 && badgeRect.value.w > 0 && badgeRect.value.w < 100,
      `bottom=${badgeRect.value.b}, right=${badgeRect.value.w}`,
    );
    const panelByDefault = await sessions.evaluate(
      APP.id,
      tid,
      "!!window.__CDE_WIDGET__.shadow.querySelector('.panel')",
    );
    check('面板默认收起，只留徽标', panelByDefault.value === false);

    // 开面板（等价于点一下徽标）
    await sessions.evaluate(APP.id, tid, 'window.__CDE_WIDGET__.togglePanel(true)');
    await sleep(200);
    const hasPanel = await sessions.evaluate(
      APP.id,
      tid,
      "!!window.__CDE_WIDGET__.shadow.querySelector('.panel')",
    );
    check('展开后面板已渲染', hasPanel.value === true);
    const titleText = await sessions.evaluate(
      APP.id,
      tid,
      "window.__CDE_WIDGET__.shadow.querySelector('.title')?.textContent?.trim() ?? ''",
    );
    // v4：头部标题优先显示宿主应用名（取 status.sessions[].name），不再是写死的框架名
    check('面板标题正确', titleText.value === 'Google Chrome', String(titleText.value));
    // v2.2.2：面板展开时徽标必须让位（右下角只有面板自己，不再互相遮挡）
    const badgeWhileOpen = await sessions.evaluate(
      APP.id,
      tid,
      "!!window.__CDE_WIDGET__.shadow.querySelector('.badge')",
    );
    check('展开后徽标自动隐藏', badgeWhileOpen.value === false, `badge=${badgeWhileOpen.value}`);
    await sessions.evaluate(APP.id, tid, 'window.__CDE_WIDGET__.togglePanel(false)');
    await sleep(150);
    const badgeBack = await sessions.evaluate(
      APP.id,
      tid,
      "!!window.__CDE_WIDGET__.shadow.querySelector('.badge')",
    );
    check('面板收起后徽标回归', badgeBack.value === true, `badge=${badgeBack.value}`);
    // v4.1（2026-12-25 起）：徽标永久可见，「隐藏徽标」入口已移除。
    // 反复应收起面板不应让徽标消失，也不应再暴露 toggleCollapsed 诊断接口。
    await sessions.evaluate(APP.id, tid, 'window.__CDE_WIDGET__.togglePanel(false)');
    await sleep(100);
    const badgeAlways = await sessions.evaluate(
      APP.id,
      tid,
      "JSON.stringify({badge: !!window.__CDE_WIDGET__.shadow.querySelector('.badge'), hideApi: 'toggleCollapsed' in window.__CDE_WIDGET__})",
    );
    const alwaysState = JSON.parse(badgeAlways.value ?? '{}');
    check('徽标常驻（已移除隐藏入口）', alwaysState.badge === true && alwaysState.hideApi === false,
      `badge=${alwaysState.badge} hideApi=${alwaysState.hideApi}`);

    console.log('\n[6] 隔离世界：页面自身看不到注入产物');
    const leak = await rec.conn.send('Runtime.evaluate', {
      expression: 'typeof window.__CDE_WIDGET__',
      returnByValue: true,
    });
    check('主世界未被污染', leak.result?.value === 'undefined', `typeof=${leak.result?.value}`);

    console.log('\n[7] 上行通道：页面 → 宿主 HTTP（带 token）');
    const echoed = await sessions.evaluate(
      APP.id,
      tid,
      `(async()=>{const c=window.__CDE_CONFIG__;
        const r=await fetch(c.apiBase+'/api/ping',{method:'POST',headers:{'content-type':'application/json','x-cde-token':c.token},body:JSON.stringify({from:'e2e'})});
        return await r.text();})()`,
      { awaitPromise: true },
    );
    check('页面 fetch 回传成功', /"pong":true/.test(String(echoed.value ?? '')), String(echoed.value).slice(0, 90));

    console.log('\n[8] 异常可见性：页面内抛错必须冒泡');
    let surfaced = false;
    let errText = '';
    try {
      await sessions.evaluate(APP.id, tid, 'throw new Error("boom-e2e")');
    } catch (e) {
      surfaced = true;
      errText = e.message;
    }
    check('页面异常被显式抛出', surfaced && /boom-e2e/.test(errText), errText.slice(0, 80));

    console.log('\n[9] 刷新后自动重挂（Page.loadEventFired 驱动，不用持久注册）');
    await rec.conn.send('Page.reload', { ignoreCache: false });
    const reAfterReload = await waitFor(async () => {
      const r = await sessions.evaluate(APP.id, tid, verifyExpression()).catch(() => null);
      return r?.value?.root === true && r?.value?.widget === true;
    }, { timeout: 8000, interval: 200 });
    check('刷新后浮层自动重现', reAfterReload);

    console.log('\n[10] 跳转后自动重挂');
    await rec.conn.send('Page.navigate', { url: `file://${path.join(TMP, 'b.html')}` });
    const reAfterNav = await waitFor(async () => {
      const r = await sessions.evaluate(APP.id, tid, verifyExpression()).catch(() => null);
      return r?.value?.root === true;
    }, { timeout: 8000, interval: 200 });
    check('跳转后浮层自动重现', reAfterNav);
    const docTitle = await sessions.evaluate(APP.id, tid, 'document.title');
    check('页面确实已跳转', docTitle.value === '测试页 B', String(docTitle.value));

    console.log('\n[11] 幂等性：重复注入不叠加节点');
    await sessions.reinject(APP.id, tid);
    await sleep(600);
    const count = await sessions.evaluate(APP.id, tid, "document.querySelectorAll('.cde-root').length");
    check('宿主节点只有 1 个', count.value === 1, `count=${count.value}`);

    console.log('\n[11.5] 插件链路（能力授权 + 执行 + 存储）');
    const plugMeta = await sessions.evaluate(APP.id, tid, 'JSON.stringify(window.__CDE_PLUGINS__ ?? [])');
    const plugs = JSON.parse(plugMeta.value ?? '[]');
    check('page 插件随载荷注入', plugs.length >= 1, plugs.map((p) => p.id).join(', ') || '(无)');
    // 靶子是 Chrome：凡是声明了 match 且不含 chrome 信号的插件都不该出现在载荷里。
    // 从磁盘上的 manifest 动态推导，不写死插件 id（部分内置插件不随仓库分发）。
    const matchRestricted = [];
    for (const entry of fs.readdirSync(path.join(ROOT, 'apps/desktop/plugins'))) {
      try {
        const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/desktop/plugins', entry, 'manifest.json'), 'utf8'));
        const toks = [mf.match?.bundleId, mf.match?.name, mf.match?.host].filter(Boolean).map(String);
        if (toks.length && !toks.some((t) => /chrome/i.test(t))) matchRestricted.push(mf.id);
      } catch { /* 目录没有合法 manifest，跳过 */ }
    }
    check('声明了 match 的插件不会注入到别的应用',
      matchRestricted.every((id) => !plugs.some((p) => p.id === id)),
      `限定[${matchRestricted.join(', ')}] 实际注入[${plugs.map((p) => p.id).join(', ')}]`);
    const capsRespect = await sessions.evaluate(APP.id, tid,
      "JSON.stringify({ui: typeof window.__CDE_PLUGINS__ !== 'undefined'})");
    check('插件元数据可读', !!capsRespect.value);

    console.log('\n[11.6] 功能面板：插件功能页注册 + 按需挂载');
    // [9]-[11] 的刷新/跳转/重注入会把面板收回去，这里重新展开
    await sessions.evaluate(APP.id, tid, 'window.__CDE_WIDGET__.togglePanel(true)');
    await sleep(200);
    const featuresMeta = await sessions.evaluate(APP.id, tid,
      'JSON.stringify((window.__CDE_UI__?.features ?? []).map((f) => ({ id: f.id, title: f.title })))');
    const feats = JSON.parse(featuresMeta.value ?? '[]');
    check('插件功能已注册进功能面板', feats.length >= 1, feats.map((f) => f.title).join(', ') || '(无)');
    check('功能 id 带插件前缀（跨插件不撞车）',
      feats.every((f) => f.id.includes('.')), feats.map((f) => f.id).join(', ') || '(无)');

    // v4：面板是左侧导航轨（.railbtn，图标 + title），内置页为「首页」「诊断」
    const tabLabels = await sessions.evaluate(APP.id, tid,
      "JSON.stringify([...window.__CDE_WIDGET__.shadow.querySelectorAll('.railbtn')].map((b) => b.getAttribute('title') ?? ''))");
    const tabsSeen = JSON.parse(tabLabels.value ?? '[]');
    check('面板含内置「首页」与「诊断」', tabsSeen.some((t) => t === '首页') && tabsSeen.some((t) => t === '诊断'), tabsSeen.join(' | ') || '(无)');
    check('面板含插件注册的功能页', tabsSeen.some((t) => t.includes('元素检查')), tabsSeen.join(' | ') || '(无)');

    const clickTab = (name) => sessions.evaluate(APP.id, tid, `(() => {
      const btns = [...window.__CDE_WIDGET__.shadow.querySelectorAll('.railbtn')];
      btns.find((b) => (b.getAttribute('title') ?? '').includes(${JSON.stringify(name)}))?.click();
      return true;
    })()`);

    // v4 新增：框架自己的开合快捷键走注册表；面板根节点带主题属性
    const shortcutList = await sessions.evaluate(APP.id, tid,
      "JSON.stringify((window.__CDE_UI__?.shortcuts ?? []).map((s) => s.combo + '<' + s.pluginId))");
    const shortcutsSeen = JSON.parse(shortcutList.value ?? '[]');
    check('框架开合快捷键经注册表注册', shortcutsSeen.some((s) => s.startsWith('Mod+Shift+E<__framework__')), shortcutsSeen.join(' | ') || '(无)');
    const themeAttr = await sessions.evaluate(APP.id, tid,
      "window.__CDE_WIDGET__.shadow.querySelector('.dock')?.getAttribute('data-cde-theme') ?? ''");
    check('面板根节点带 data-cde-theme', themeAttr.value === 'dark' || themeAttr.value === 'light', String(themeAttr.value));

    // 切到插件功能页 → 插件在浮层的封闭 Shadow DOM 里把界面渲染出来
    await clickTab('元素检查');
    await sleep(250);
    const paneText = await sessions.evaluate(APP.id, tid,
      "window.__CDE_WIDGET__.shadow.querySelector('.pane-feature')?.textContent ?? ''");
    check('插件功能页已挂载内容', String(paneText.value).trim().length > 8, String(paneText.value).trim().slice(0, 36));

    // 切回内置页 → 插件拿到 unmount，容器被移除
    await clickTab('诊断');
    await sleep(250);
    const paneGone = await sessions.evaluate(APP.id, tid,
      "!!window.__CDE_WIDGET__.shadow.querySelector('.pane-feature')");
    check('切走后功能页被卸载', paneGone.value === false, `pane=${paneGone.value}`);

    // 首页：插件注册的快捷操作（ui.quickAction）会渲染成网格
    await clickTab('首页');
    await sleep(250);
    const qaCount = await sessions.evaluate(APP.id, tid,
      "window.__CDE_WIDGET__.shadow.querySelectorAll('.qa').length");
    check('首页渲染了插件的快捷操作', Number(qaCount.value) >= 1, `qa=${qaCount.value}`);

    // module 插件经控制面静态服务动态 import（prod 链路）：window.__CDE_PLUGINS__ 里有它
    const modPlug = JSON.parse(plugMeta.value ?? '[]').find((p) => p.id === 'com.cdp-enhancer.element-picker');
    check('module 插件进入插件清单', !!modPlug, JSON.stringify(modPlug ?? null));

    const stored = await sessions.evaluate(APP.id, tid, `(async()=>{
      const c=window.__CDE_CONFIG__;
      const r=await fetch(c.apiBase+'/api/plugin/storage',{method:'POST',
        headers:{'content-type':'application/json','x-cde-token':c.token},
        body:JSON.stringify({pluginId:'com.cdp-enhancer.element-picker',op:'set',key:'e2e',value:'ok'})});
      return (await r.json()).ok===true;
    })()`, { awaitPromise: true });
    check('插件私有存储可写', stored.value === true, String(stored.value));

    console.log('\n[11.8] 视图角色：只有主视图渲染浮层（多 view 应用防重）');
    const roleNow = await sessions.evaluate(APP.id, tid, 'window.__CDE_CONFIG__.role');
    check('宿主下发的角色是 main', roleNow.value === 'main', String(roleNow.value));
    const roleSession = sessions.sessions.get(APP.id);
    check('会话记住了主视图', !!roleSession.mainTargetId, String(roleSession.mainTargetId ?? '').slice(-8));

    // 把 aux 角色的载荷打进同一个页面：面板与插件都应当缺席（宿主侧已按 forAux 过滤插件）
    const auxPlugins = buildPageRuntime(pluginHost.pagePlugins({ forAux: true }));
    const auxPayload = buildPayload({
      ...sessions.getConfig(roleSession, tid),
      role: 'aux',
      pluginsCode: auxPlugins,
      targetId: tid,
      appId: APP.id,
    });
    await rec.conn.send('Runtime.evaluate', { expression: cleanupExpression(), returnByValue: true });
    const auxRun = await rec.conn.send('Runtime.evaluate', { expression: auxPayload, returnByValue: true });
    check('aux 载荷执行无异常', !auxRun.exceptionDetails,
      auxRun.exceptionDetails?.exception?.description?.slice(0, 70) ?? 'ok');
    const auxState = await rec.conn.send('Runtime.evaluate', {
      expression:
        "JSON.stringify({root: document.querySelectorAll('.cde-root').length," +
        "badge: !!window.__CDE_WIDGET__.shadow.querySelector('.badge')," +
        "panel: !!window.__CDE_WIDGET__.shadow.querySelector('.panel')," +
        "features: (window.__CDE_UI__?.features || []).length," +
        "plugins: (window.__CDE_PLUGINS__||[]).length})",
      returnByValue: true,
    });
    const aux = JSON.parse(auxState.result?.value ?? '{}');
    check('aux：宿主节点仍挂载', aux.root === 1, `root=${aux.root}`);
    check('aux：连徽标都不渲染', aux.badge === false, `badge=${aux.badge}`);
    check('aux：不渲染面板', aux.panel === false, `panel=${aux.panel}`);
    check('aux：不注册插件功能', aux.features === 0, `features=${aux.features}`);
    check('aux：不跑插件', aux.plugins === 0, `plugins=${aux.plugins}`);

    await rec.conn.send('Runtime.evaluate', { expression: cleanupExpression(), returnByValue: true });
    await sessions.reinject(APP.id, tid);
    await sleep(500);
    const roleRestored = await sessions.evaluate(APP.id, tid, verifyExpression());
    check('切回 main 后浮层恢复', roleRestored.value?.root === true && roleRestored.value?.widget === true);

    console.log('\n[12] 截图留证');
    // 把功能面板打开并停在插件功能页上，让截图能作为新 UI 的证据
    await sessions.evaluate(APP.id, tid, 'window.__CDE_WIDGET__.togglePanel(true)');
    await sleep(200);
    await sessions.evaluate(APP.id, tid, `(() => {
      const btns = [...window.__CDE_WIDGET__.shadow.querySelectorAll('.railbtn')];
      btns.find((b) => (b.getAttribute('title') ?? '').includes('元素检查'))?.click();
      return true;
    })()`);
    await sleep(250);
    const shot = await rec.conn.send('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(ROOT, 'test/e2e-screenshot.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    check('截图已保存', fs.existsSync(shotPath), path.relative(ROOT, shotPath));

    console.log('\n[13] 增强态登记：崩溃后才能知道该还原谁');
    const regSession = sessions.sessions.get(APP.id);
    regSession.reused = false; // 模拟「由我们拉起」的 A 类目标
    regSession.pid = chrome.pid;
    sessions.persistRegistry();
    const persisted = readState().enhanced?.[APP.id];
    check('增强态已落盘', !!persisted, JSON.stringify(persisted ?? {}).slice(0, 120));
    check('落盘含端口与 pid', persisted?.port === port && persisted?.pid === chrome.pid,
      `port=${persisted?.port} pid=${persisted?.pid}`);

    console.log('\n[14] 对账：进程还活着 → 摘掉注入并登记为孤儿');
    const orphanList = await sessions.reconcile();
    const orphan = orphanList.find((o) => o.appId === APP.id);
    check('孤儿被识别', !!orphan, orphan?.note ?? '未识别');
    const afterReconcile = await sessions.evaluate(APP.id, tid, "document.querySelectorAll('.cde-root').length")
      .then((r) => r.value).catch(() => -1);
    check('对账后页面内注入已清除', afterReconcile === 0, `count=${afterReconcile}`);

    console.log('\n[15] 卸载');
    await pluginHost.stopMain();
    await sessions.restoreAll({ relaunch: false });
    const gone = await rec.conn.send('Runtime.evaluate', {
      expression: "document.querySelectorAll('.cde-root').length",
      returnByValue: true,
    }).catch(() => ({ result: { value: -1 } }));
    check('清理后无残留节点', gone.result?.value === 0 || gone.result?.value === -1, `count=${gone.result?.value}`);
  } finally {
    await control.stop().catch(() => {});
    restoreStateFile();
    try {
      process.kill(-chrome.pid, 'SIGKILL');
    } catch {
      try {
        chrome.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
    }
    killLeftoverTargets();
  }

  console.log('');
  if (fail === 0) {
    console.log(`  🎉 全部通过：${pass} 项`);
  } else {
    console.log(`  ⚠️  通过 ${pass} 项，失败 ${fail} 项：${failures.join('、')}`);
    process.exitCode = 1;
  }
}

// 只有直接执行本文件（pnpm e2e / node test/e2e.js）才真正开跑；
// 纯 import（语法检查、路径解析验证）不得产生副作用 —— 不拉起 Chrome
function isDirectRun() {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] ?? '')).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((e) => {
    console.error('\n运行失败:', e.stack ?? e.message);
    process.exitCode = 1;
  });
}
