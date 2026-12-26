/**
 * 开发态 mock（F6）：普通浏览器打开 console 的 Vite dev server 时没有 window.cde，
 * 这里注入一套假数据，让整套 UI 可以在浏览器里预览与截图，不必起 Electron。
 *
 * 用法：pnpm --filter @cdp-enhancer/console run dev → http://127.0.0.1:5183/#home
 *   - ?theme=light|dark|auto  强制一次主题模式（截图脚本用，会持久化到 localStorage）
 *   - prefs 存 localStorage（key: cde-console-mock.prefs），刷新不丢
 *   - appIcon 恒为 null → 首字母回退；confirm/confirmDanger 用 window.confirm
 */

const LS_KEY = 'cde-console-mock.prefs';

// —— prefs（默认值与契约 §5 一致；内存 + localStorage 持久化） ——

const PREFS_DEFAULTS = {
  console: { lastTab: 'home', themeMode: 'auto', accent: 'violet', blur: 18, pinnedApps: [], recentApps: [] },
  panel: { width: 420, height: 600, activeTab: null, themeMode: 'auto', accent: 'violet' },
  badge: { pos: 'br', left: null, top: null, right: 16, bottom: 16, hidden: false },
  shortcuts: { toggle: 'Mod+Shift+E' },
  notifications: true,
  openAtLogin: false,
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(PREFS_DEFAULTS));
}

function readSaved() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) ?? 'null');
    return isPlainObject(raw) ? raw : null;
  } catch {
    return null;
  }
}

function persistPrefs(next) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(next));
  } catch {
    /* 无痕模式等场景写不了就算了 */
  }
}

let prefs = deepMerge(cloneDefaults(), readSaved() ?? {});

// URL ?theme= 覆盖一次并持久化（截图脚本深浅两轮各带一次参数）
const forcedTheme = new URLSearchParams(location.search).get('theme');
if (['auto', 'dark', 'light'].includes(forcedTheme)) {
  prefs.console.themeMode = forcedTheme;
  persistPrefs(prefs);
}

// 浏览器里没有 vibrancy，给 html 一层渐变底，玻璃感有东西可以透（Electron 里不加，见 style.css）
document.documentElement.setAttribute('data-cde-mock', '');

// —— 假数据 ——

const clock = () => new Date().toTimeString().slice(0, 8);

let logSeq = 0;
const logs = [];
function pushLog(level, scope, text) {
  logs.push({ at: clock(), level, scope, text, seq: logSeq++ });
}

const APPS = [
  {
    id: 'md.obsidian',
    name: 'Obsidian',
    path: '/Applications/Obsidian.app',
    bundleId: 'md.obsidian',
    grade: 'B',
    reason: '已开启调试端口 9600，可零重启直连',
    kernel: 'electron',
    electron: '39.8.3',
    chromium: '142',
    running: true,
    debugPort: 9600,
    browser: false,
    isSelf: false,
    processInfoUnavailable: false,
  },
  {
    id: 'cn.trae.app',
    name: 'Trae CN',
    path: '/Applications/Trae CN.app',
    bundleId: 'cn.trae.app',
    grade: 'A',
    reason: 'Electron 内核 39.4.0，需以增强模式重启',
    kernel: 'electron',
    electron: '39.4.0',
    chromium: '142',
    running: true,
    debugPort: null,
    browser: false,
    isSelf: false,
    processInfoUnavailable: false,
  },
  {
    id: 'com.doubao.desktop',
    name: '豆包',
    path: '/Applications/豆包.app',
    bundleId: 'com.doubao.desktop',
    grade: 'C',
    reason: '未检测到 Chromium 内核（原生 AppKit 或自绘 UI）',
    kernel: null,
    electron: null,
    chromium: null,
    running: false,
    debugPort: null,
    browser: false,
    isSelf: false,
    processInfoUnavailable: false,
  },
];
const appById = (id) => APPS.find((a) => a.id === id) ?? null;

let targetSeq = 0;
function target(title, url, role = 'aux') {
  targetSeq += 1;
  return {
    id: `mock-target-${targetSeq}`,
    url,
    title,
    role,
    view: null,
    injected: true,
    error: null,
    attempts: 1,
  };
}

const PLUGINS = [
  {
    id: 'com.cdp-enhancer.element-picker',
    name: '元素检查',
    version: '2.0.0',
    description: '任何 Electron 应用里的元素面板：拾取、选择器候选、实时编辑与布局可视化。',
    author: 'cdp-enhancer',
    caps: ['page.dom', 'page.css', 'ui.menu', 'shortcut', 'storage'],
    scope: 'main',
    world: 'isolated',
    mainWorld: null,
    match: null,
    dir: '~/Library/Application Support/cdp-enhancer/plugins/com.cdp-enhancer.element-picker',
    source: 'builtin',
    enabled: true,
    hasPage: true,
    hasMain: false,
    module: 'built',
    feature: { icon: 'mouse-pointer' },
  },
  {
    id: 'com.cdp-enhancer.net-monitor',
    name: '网络监听',
    version: '2.1.0-dev',
    description: 'DevTools 级网络面板：请求列表、HAR 导出、重放与改包规则。',
    author: 'cdp-enhancer',
    caps: ['page.dom', 'ui.menu', 'shortcut', 'storage', 'cdp'],
    scope: 'main',
    world: 'main',
    mainWorld: 'pending',
    match: null,
    dir: '~/Library/Application Support/cdp-enhancer/plugins/com.cdp-enhancer.net-monitor',
    source: 'builtin',
    enabled: true,
    hasPage: true,
    hasMain: true,
    module: 'dev',
    feature: { icon: 'network' },
  },
  {
    id: 'com.cdp-enhancer.demo-user',
    name: '我的示例插件',
    version: '0.1.0',
    description: '装在用户目录的第三方插件：点我会在页面里弹一个 toast。',
    author: 'someone',
    caps: ['page.dom', 'ui.menu'],
    scope: 'main',
    world: 'isolated',
    mainWorld: null,
    match: null,
    dir: '~/Library/Application Support/cdp-enhancer/plugins/com.cdp-enhancer.demo-user',
    source: 'user',
    enabled: false,
    hasPage: true,
    hasMain: false,
    module: 'built',
    feature: { icon: 'sparkles' },
  },
];

/** 与主进程 pluginHost.sources() 同形 */
const PLUGIN_SOURCES = {
  builtin: '/repo/apps/desktop/plugins',
  user: '~/Library/Application Support/cdp-enhancer/plugins',
  trash: '~/Library/Application Support/cdp-enhancer/plugins-trash',
};

const pluginRecs = () =>
  PLUGINS.map((p) => ({
    caps: p.caps,
    world: p.world,
    enabled: p.enabled,
    id: p.id,
    name: p.name,
  }));

/** 会话列表：Obsidian 已增强（首页「已增强应用」卡片的样例），2 个 page target */
let sessions = [
  {
    appId: 'md.obsidian',
    name: 'Obsidian',
    port: 9600,
    reused: true,
    kernel: 'electron',
    electron: '39.8.3',
    chromium: '142',
    startedAt: Date.now() - 1000 * 60 * 42,
    plugins: pluginRecs(),
    targets: [
      target('知识库 — Obsidian', 'obsidian://vault/Notes/Home', 'main'),
      target('设置', 'obsidian://vault/Settings', 'aux'),
    ],
  },
];

function pluginsPayload() {
  return {
    plugins: JSON.parse(JSON.stringify(PLUGINS)),
    errors: [],
    trashDir: PLUGIN_SOURCES.trash,
    sources: PLUGIN_SOURCES,
    canCreate: true,
  };
}

// 预置几条日志（旧→新；store.refresh() 会 reverse 成新→旧）
pushLog('info', 'host', '控制面已就绪 http://127.0.0.1:47311');
pushLog('info', 'scanner', '扫描到 3 个候选应用（A×1 · B×1 · C×1）');
pushLog('info', 'session', '附着 Obsidian（B 类零重启）端口 9600，注入 2/2 targets');
pushLog('warn', 'plugin', '网络监听 mainWorld=pending：等待用户授权，暂不注入');
pushLog('info', 'session', '重注入 Obsidian：2/2 ok（元素检查 · 网络监听）');
pushLog('error', 'session', 'Trae CN Network.enable 超时（已知限制，规则功能自动禁用）');
pushLog('warn', 'plugin', '元素检查 module=stale：src 比 dist 新，建议 pnpm plugin:build');
pushLog('info', 'prefs', 'ui-prefs.json 已保存（themeMode=auto, accent=violet）');

let orphanNoteShown = false;

// —— window.cde 假实现 ——

window.cde = {
  status: () => ({
    version: '0.1.0-mock',
    control: { origin: 'http://127.0.0.1:47311', token: 'mock-token' },
    sessions: JSON.parse(JSON.stringify(sessions)),
    orphans: [],
  }),

  scan: async () => JSON.parse(JSON.stringify(APPS)),

  /** 最近使用：宿主在会话建立时记一笔，mock 里照做，首页「最近使用」才有东西可看 */
  enhance: async (appId) => {
    const app = appById(appId);
    if (!app || app.grade === 'C') return { ok: false, error: '不可增强' };
    prefs.console.recentApps = [{ id: appId, at: new Date().toISOString() }, ...(prefs.console.recentApps ?? []).filter((r) => r.id !== appId)];
    persistPrefs(prefs);
    if (sessions.some((s) => s.appId === appId)) {
      return { ok: true, appId, already: true };
    }
    const port = app.debugPort ?? 9610;
    app.debugPort = port;
    app.grade = 'B';
    app.reason = `已开启调试端口 ${port}，可零重启直连`;
    sessions.push({
      appId: app.id,
      name: app.name,
      port,
      reused: false,
      kernel: app.kernel,
      electron: app.electron,
      chromium: app.chromium,
      startedAt: Date.now(),
      plugins: pluginRecs(),
      targets: [target(`${app.name}`, `${app.id}://window/1`, 'main')],
    });
    pushLog('info', 'session', `附着 ${app.name} 端口 ${port}（mock）`);
    return { ok: true, appId, port };
  },

  restore: async (appId) => {
    const s = sessions.find((x) => x.appId === appId);
    sessions = sessions.filter((x) => x.appId !== appId);
    const app = appById(appId);
    if (app && !s?.reused) {
      app.grade = 'A';
      app.debugPort = null;
      app.reason = `${app.kernel === 'electron' ? 'Electron' : 'Chromium'} 内核，需以增强模式重启`;
    }
    pushLog('info', 'session', `还原 ${s?.name ?? appId}（mock）`);
    return { ok: true, appId, injectionCleaned: true };
  },

  reinject: async (appId) => {
    const s = sessions.find((x) => x.appId === appId);
    if (!s) throw new Error('没有活动会话');
    pushLog('info', 'session', `重注入 ${s.name}：${s.targets.length} targets（mock）`);
    return { ok: true, results: s.targets.map((t) => ({ targetId: t.id, ok: true })) };
  },

  openPanel: async (appId) => {
    const s = sessions.find((x) => x.appId === appId);
    if (!s) return { ok: false, error: '没有活动会话' };
    pushLog('info', 'session', `在 ${s.name} 展开功能面板（mock）`);
    return { ok: true, appId };
  },

  plugins: async () => pluginsPayload(),

  pluginsReload: async () => ({ ok: true, ...pluginsPayload(), errors: [] }),

  pluginInstall: async () => {
    const ok = window.confirm('浏览器预览：模拟「安装插件」——选择目录并复制进用户目录？\n（确定 = 装一个示例插件）');
    if (!ok) return { ok: false, canceled: true };
    if (!PLUGINS.some((p) => p.id === 'com.cdp-enhancer.demo-user')) {
      PLUGINS.push({
        id: 'com.cdp-enhancer.demo-user',
        name: '刚安装的插件',
        version: '0.1.0',
        description: '通过「安装插件」复制进用户目录的插件。',
        author: '',
        caps: ['page.dom', 'ui.menu'],
        scope: 'main',
        world: 'isolated',
        mainWorld: null,
        match: null,
        dir: `${PLUGIN_SOURCES.user}/com.cdp-enhancer.demo-user`,
        source: 'user',
        enabled: true,
        hasPage: true,
        hasMain: false,
        module: 'built',
        feature: { icon: 'sparkles' },
      });
    }
    pushLog('info', 'plugin', '安装插件 com.cdp-enhancer.demo-user（mock）');
    return { ok: true, id: 'com.cdp-enhancer.demo-user', name: '刚安装的插件', dir: `${PLUGIN_SOURCES.user}/com.cdp-enhancer.demo-user`, replaced: false, ...pluginsPayload() };
  },

  pluginCreate: async (id, name) => {
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(id ?? '')) return { ok: false, error: `插件 id 不合法: ${id}` };
    if (PLUGINS.some((p) => p.id === id)) return { ok: false, error: `已存在: ${id}` };
    PLUGINS.push({
      id,
      name: name || id.split('.').pop(),
      version: '0.1.0',
      description: 'TODO: 一句话描述这个插件做什么',
      author: '',
      caps: ['page.dom', 'ui.panel', 'ui.menu'],
      scope: 'main',
      world: 'isolated',
      mainWorld: null,
      match: null,
      dir: `${PLUGIN_SOURCES.user}/${id}`,
      source: 'user',
      enabled: true,
      hasPage: true,
      hasMain: false,
      module: 'built',
      feature: { icon: '✦' },
    });
    pushLog('info', 'plugin', `新建插件 ${id}（mock）`);
    return { ok: true, id, name: name || id.split('.').pop(), dir: `${PLUGIN_SOURCES.user}/${id}`, ...pluginsPayload(), errors: [] };
  },

  pluginSetEnabled: async (id, enabled) => {
    const p = PLUGINS.find((x) => x.id === id);
    if (p) {
      p.enabled = enabled;
      pushLog('info', 'plugin', `${enabled ? '启用' : '停用'} ${p.name}（mock）`);
    }
    return { ok: true, id, enabled, plugins: pluginsPayload().plugins };
  },

  pluginGrant: async (id, decision) => {
    const p = PLUGINS.find((x) => x.id === id);
    if (p) {
      p.mainWorld = decision ?? 'pending';
      pushLog('info', 'plugin', `${p.name} mainWorld → ${p.mainWorld ?? 'pending'}（mock）`);
    }
    return { ok: true, id, plugins: pluginsPayload().plugins };
  },

  pluginRemove: async (id) => {
    const i = PLUGINS.findIndex((x) => x.id === id);
    if (i >= 0) PLUGINS.splice(i, 1);
    return { ok: true, id, plugins: pluginsPayload().plugins };
  },

  logs: (n = 120) => logs.slice(-n),

  revealPlugin: (dir) => {
    console.info('[mock] revealPlugin', dir);
    return { ok: true, empty: String(dir).includes('trash') };
  },

  confirmDanger: async (title, detail) =>
    window.confirm(`${title}\n\n${detail}\n\n（浏览器预览：此确认框为 window.confirm）`),

  confirm: async (title, detail) => window.confirm(`${title}\n\n${detail}`),

  prefsGet: async () => JSON.parse(JSON.stringify(prefs)),

  prefsSet: async (patch) => {
    prefs = deepMerge(prefs, patch ?? {});
    persistPrefs(prefs);
    if (!orphanNoteShown) {
      orphanNoteShown = true;
      pushLog('info', 'prefs', `ui-prefs 已保存（mock · localStorage）`);
    }
    return JSON.parse(JSON.stringify(prefs));
  },

  setLoginItem: async (enabled) => {
    prefs.openAtLogin = !!enabled;
    persistPrefs(prefs);
    return { ok: true, enabled: !!enabled };
  },

  getLoginItem: async () => ({ enabled: !!prefs.openAtLogin }),

  appIcon: async () => null,

  logsExport: async () => {
    const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    return { ok: true, file: `~/Downloads/cdp-enhancer-logs-${stamp}.txt（mock）` };
  },

  revealPath: (kind) => {
    console.info('[mock] revealPath', kind);
    return { ok: true };
  },

  openExternal: (url) => {
    window.open(String(url), '_blank', 'noopener');
    return true;
  },

  openDocs: async () => {
    console.info('[mock] openDocs');
    return { ok: true, how: 'local', target: '/repo/docs/PLUGIN_DEV.md' };
  },

  setTheme: (mode) => {
    const m = ['system', 'dark', 'light'].includes(mode) ? mode : 'system';
    prefs.console.themeMode = m === 'system' ? 'auto' : m;
    persistPrefs(prefs);
    return m;
  },

  themeSource: () => (prefs.console.themeMode === 'auto' ? 'system' : prefs.console.themeMode),

  notify: async (title, body) => {
    console.info('[mock] notify:', title, '—', body);
    return prefs.notifications !== false;
  },
};

console.info(
  '[cdp-enhancer console] 浏览器预览模式：window.cde 为 mock 数据（packages/console/src/mock.js）。',
);
