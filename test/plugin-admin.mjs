/**
 * 插件管理（启用/停用/删除）的 Node 侧测试。
 *
 * 不起 Electron：直接驱动 PluginHost，用临时目录当插件根 + 临时状态文件，
 * 避免污染 ~/Library/Application Support 下的真实用户状态。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginHost, makeApiSource } from '../apps/desktop/src/main/plugin-host.js';
import { buildPayload, cleanupExpression } from '../apps/desktop/src/main/payload.js';
import { UI_REGISTRY_SOURCE } from '../apps/desktop/src/shared/ui-registry.js';

// dev server 探活指向死端口：本机碰巧跑着 pnpm plugin:dev 时，「缺 dist 记入 errors」
// 这类断言会被环境翻转（module 插件切 dev 源就不再记 error）。
process.env.CDE_DEV_ORIGIN = 'http://127.0.0.1:1';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cde-plugin-admin-'));
const pluginsRoot = path.join(tmp, 'plugins');
fs.mkdirSync(pluginsRoot, { recursive: true });
// 让临时插件目录里的 main.js 按 ESM 解析（真实插件的最近 package.json 有 type:module）
fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));

function mkPlugin(id, { main = false, world = null } = {}) {
  const dir = path.join(pluginsRoot, id);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  // module 形态：宿主只认 src/page.ts，且无 dev server 时必须有 dist/page.mjs 构建产物
  const entry = { page: 'src/page.ts' };
  if (main) entry.main = 'main.js';
  const manifest = {
    id,
    name: `${id} 测试`,
    version: '1.0.0',
    description: '测试用插件',
    apiVersion: 1,
    requires: { capabilities: world?.startsWith('main') ? ['page.main', 'ui.panel'] : ['ui.panel'] },
    entry,
  };
  if (world === 'main-confirmed') {
    manifest.world = 'main';
    manifest.confirmMainWorld = true;
  } else if (world === 'main-unconfirmed') {
    manifest.world = 'main';
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'src', 'page.ts'), `export default {};\n`);
  fs.writeFileSync(path.join(dir, 'dist', 'page.mjs'), `export default {};\n`);
  if (main) {
    fs.writeFileSync(
      path.join(dir, 'main.js'),
      `export function activate(ctx){ ctx.onUnload(function(){ ctx.log('unload'); }); }`,
    );
  }
  return dir;
}

const dirOne = mkPlugin('test.one');
const dirTwo = mkPlugin('test.two');
const dirMain = mkPlugin('test.mail', { main: true });

const stateFile = path.join(tmp, 'state.json');
const trashDir = path.join(tmp, 'trash');
const host = () => new PluginHost({ dirs: [pluginsRoot], stateFile, trashDir });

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

const h = host();
let r = await h.load();
check('加载 3 个插件，无校验错误', h.plugins.size === 3 && r.errors.length === 0, r.errors.join('|'));

const view = h.list();
check(
  'list() 给出 hasPage/hasMain/enabled/source',
  view.length === 3 &&
    view.every((p) => 'hasPage' in p && 'hasMain' in p && 'enabled' in p && 'source' in p),
);
check('list() 不泄漏插件源码', view.every((p) => !('pageCode' in p) && !('mainFile' in p)));
// 打包态（路径里带 .asar）里所有文件的 mtime 都是归档时间，不可用于 stale 判定；
// 否则 asar 内的内置插件全部被误报为 STALE（v0.1.0 首次打包实测）。
{
  const asarPath = path.join(tmp, 'fake.asar', 'plugins', 'test.asar-probe');
  const asarDir = path.join(tmp, 'fake.asar', 'plugins');
  const probeDir = path.join(asarDir, 'test.asar-probe');
  fs.mkdirSync(path.join(probeDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(probeDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(probeDir, 'manifest.json'), JSON.stringify({
    id: 'test.asar-probe', name: 'asar probe', version: '1.0.0', apiVersion: 1,
    entry: { page: 'src/page.ts' },
  }));
  fs.writeFileSync(path.join(probeDir, 'src', 'page.ts'), 'export default {};\n');
  fs.writeFileSync(path.join(probeDir, 'dist', 'page.mjs'), 'export default {};\n');
  // builtAt 让它成为「过去」，src mtime = 现在 → 未打包时会被判 stale
  fs.writeFileSync(path.join(probeDir, 'dist', '.build-info.json'), JSON.stringify({ builtAt: new Date(0).toISOString() }));
  const asarHost = new PluginHost({ dirs: [asarDir], stateFile: path.join(tmp, 'asar-state.json'), trashDir: path.join(tmp, 'asar-trash') });
  process.env.CDE_DEV_ORIGIN = 'http://127.0.0.1:1';
  await asarHost.load();
  const pp = asarHost.list().find((p) => p.id === 'test.asar-probe');
  check('asar 内的插件不因归档 mtime 误报 stale', pp?.module === 'built', `module=${pp?.module}`);
  await asarHost.stopMain?.();
  void asarPath;
}
check(
  'list() 的 module 字段存在且取值合法（dev/built/stale/null）',
  view.every((p) => 'module' in p && ['dev', 'built', 'stale', null].includes(p.module)),
);
check(
  'hasMain 只对带 main 入口的插件为真',
  view.filter((p) => p.hasMain).map((p) => p.id).join(',') === 'test.mail',
);
check('默认全部启用', view.every((p) => p.enabled === true));

check('pagePlugins 默认带全部插件', h.pagePlugins().length === 3);

// —— 停用 ——
await h.setEnabled('test.one', false);
const afterDisable = h.pagePlugins().map((p) => p.id);
check('停用后不再进注入载荷', !afterDisable.includes('test.one') && afterDisable.length === 2);
check('停用后仍列在管理界面里（要能再启用回来）', h.plugins.size === 3);
check(
  'list() 里该插件 enabled=false',
  h.list().find((p) => p.id === 'test.one')?.enabled === false,
);

// —— 状态持久化（模拟重启：同一状态文件新建宿主） ——
const h2 = host();
await h2.load();
check('停用状态跨重启保留', h2.list().find((p) => p.id === 'test.one')?.enabled === false);

// —— 重新启用 ——
await h.setEnabled('test.one', true);
check('重新启用后回到注入载荷', h.pagePlugins().length === 3);
check(
  '重新启用后状态已落盘',
  JSON.parse(fs.readFileSync(stateFile, 'utf8')).disabled.length === 0,
);

// —— main 侧按启用状态启停 ——
await h.startMain();
check('main 插件已启动', h.mainInstances.has('test.mail'));
check('无 main 入口的插件不产生实例', !h.mainInstances.has('test.one'));

await h.setEnabled('test.mail', false);
check('停用后 main 实例被回收', !h.mainInstances.has('test.mail'));
await h.setEnabled('test.mail', true);
check('再启用后 main 实例恢复', h.mainInstances.has('test.mail'));

// —— 删除（移入回收站） ——
let removed;
try {
  removed = await h.remove('test.two');
} catch (e) {
  check('删除插件', false, e.message);
}
check('删除后插件目录已移走', !fs.existsSync(dirTwo));
check('删除后不再出现在列表里', !h.list().some((p) => p.id === 'test.two') && h.plugins.size === 2);
check('删除后不再进注入载荷', !h.pagePlugins().some((p) => p.id === 'test.two'));
check(
  '删除是移入回收站而非物理抹掉（可恢复）',
  !!removed && fs.existsSync(removed.trashed) && fs.existsSync(path.join(removed.trashed, 'manifest.json')),
);
check('回收站路径可控', path.resolve(removed.trashed).startsWith(path.resolve(trashDir) + path.sep));

// 其余插件不受影响
check('删除其他插件后本插件目录仍在', fs.existsSync(dirOne) && fs.existsSync(dirMain));

// —— 防御 ——
let threw = false;
try {
  await h.remove('不存在的插件');
} catch {
  threw = true;
}
check('删除不存在的插件会报错', threw);

let threw2 = false;
try {
  await h.setEnabled('不存在的插件', false);
} catch {
  threw2 = true;
}
check('启用/停用不存在的插件会报错', threw2);

// —— 坏插件不拖垮好插件 ——
const badDir = path.join(pluginsRoot, 'test.broken');
fs.mkdirSync(badDir, { recursive: true });
fs.writeFileSync(path.join(badDir, 'manifest.json'), '{ "id": "test.broken", "name": "坏" }');
const h3 = host();
const r3 = await h3.load();
check('坏插件被记入 errors 且不影响其它插件', r3.errors.length === 1 && h3.plugins.size === 2, r3.errors.join('|'));

// —— 缺构建产物的 module 插件被跳过并进 errors（spec §9 降级路径；测试环境无 dev server） ——
const noDistDir = path.join(pluginsRoot, 'test.nodist');
fs.mkdirSync(path.join(noDistDir, 'src'), { recursive: true });
fs.writeFileSync(
  path.join(noDistDir, 'manifest.json'),
  JSON.stringify({
    id: 'test.nodist',
    name: '无产物',
    version: '1.0.0',
    apiVersion: 1,
    requires: { capabilities: ['ui.panel'] },
    entry: { page: 'src/page.ts' },
  }),
);
fs.writeFileSync(path.join(noDistDir, 'src', 'page.ts'), 'export default {};\n');
// 注意：故意不写 dist/page.mjs → load() 应 fail fast 而不是静默跳过注入
const h4 = host();
const r4 = await h4.load();
check(
  '缺 dist 产物（且无 dev server）→ 记入 errors 不影响好插件',
  r4.errors.length === 2 &&
    r4.errors.some((e) => e.includes('test.nodist') && e.includes('plugin:build')) &&
    h4.plugins.size === 2 &&
    !h4.plugins.has('test.nodist'),
  r4.errors.join('|'),
);

// —— main-world 运行时授权（R1.1）——
const grantsFile = path.join(tmp, 'grants.json');
const hostG = (hook = null) =>
  new PluginHost({ dirs: [pluginsRoot], stateFile, trashDir, grantsFile, confirmHook: hook });
const settle = () => new Promise((r) => setTimeout(r, 80));

// world:main 缺 confirmMainWorld → manifest 校验直接失败（fail fast）
mkPlugin('test.mainbad', { world: 'main-unconfirmed' });
const hb = hostG();
const rb = await hb.load();
check(
  'world:main 缺 confirmMainWorld → 记入 errors 不加载',
  rb.errors.some((e) => e.includes('test.mainbad') && e.includes('confirmMainWorld')),
  rb.errors.join('|'),
);

// world:main + confirmMainWorld + 无授权决定 → pending，不进载荷
mkPlugin('test.mainworld', { world: 'main-confirmed' });
const h5 = hostG();
await h5.load();
const mw = h5.plugins.get('test.mainworld');
check('main-world 插件默认 pending（未授权不放行）', mw?.mainWorldPending === true && mw?.mainWorldGranted === false);
check('pending 的 main-world 插件不进注入载荷', !h5.pagePlugins().some((p) => p.id === 'test.mainworld'));
check('list() 标记 mainWorld=pending', h5.list().find((p) => p.id === 'test.mainworld')?.mainWorld === 'pending');
check('isolated 插件的 mainWorld 字段为 null', h5.list().find((p) => p.id === 'test.one')?.mainWorld === null);

// confirmHook 允许 → 决定落盘 + 自动重载进载荷
let asked = null;
const h6 = new PluginHost({
  dirs: [pluginsRoot],
  stateFile,
  trashDir,
  grantsFile,
  confirmHook: async (p) => {
    asked = p.id;
    return 'granted';
  },
});
await h6.load();
await settle();
check('未决插件触发了授权询问', asked === 'test.mainworld');
check(
  '允许后授权决定已落盘（含时间与版本）',
  JSON.parse(fs.readFileSync(grantsFile, 'utf8')).mainWorld?.['test.mainworld']?.decision === 'granted',
);
check('允许后进入注入载荷', h6.pagePlugins().some((p) => p.id === 'test.mainworld'));
check('允许后 list() 标记 granted', h6.list().find((p) => p.id === 'test.mainworld')?.mainWorld === 'granted');

// 跨重启：已有决定不再询问
let asked2 = false;
const h7 = new PluginHost({
  dirs: [pluginsRoot],
  stateFile,
  trashDir,
  grantsFile,
  confirmHook: async () => {
    asked2 = true;
    return 'denied';
  },
});
await h7.load();
await settle();
check('已有授权决定的插件重启后不再询问', asked2 === false);
check('已授权状态跨重启保留（仍进载荷）', h7.pagePlugins().some((p) => p.id === 'test.mainworld'));

// 拒绝 → 不进载荷，denied
await h6.setMainWorldGrant('test.mainworld', 'denied');
check('拒绝后不进注入载荷', !h6.pagePlugins().some((p) => p.id === 'test.mainworld'));
check('拒绝后 list() 标记 denied', h6.list().find((p) => p.id === 'test.mainworld')?.mainWorld === 'denied');

// 撤销决定 → 回到 pending（无 hook 环境下不再询问也不进载荷）
const h8 = hostG();
await h8.load();
await h8.setMainWorldGrant('test.mainworld', null);
check('撤销后回到 pending 且不进载荷', h8.list().find((p) => p.id === 'test.mainworld')?.mainWorld === 'pending');
check(
  '撤销后授权记录已删除',
  !JSON.parse(fs.readFileSync(grantsFile, 'utf8')).mainWorld?.['test.mainworld'],
);

// 防御：对 isolated 插件设置授权 / 非法 decision 都要报错
let threw3 = false;
try {
  await h8.setMainWorldGrant('test.one', 'granted');
} catch {
  threw3 = true;
}
check('对 isolated 插件设置主世界授权会报错', threw3);
let threw4 = false;
try {
  await h8.setMainWorldGrant('test.mainworld', 'maybe');
} catch {
  threw4 = true;
}
check('非法 decision 会报错', threw4);
let threw5 = false;
try {
  await h8.setMainWorldGrant('不存在的插件', 'granted');
} catch {
  threw5 = true;
}
check('对不存在的插件设置授权会报错', threw5);

// grants() 公开视图
const gv = h8.grants();
check('grants() 返回决定视图（撤销后为空）', typeof gv === 'object' && !gv['test.mainworld']);

// ============================================================
// v4 页面侧能力（契约 docs/archive/SPEC-v4-api.md §2–§3：F1 shortcut / F2 page.css / F3 quickAction / D3 theme）
// 全部不起浏览器：注册表与 makeApi 都用 new Function 实例化，DOM 用最小桩。
// ============================================================
const makeUI = new Function(UI_REGISTRY_SOURCE + '; return makeUI;')();
const UI = makeUI();

/** 最小 document 桩：只支持 api.css 用到的 createElement / appendChild / querySelectorAll('[data-cde-plugin-css]') */
function makeDocumentStub() {
  const nodes = [];
  const mkNode = (tag) => ({
    tagName: tag,
    style: { cssText: '' },
    textContent: '',
    attrs: {},
    parentNode: null,
    children: [],
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    appendChild(c) { c.parentNode = this; this.children.push(c); nodes.push(c); return c; },
    removeChild(c) { return c.remove(); },
    remove() {
      const i = nodes.indexOf(this);
      if (i >= 0) nodes.splice(i, 1);
      if (this.parentNode) {
        const j = this.parentNode.children.indexOf(this);
        if (j >= 0) this.parentNode.children.splice(j, 1);
        this.parentNode = null;
      }
    },
  });
  const head = mkNode('head');
  const doc = {
    head,
    documentElement: mkNode('html'),
    body: mkNode('body'),
    createElement: (tag) => mkNode(tag),
    querySelectorAll: (sel) =>
      sel === '[data-cde-plugin-css]' ? nodes.filter((n) => n.attrs['data-cde-plugin-css']) : [],
  };
  return { doc, nodes };
}

/** 用 makeApiSource() + new Function 实例化某插件的 api（契约 §3：不依赖闭包变量） */
function instantiateApi(caps, winExtra) {
  const { doc } = makeDocumentStub();
  const unloadFns = [];
  const win = Object.assign({ __CDE_UI__: UI, __CDE_CONFIG__: {} }, winExtra || {});
  const makeApi = new Function('window', 'document', 'UNLOAD', makeApiSource() + '; return makeApi;')(
    win,
    doc,
    unloadFns,
  );
  const api = makeApi({ id: 'test.plugin', name: '测试插件', caps });
  return { api, unloadFns, doc };
}

// —— ① cap 有无决定 api.shortcut / api.css 是否存在；api.theme 无需 capability ——
{
  const { api: apiNone } = instantiateApi([]);
  check(
    '无 cap → 无 api.shortcut / api.css / api.ui',
    !apiNone.shortcut && !apiNone.css && !apiNone.ui,
  );
  check(
    'api.theme 对所有插件可读（无需 capability）',
    apiNone.theme && apiNone.theme.mode === 'auto' && apiNone.theme.resolved === 'dark' && apiNone.theme.accent === 'violet',
  );
  const { api: apiSc } = instantiateApi(['shortcut']);
  check("cap 'shortcut' → 有 api.shortcut 无 api.css", !!apiSc.shortcut && !apiSc.css);
  const { api: apiCss } = instantiateApi(['page.css']);
  check("cap 'page.css' → 有 api.css 无 api.shortcut", !!apiCss.css && !apiCss.shortcut);
  UI.setTheme({ mode: 'light', resolved: 'light' });
  check('api.theme 跟随注册表 theme（getter 读 __CDE_UI__）', apiNone.theme.mode === 'light' && apiNone.theme.resolved === 'light');
  let themeSeen = null;
  const offTheme = apiNone.theme.onChange((t) => { themeSeen = t; });
  UI.setTheme({ mode: 'dark', resolved: 'dark' });
  check('api.theme.onChange 收到主题变更', !!themeSeen && themeSeen.mode === 'dark' && themeSeen.resolved === 'dark');
  offTheme();
  UI.setTheme({ mode: 'auto', resolved: 'dark', accent: 'violet' }); // 复位给后续用例
}

// —— ② normalizeCombo（契约 §2.1）——
{
  const normCases = [
    ['⌘⇧E', 'Mod+Shift+E'],
    ['ctrl+shift+p', 'Ctrl+Shift+P'],
    ['Mod+K', 'Mod+K'],
    ['/', '/'],
    ['CmdOrCtrl+Alt+T', 'Mod+Alt+T'],
    ['Option+Space', 'Alt+Space'],
    ['Shift+F2', 'Shift+F2'],
    ['esc', 'Escape'],
    ['Meta+E', 'Meta+E'],
  ];
  check(
    'normalizeCombo 9 例全对（含 ⌘⇧E / ctrl+shift+p / Mod+K / 标点 / F 键 / 命名键）',
    normCases.every(([i, o]) => {
      try { return UI.normalizeCombo(i) === o; } catch { return false; }
    }),
  );
  let normThrew = 0;
  for (const bad of ['', '   ', 'Ctrl+', '⌘⇧', null, 'Mod+F25']) {
    try { UI.normalizeCombo(bad); } catch { normThrew++; }
  }
  check('normalizeCombo 非法输入全部抛错（空 / 无键名 / F25 / 非字符串）', normThrew === 6);
}

// —— ③ registerShortcut 冲突抛错 + dispatchKey 命中 / 不命中 ——
{
  let calls = 0;
  const off1 = UI.registerShortcut({ combo: 'Mod+E', pluginId: '__framework__', pluginName: '框架', title: '开合面板', handler: () => calls++ });
  let conflictMsg = '';
  try { UI.registerShortcut({ combo: '⌘E', pluginId: 'p2', handler: () => {} }); } catch (e) { conflictMsg = e.message; }
  check('registerShortcut 同 combo（别名归一后）冲突抛错', conflictMsg === '快捷键已占用: Mod+E');
  const isMac = /mac/i.test(String((globalThis.navigator && navigator.platform) || ''));
  const fakeKey = (patch) => Object.assign(
    {
      key: 'e', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false,
      prevented: false, stopped: false,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
    },
    patch,
  );
  const modDown = isMac ? { metaKey: true } : { ctrlKey: true };
  const hit = fakeKey(modDown);
  check(
    'dispatchKey 命中：handler 执行 + preventDefault + stopPropagation + 返回 true',
    UI.dispatchKey(hit) === true && calls === 1 && hit.prevented && hit.stopped,
  );
  check('dispatchKey 声明外多按修饰键 → 不命中', UI.dispatchKey(fakeKey(Object.assign({}, modDown, { shiftKey: true }))) === false);
  check('dispatchKey 修饰键未按下 → 不命中', UI.dispatchKey(fakeKey()) === false);
  check('unregisterShortcut 命中返回 true 且注销后 dispatch 不再命中', UI.unregisterShortcut('Mod+E') === true && UI.dispatchKey(fakeKey(modDown)) === false);
  check('unregisterShortcut 不存在的 combo 返回 false', UI.unregisterShortcut('Mod+E') === false);
  off1(); // 双注销安全（已按 combo 注销过）
}

// —— ④ registerQuickAction 同 id 替换 + (order, id) 排序 ——
{
  UI.registerQuickAction({ id: 'alpha', pluginId: 't1', pluginName: 'P1', title: 'A1', run: () => {} });
  UI.registerQuickAction({ id: 'zeta', pluginId: 't1', pluginName: 'P1', title: 'Z', run: () => {} });
  const ids = () => UI.quickActions.map((r) => r.id);
  check('registerQuickAction 最终 id 带插件前缀', ids().includes('t1.alpha') && ids().includes('t1.zeta'));
  UI.registerQuickAction({ id: 'alpha', pluginId: 't1', pluginName: 'P1', title: 'A1 替换', run: () => {}, badge: '新' });
  check(
    'registerQuickAction 同 id 替换不重复',
    UI.quickActions.length === 2 && UI.quickActions.find((r) => r.id === 't1.alpha').title === 'A1 替换',
  );
  const qaOff = UI.registerQuickAction({ id: 'first', pluginId: 't1', title: 'F', run: () => {}, order: 1 });
  check('registerQuickAction 按 (order, id) 排序（order 小在前）', UI.quickActions[0].id === 't1.first');
  qaOff();
  qaOff(); // 重复注销安全
  check('注销后列表恢复且其他记录不受影响', JSON.stringify(ids()) === JSON.stringify(['t1.alpha', 't1.zeta']));
  let qaCalls = 0;
  const runOff = UI.registerQuickAction({ id: 'runner', pluginId: 't1', title: 'R', run: () => qaCalls++, order: 0 });
  UI.quickActions.find((r) => r.id === 't1.runner').run();
  check('quickAction 的 run 可被隔离世界内调用', qaCalls === 1);
  runOff();
}

// —— ⑤ api.css.inject / update / remove + 载荷清理表达式 ——
{
  const { api: apiCss, unloadFns, doc } = instantiateApi(['page.css']);
  const h1 = apiCss.css.inject('body{color:red}');
  check(
    "css.inject 默认 id 'main'，<style data-cde-plugin-css=\"<pluginId>::main\"> 挂到 head",
    h1.id === 'main' && doc.head.children.length === 1 && doc.head.children[0].attrs['data-cde-plugin-css'] === 'test.plugin::main',
  );
  const h2 = apiCss.css.inject('body{color:blue}', { id: 'main' });
  check(
    'css.inject 同 id 替换内容并返回新句柄',
    doc.head.children.length === 1 && doc.head.children[0].textContent === 'body{color:blue}' && h2 !== h1,
  );
  h2.update('body{color:green}');
  check('css.update 原地改样式文本', doc.head.children[0].textContent === 'body{color:green}');
  apiCss.css.inject('.hl{}', { id: 'hl' });
  check(
    'css.list 列出本插件全部样式',
    JSON.stringify(apiCss.css.list()) === JSON.stringify([{ id: 'main', pluginId: 'test.plugin' }, { id: 'hl', pluginId: 'test.plugin' }]),
  );
  unloadFns.forEach((f) => f());
  check('onUnload 登记的 remove 整批摘除注入样式', doc.head.children.length === 0 && apiCss.css.list().length === 0);
  check(
    'cleanupExpression / buildPayload 的 nuke 都清 [data-cde-plugin-css]',
    cleanupExpression().includes('[data-cde-plugin-css]') &&
      buildPayload({ version: '0', apiBase: 'http://127.0.0.1:1', token: 't', targetId: 'x', appId: 'a', caps: [], pluginsCode: '' }).includes('[data-cde-plugin-css]'),
  );
  const payload = buildPayload({ version: '0', apiBase: 'http://127.0.0.1:1', token: 't', targetId: 'x', appId: 'a', caps: [], pluginsCode: '' });
  check('载荷含注册表序言新能力（registerShortcut / registerQuickAction / setTheme）', payload.includes('registerShortcut') && payload.includes('registerQuickAction') && payload.includes('setTheme'));
  // ui.panel 颜色跟随 theme.resolved（挂宿主 document，拿不到 Shadow DOM 变量）
  UI.setTheme({ resolved: 'light' });
  const { api: apiPanel } = instantiateApi(['ui.panel']);
  const panel = apiPanel.ui.panel({ title: '浅色' });
  check('ui.panel 浅色主题用浅色底/字/边', panel.el.style.cssText.includes('rgba(255,255,255,.92)') && panel.el.style.cssText.includes('#141828') && panel.el.style.cssText.includes('rgba(15,20,40,.12)'));
  panel.close();
  UI.setTheme({ resolved: 'dark' });
  const panelDark = apiPanel.ui.panel({ title: '深色' });
  check('ui.panel 深色主题沿用现值', panelDark.el.style.cssText.includes('rgba(13,13,13,.94)') && panelDark.el.style.cssText.includes('#e6e6ea'));
  panelDark.close();
}

// —— ⑥ makeApiSource 可被 new Function 独立实例化（最小桩、无 __CDE_UI__ 也不炸）——
{
  const { doc } = makeDocumentStub();
  const makeApi = new Function('window', 'document', 'UNLOAD', makeApiSource() + '; return makeApi;')({}, doc, []);
  const api = makeApi({ id: 'bare', name: '裸插件', caps: [] });
  check(
    'makeApiSource 独立实例化：id 正确、theme 缺注册表时回落默认值',
    api.id === 'bare' && api.theme.mode === 'auto' && api.theme.resolved === 'dark' && api.theme.accent === 'violet',
  );
  const noop = api.theme.onChange(() => {});
  check('__CDE_UI__ 缺失时 onChange 返回空函数', typeof noop === 'function');
  check('裸实例 log / onUnload 可用且不引用闭包外变量', (() => { let n = 0; api.onUnload(() => n++); api.log('x'); return n === 0; })());
}

// —— ⑦ api.shortcut 转发（cap 'shortcut'）——
{
  const { api: apiSc, unloadFns } = instantiateApi(['shortcut']);
  let scCalls = 0;
  const off = apiSc.shortcut.register('Mod+J', () => scCalls++);
  const isMac = /mac/i.test(String((globalThis.navigator && navigator.platform) || ''));
  UI.dispatchKey({ key: 'j', metaKey: isMac, ctrlKey: !isMac });
  check('api.shortcut.register 转发注册表并带 pluginId/pluginName', scCalls === 1 && UI.shortcuts[0].pluginId === 'test.plugin' && UI.shortcuts[0].pluginName === '测试插件');
  check('api.shortcut.list 剥掉 handler', JSON.stringify(apiSc.shortcut.list()) === JSON.stringify([{ combo: 'Mod+J', pluginId: 'test.plugin', pluginName: '测试插件', title: '' }]));
  let scConflict = '';
  try { apiSc.shortcut.register('Mod+J', () => {}); } catch (e) { scConflict = e.message; }
  check('api.shortcut.register 冲突抛错透传', scConflict.includes('快捷键已占用'));
  unloadFns.forEach((f) => f());
  check('register 的注销函数已登记 onUnload（卸载后注册表为空）', UI.shortcuts.length === 0 && apiSc.shortcut.unregister('Mod+J') === false);
  off();
}

// —— ⑧ 安装插件（控制台「安装插件…」：选一个外部目录 → 复制进用户插件目录）——
console.log('\n[8] 安装插件');

const userRoot = path.join(tmp, 'user-plugins');
const trashDir2 = path.join(tmp, 'trash2');
const hi = new PluginHost({ dirs: [pluginsRoot, userRoot], stateFile, trashDir: trashDir2 });
await hi.load();
const src = hi.sources();
check(
  'sources() 给出内置 / 用户 / 回收站三处目录',
  src.builtin === pluginsRoot && src.user === userRoot && src.trash === trashDir2,
  JSON.stringify(src),
);
check('builtinDir / userDir 取 dirs 两端', hi.builtinDir === pluginsRoot && hi.userDir === userRoot);

// 外部插件目录：故意带上 node_modules / .git / .DS_Store（都不该被复制）
const ext = path.join(tmp, 'ext', 'ext.good');
const extManifest = (over = {}) => ({
  id: 'ext.good',
  name: '外部插件',
  version: '1.0.0',
  apiVersion: 1,
  requires: { capabilities: ['ui.panel'] },
  entry: { page: 'src/page.ts' },
  ...over,
});
fs.mkdirSync(path.join(ext, 'src'), { recursive: true });
fs.mkdirSync(path.join(ext, 'dist'), { recursive: true });
fs.mkdirSync(path.join(ext, 'node_modules', 'dep'), { recursive: true });
fs.mkdirSync(path.join(ext, '.git'), { recursive: true });
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(extManifest()));
fs.writeFileSync(path.join(ext, 'src', 'page.ts'), 'export default {};\n');
fs.writeFileSync(path.join(ext, 'dist', 'page.mjs'), 'export default {};\n');
fs.writeFileSync(path.join(ext, 'node_modules', 'dep', 'index.js'), '');
fs.writeFileSync(path.join(ext, '.git', 'HEAD'), '');
fs.writeFileSync(path.join(ext, '.DS_Store'), '');

const inst = await hi.install(ext);
const destDir = path.join(userRoot, 'ext.good');
check(
  '安装后出现在列表且来源为用户目录',
  hi.list().some((p) => p.id === 'ext.good' && p.source === 'user'),
  JSON.stringify(hi.list().map((p) => [p.id, p.source])),
);
check(
  '复制到 <userDir>/<id>，源目录保持原样',
  inst.dir === destDir &&
    fs.existsSync(path.join(destDir, 'manifest.json')) &&
    fs.existsSync(path.join(destDir, 'dist', 'page.mjs')) &&
    fs.existsSync(path.join(ext, 'manifest.json')),
);
check(
  '不复制 node_modules / .git / .DS_Store',
  !fs.existsSync(path.join(destDir, 'node_modules')) &&
    !fs.existsSync(path.join(destDir, '.git')) &&
    !fs.existsSync(path.join(destDir, '.DS_Store')),
);
// 临时内置目录里本来就躺着几个故意写坏的 fixture，只看新装的有没有报错
check('安装后新插件无校验错误', !inst.errors.some((e) => e.includes('ext.good')), inst.errors.join('|'));
check(
  '来源判定按 dirs 位置：内置目录的标 builtin、用户目录的标 user',
  hi.list().find((p) => p.id === 'test.one')?.source === 'builtin' && hi.list().find((p) => p.id === 'ext.good')?.source === 'user',
  JSON.stringify(hi.list().map((p) => [p.id, p.source])),
);
check('安装后进注入载荷', hi.pagePlugins().some((p) => p.id === 'ext.good'));

// 同 id 再装：用户目录里的旧版 → 移入回收站 → 新版生效
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(extManifest({ name: '外部插件 v2', version: '2.0.0' })));
const inst2 = await hi.install(ext);
check(
  '重复安装 = 旧版进回收站、新版生效',
  inst2.replaced === true && hi.plugins.get('ext.good').version === '2.0.0' && fs.readdirSync(trashDir2).length === 1,
  JSON.stringify({ replaced: inst2.replaced, v: hi.plugins.get('ext.good')?.version, trash: fs.readdirSync(trashDir2) }),
);

// 失败路径
async function installThrows(p, re) {
  try {
    await hi.install(p);
    return '未抛错';
  } catch (e) {
    return re.test(e.message) ? '' : `错误信息不符: ${e.message}`;
  }
}
check('目录不存在 → 拒绝', (await installThrows(path.join(tmp, 'nope'), /不是有效目录/)) === '');
const extNoManifest = path.join(tmp, 'ext', 'no-manifest');
fs.mkdirSync(extNoManifest, { recursive: true });
check('没有 manifest.json → 拒绝', (await installThrows(extNoManifest, /manifest\.json/)) === '');
const extBad = path.join(tmp, 'ext', 'ext.bad');
fs.mkdirSync(extBad, { recursive: true });
fs.writeFileSync(path.join(extBad, 'manifest.json'), JSON.stringify({ id: 'ext.bad', name: 'x', version: '1.0.0', apiVersion: 2 }));
check('apiVersion 不是 1 → 拒绝', (await installThrows(extBad, /apiVersion/)) === '');
const dupBuiltin = path.join(tmp, 'ext', 'test.one');
fs.mkdirSync(dupBuiltin, { recursive: true });
fs.writeFileSync(
  path.join(dupBuiltin, 'manifest.json'),
  JSON.stringify({ id: 'test.one', name: '冒充内置', version: '9.9.9', apiVersion: 1, requires: { capabilities: ['ui.panel'] } }),
);
check(
  '与内置同 id → 拒绝（内置优先，装进用户目录也只会被忽略）',
  (await installThrows(dupBuiltin, /内置/)) === '' && hi.plugins.get('test.one').version === '1.0.0',
);
check('装已经在用户目录里的目录 → 拒绝', (await installThrows(destDir, /已经在用户插件目录/)) === '');
check('装内置目录本身 → 拒绝', (await installThrows(path.join(pluginsRoot, 'test.one'), /内置插件目录/)) === '');
check(
  '失败路径都没留下半截目录',
  fs.readdirSync(userRoot).sort().join(',') === 'ext.good',
  fs.readdirSync(userRoot).join(','),
);

// 收尾（沙箱的 fs 守卫可能拦批量删除，失败了也无所谓，/tmp 由系统回收）
h.stopWatch();
hi.stopWatch();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* 忽略 */
}

console.log(`\n插件管理测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
