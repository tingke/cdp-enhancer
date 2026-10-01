import { reactive } from 'vue';

/**
 * 页面 ↔ 宿主控制面的桥。
 *
 * v2 不再用 Runtime.addBinding：宿主起一个带 token 的本地 HTTP 服务，
 * 注入时把 apiBase / token 写进 window.__CDE_CONFIG__，页面直接 fetch。
 * 好处是不用管 binding 生命周期，天然多路复用，且顺带有鉴权。
 */

function cfg() {
  return window.__CDE_CONFIG__ ?? {};
}

export const state = reactive({
  /** 功能面板是否展开（徽标是常驻入口） */
  open: false,
  /**
   * 徽标是否被用户手动收起来。收起后只剩一个小圆点（点击恢复），
   * 避免遮挡宿主应用右下角的常驻控件（如状态条、聊天按钮、截图工具…）。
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
});

/** 开合功能面板。传布尔值则直接设定，不传则反转。 */
export function togglePanel(next) {
  state.open = typeof next === 'boolean' ? next : !state.open;
  return state.open;
}

/** 收起 / 展开徽标。被收起时只剩一个小圆点，点击恢复完整徽标。 */
export function toggleCollapsed(next) {
  state.collapsed = typeof next === 'boolean' ? next : !state.collapsed;
  if (state.collapsed) state.open = false;
  return state.collapsed;
}

export async function api(path, body, { timeout = 4000 } = {}) {
  const { apiBase, token, targetId, appId } = cfg();
  if (!apiBase) {
    state.connected = false;
    return null;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(`${apiBase}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-cde-token': token ?? '' },
      body: body ? JSON.stringify({ ...(body ?? {}), targetId, appId }) : undefined,
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    state.connected = res.ok;
    if (!res.ok) state.lastError = data?.error ?? `HTTP ${res.status}`;
    return data;
  } catch (e) {
    state.connected = false;
    state.lastError = e.message;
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

export function initBridge() {
  refresh();
}
