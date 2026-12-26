import { state, toast, togglePanel } from './bridge.js';

/**
 * 面板开合快捷键（契约 §4.2）。
 *
 * window.__CDE_UI__ 存在 → 走载荷序言注册表：
 *   registerShortcut({ combo, pluginId: '__framework__', title: '开合面板', handler })
 *   + window keydown 捕获阶段统一交给 UI.dispatchKey(e) 路由（插件快捷键同管道）。
 * __CDE_UI__ 不存在（异常路径 / 旧宿主）→ 退回硬编码 ⌘⇧E，行为不退化。
 *
 * prefs.shortcuts.toggle 加载后若与已注册组合不同 → syncShortcutCombo 换注册；
 * 新组合被占用（registerShortcut throw）→ toast 提示并保留旧组合。
 */

const UI_GLOBAL = '__CDE_UI__';
const PLUGIN_ID = '__framework__';
const TITLE = '开合面板';

let unregisterFn = null;
let registeredCombo = null;
let keyRouter = null;
let legacyHandler = null;

function ui() {
  return window[UI_GLOBAL];
}

/** 组合键触发的动作：开 / 合功能面板（契约 §4.2）。徽标常驻，无需先恢复显隐。 */
export function toggleFromShortcut() {
  togglePanel();
}

function tryRegister(combo) {
  const U = ui();
  if (!U?.registerShortcut) return false;
  try {
    const un = U.registerShortcut({ combo, pluginId: PLUGIN_ID, title: TITLE, handler: toggleFromShortcut });
    unregisterFn = typeof un === 'function' ? un : null;
    registeredCombo = combo;
    return true;
  } catch (e) {
    // 注册表抛中文错误（「快捷键已占用: X」/「无效的快捷键: X」），直接透传给用户
    toast(e?.message ?? `快捷键 ${combo} 不可用`);
    return false;
  }
}

/** 首次注册（建树后、createApp 前调用；prefs 未加载完时先用默认组合） */
export function registerToggleShortcut(combo) {
  return tryRegister(combo ?? state.prefs.shortcuts.toggle ?? 'Mod+Shift+E');
}

/** prefs 加载完成后校正组合键；新组合被占用则保留旧组合（不注销） */
export function syncShortcutCombo(next) {
  const U = ui();
  if (!U?.registerShortcut || !U?.unregisterShortcut) return;
  const combo = next ?? state.prefs.shortcuts.toggle;
  if (!combo || combo === registeredCombo) return;
  let un = null;
  try {
    un = U.registerShortcut({ combo, pluginId: PLUGIN_ID, title: TITLE, handler: toggleFromShortcut });
  } catch (e) {
    toast(e?.message ?? `快捷键 ${combo} 不可用`);
    return; // 保留旧组合
  }
  try {
    unregisterFn?.();
  } catch {
    /* 旧句柄失效无所谓 */
  }
  unregisterFn = typeof un === 'function' ? un : null;
  registeredCombo = combo;
}

/**
 * 安装按键路由。返回 true = 注册表模式（keydown 捕获阶段交给 dispatchKey）；
 * 返回 false = 已退回硬编码 onKey。
 */
export function install() {
  const U = ui();
  if (U?.dispatchKey) {
    keyRouter = (e) => {
      U.dispatchKey(e);
    };
    window.addEventListener('keydown', keyRouter, true);
    return true;
  }
  legacyHandler = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      e.stopPropagation();
      toggleFromShortcut();
    }
  };
  window.addEventListener('keydown', legacyHandler, true);
  return false;
}

/** destroy 时拆干净（载荷 nuke 会先调 __CDE_WIDGET__.destroy） */
export function dispose() {
  if (keyRouter) {
    window.removeEventListener('keydown', keyRouter, true);
    keyRouter = null;
  }
  if (legacyHandler) {
    window.removeEventListener('keydown', legacyHandler, true);
    legacyHandler = null;
  }
  try {
    unregisterFn?.();
  } catch {
    /* 忽略 */
  }
  unregisterFn = null;
  registeredCombo = null;
}
