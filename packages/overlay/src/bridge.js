import { reactive } from 'vue';
import { applyThemeAttrs, onSystemThemeChange } from '@cdp-enhancer/ui/themes';

/**
 * 页面 ↔ 宿主控制面的桥。
 *
 * v2 不再用 Runtime.addBinding：宿主起一个带 token 的本地 HTTP 服务，
 * 注入时把 apiBase / token 写进 window.__CDE_CONFIG__，页面直接 fetch。
 * 好处是不用管 binding 生命周期，天然多路复用，且顺带有鉴权。
 *
 * v4 新增：偏好持久化（契约 §4.3 / §4.4 / §5）——loadPrefs / savePrefs，
 * 以及主题解析落属性（applyTheme，契约 §4.3）。
 */

function cfg() {
  return window.__CDE_CONFIG__ ?? {};
}

/** 开发预览页（dev.html ?theme=light|dark）可以直接预置一份偏好，绕过控制面 */
const DEV_PREFS_OVERRIDE = window.__CDE_PREFS_OVERRIDE__ ?? null;

/**
 * 偏好默认值 —— 与 apps/desktop/src/shared/prefs.js 的 PREFS_DEFAULTS（契约 §5）逐键一致。
 * 控制面不可达（旧宿主 / dev 预览）时整份用默认值，所有功能照常工作。
 */
export const PREFS_DEFAULTS = {
  console: { lastTab: 'home', themeMode: 'auto', accent: 'violet', blur: 18 },
  panel: {
    width: 420,
    height: 600,
    activeTab: null,
    themeMode: 'auto',
    accent: 'violet',
    blur: 18,
    collapsed: false,
  },
  badge: { pos: 'br', left: null, top: null, right: 16, bottom: 16, hidden: false },
  shortcuts: { toggle: 'Mod+Shift+E' },
  notifications: true,
  openAtLogin: false,
  console: { lastTab: 'home' },
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 对象键深合并、数组替换（契约 §5 的 merge 语义） */
export function deepMerge(base, patch) {
  const out = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(patch ?? {})) {
    out[k] = isPlainObject(v) && isPlainObject(base?.[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export const state = reactive({
  /** 功能面板是否展开（徽标是常驻入口） */
  open: false,
  /**
   * 兼容字段，恒为 false：徽标隐藏能力已移除（没有关闭按钮、可任意拖动）。
   * 历史遗留的 prefs.badge.hidden 会被 restoreFromPrefs 忽略。
   */
  collapsed: false,
  connected: false,
  /**
   * 视图角色：main 才渲染徽标与面板。
   * 一个 Electron 窗口常常由多个 webContents 组成（标签条 BrowserView、弹层 view…），
   * 宿主只在"最该显示浮层"的那个 view 上给 main —— 否则同一窗口里会叠出好几个面板。
   */
  role: cfg().role ?? 'main',
  version: cfg().version ?? 'dev',
  hash: cfg().hash ?? null,
  appId: cfg().appId ?? null,
  targetId: cfg().targetId ?? null,
  apiBase: cfg().apiBase ?? null,
  status: null,
  events: [],
  lastError: null,
  /** 插件注册的功能页（由 App 从 window.__CDE_UI__ 同步进来，给诊断与自测读） */
  features: [],
  /** 偏好（挂载后 loadPrefs 用服务端值深合并覆盖） */
  prefs: deepMerge(PREFS_DEFAULTS),
  /** 偏好是否已从控制面加载完成（App 靠它恢复徽标位置 / 尺寸 / 当前页） */
  prefsLoaded: false,
  /** 轻提示（快捷键被占用等），App 渲染为玻璃胶囊，自动消失 */
  toast: null,
});

/** 浮层里要落主题属性的两个元素：.root（Shadow DOM 内）与 .dock（App 根） */
export const els = { root: null, dock: null };

let toastTimer = null;

/** 非阻塞轻提示 */
export function toast(text, ms = 2600) {
  state.toast = { text };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
  }, ms);
}

/** 开合功能面板。传布尔值则直接设定，不传则反转。 */
export function togglePanel(next) {
  state.open = typeof next === 'boolean' ? next : !state.open;
  return state.open;
}

export async function api(path, body, { timeout = 4000, method, quiet = false } = {}) {
  const { apiBase, token, targetId, appId } = cfg();
  if (!apiBase) {
    state.connected = false;
    return null;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(`${apiBase}${path}`, {
      method: method ?? (body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', 'x-cde-token': token ?? '' },
      body: body ? JSON.stringify({ ...(body ?? {}), targetId, appId }) : undefined,
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    state.connected = res.ok;
    if (!res.ok && !quiet) state.lastError = data?.error ?? `HTTP ${res.status}`;
    return data;
  } catch (e) {
    state.connected = false;
    if (!quiet) state.lastError = e.message;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 页面 → 宿主 */
export async function send(msg) {
  return api('/api/emit', msg);
}

export function pushEvent(text) {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  state.events.unshift({
    at: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`,
    text,
  });
  if (state.events.length > 12) state.events.length = 12;
}

/** 拉取宿主状态，填充面板 */
export async function refresh() {
  const data = await api('/api/status');
  if (!data) return false;
  state.status = data;
  state.version = data.app?.version ?? state.version;
  return true;
}

/* ----------------------------- 偏好持久化（契约 §4.3 / §5） ----------------------------- */

let saveTimer = null;
let pendingPatch = {};

async function flushPrefs() {
  const patch = pendingPatch;
  pendingPatch = {};
  await api('/api/ui-prefs', { patch }, { method: 'PUT', quiet: true });
  // 失败静默：api 内部只置 state.connected = false，不打扰用户
}

/**
 * 立即合并进内存态，300ms 防抖后 PUT /api/ui-prefs { patch }。
 * 面板的所有写入口（拖拽结束 / 隐藏 / 缩放结束 / 切页 / 主题循环）都走这里。
 */
export function savePrefs(patch) {
  state.prefs = deepMerge(state.prefs, patch);
  pendingPatch = deepMerge(pendingPatch, patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushPrefs, 300);
  return state.prefs;
}

/** 拉一次偏好；控制面不可达 / 旧宿主 → 保留默认值（或 dev 预置值），不报错 */
export async function loadPrefs() {
  if (DEV_PREFS_OVERRIDE) {
    state.prefs = deepMerge(state.prefs, DEV_PREFS_OVERRIDE);
    return state.prefs;
  }
  const data = await api('/api/ui-prefs', null, { quiet: true });
  if (data && typeof data === 'object' && isPlainObject(data.prefs)) {
    state.prefs = deepMerge(state.prefs, data.prefs);
  }
  return state.prefs;
}

/**
 * 远端偏好轮询（3s，轻量 JSON）。注入面板不会感知控制台改的主题——控制台改的是同一份
 * ui-prefs.json，面板只在挂载时读过一次（2026-12-25 真机实测：面板循环后控制台主题页
 * 停在旧选中态；反向同理）。挂载后开此轮询双向闭环；本地待写入（防抖未落盘）时跳过，
 * 避免旧远端值把 pendingPatch 语义上滚回。
 */
let lastRemotePrefsJson = null;
let prefsPollTimer = null;

export async function pollPrefs() {
  // ⚠️ pendingPatch 是对象——`pendingPatch ||` 空对象也是 truthy，会让轮询永远空转
  // （2026-12-25 真机复现：interval 正常触发但从未发出 GET）。判「有待写入」只能看键数。
  if (DEV_PREFS_OVERRIDE || Object.keys(pendingPatch ?? {}).length) return;
  const data = await api('/api/ui-prefs', null, { quiet: true });
  if (!data || !isPlainObject(data.prefs)) return;
  const json = JSON.stringify(data.prefs);
  if (json === lastRemotePrefsJson) return;
  lastRemotePrefsJson = json;
  const merged = deepMerge(state.prefs, data.prefs);
  const themeChanged =
    merged.panel.themeMode !== state.prefs.panel.themeMode || merged.panel.accent !== state.prefs.panel.accent;
  state.prefs = merged;
  if (themeChanged) applyTheme();
}

/**
 * 宿主推送的远端偏好（事件驱动，性能优化）：控制台/另一端改了偏好时宿主直接
 * evaluate 调到这里，页面不再依赖 3s 盲轮询才发现变化。
 * 返回 true = 已接收（宿主可据此判断送达）；本地有防抖未落盘的 pendingPatch 时
 * 跳过 —— 旧远端值会把「待写入」的语义滚回去。没送达的实例靠兜底轮询最终收敛。
 */
export function receiveRemote(prefs) {
  if (!prefs || typeof prefs !== 'object') return false;
  if (Object.keys(pendingPatch ?? {}).length) return false;
  const json = JSON.stringify(prefs);
  if (json === lastRemotePrefsJson) return true; // 同一版本重复推送：按已送达处理（幂等）
  lastRemotePrefsJson = json;
  const merged = deepMerge(state.prefs, prefs);
  const themeChanged =
    merged.panel.themeMode !== state.prefs.panel.themeMode || merged.panel.accent !== state.prefs.panel.accent;
  state.prefs = merged;
  if (themeChanged) applyTheme();
  return true;
}

function startPrefsPoll() {
  if (prefsPollTimer) return;
  // 10s 只是兜底：正常路径是宿主经 broadcastPrefs 推送（eval receiveRemote）。
  // 推送在页面隐藏/节流时可能不达，兜底轮询保证最终一致；3s→10s 把浮层
  // 每小时对控制面的请求从 1200 次降到 360 次。
  prefsPollTimer = setInterval(() => pollPrefs().catch(() => {}), 10_000);
  prefsPollTimer.unref?.();
}

/**
 * 停掉远端偏好轮询。必须在浮层 destroy 时调用：
 * 每次重注入（角色翻转 / 页面刷新 / 热重载 / 插件启停）都会整体重跑载荷，
 * 老实例若不在这里收掉 3s 定时器，闭包会把整个旧 Vue 应用钉在内存里，
 * 且老实例继续每 3s fetch 一次控制面 —— 挂机越久、重注入越多，泄漏越大。
 */
export function stopPrefsPoll() {
  if (prefsPollTimer) {
    clearInterval(prefsPollTimer);
    prefsPollTimer = null;
  }
}

/* ----------------------------- 主题（契约 §4.3） ----------------------------- */

let stopSystemTheme = null;

/**
 * 解析当前偏好 → 在 .root 与 .dock 上落 data-cde-theme / data-cde-accent，
 * 并同步给插件注册表（window.__CDE_UI__.setTheme，插件可从 UI.theme.resolved 读）。
 * auto 模式下由 watchSystemTheme 在系统主题变化时重算。
 */
export function applyTheme() {
  const { themeMode: mode, accent } = state.prefs;
  const resolved = applyThemeAttrs(els.root, { mode, accent });
  applyThemeAttrs(els.dock, { mode, accent });
  window.__CDE_UI__?.setTheme?.({ mode, accent, resolved });
  return resolved;
}

/** 订阅系统主题变化：只有 auto 模式需要跟随 */
export function watchSystemTheme() {
  if (stopSystemTheme) return;
  stopSystemTheme = onSystemThemeChange(() => {
    if (state.prefs.panel.themeMode === 'auto') applyTheme();
  });
}

/** Node → 页面：由 Runtime.evaluate 调用 */
export function receive(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'closed') {
    state.connected = false;
    return;
  }
  pushEvent(JSON.stringify(msg));
}

export async function reinject() {
  const r = await api('/api/inject', {});
  pushEvent(r?.ok ? '已请求重新注入' : `重新注入失败: ${r?.error ?? 'unknown'}`);
  return r;
}

export async function initBridge() {
  applyTheme();
  watchSystemTheme();
  refresh();
  await loadPrefs();
  applyTheme();
  state.prefsLoaded = true;
  startPrefsPoll();
}
