import * as Vue from 'vue';
import App from './App.vue';
import styles from './style.css?inline';
import { TOKENS_CSS } from '@cdp-enhancer/ui/tokens';
import { applyThemeAttrs } from '@cdp-enhancer/ui/themes';
import {
  els,
  initBridge,
  receive,
  receiveRemote,
  refresh,
  reinject,
  stopPrefsPoll,
  state,
  togglePanel,
} from './bridge.js';
import {
  dispose as disposeShortcuts,
  install as installShortcuts,
  registerToggleShortcut,
  syncShortcutCombo,
} from './shortcuts.js';

const GLOBAL = '__CDE_WIDGET__';
const VUE_GLOBAL = '__CDE_VUE__'; // 与 shared/constants.js 的 OVERLAY.vueGlobal 约定一致
const VERSION = window.__CDE_CONFIG__?.version ?? 'dev';

// 完整版 Vue（经 vite alias 换成 esm-bundler，带运行时模板编译器）
// 经 window.__CDE_VUE__ 暴露给插件 vue-shim（prod 链路单实例共享）：
// 插件运行时（pluginsCode）在 bundle 之后执行，此时该全局已就绪。
window[VUE_GLOBAL] = Vue;

/** 建树：host .cde-root + closed shadow + <style>（令牌 + 组件样式）+ .root（契约 §4.1） */
function buildTree() {
  const host = document.createElement('div');
  host.className = 'cde-root';
  host.setAttribute('data-cde-enhancer', VERSION);
  host.style.cssText = [
    'all: initial !important',
    'position: fixed !important',
    'inset: 0 !important',
    'display: block !important',
    'z-index: 2147483646 !important',
    'pointer-events: none !important',
  ].join('; ');

  // 封闭 Shadow DOM：宿主应用的样式进不来，我们的样式也出不去
  const shadow = host.attachShadow({ mode: 'closed' });

  const styleEl = document.createElement('style');
  // 令牌在前（深浅两套 --cde-*），组件样式在后；:root 在 Shadow DOM 里匹配不到任何元素，
  // 所以主题属性必须落在树内元素上（.root 由下面一行先落默认主题，App.vue 再同步 .dock）
  styleEl.textContent = `${TOKENS_CSS}\n${styles}`;
  shadow.appendChild(styleEl);

  const root = document.createElement('div');
  root.className = 'root';
  applyThemeAttrs(root, { mode: state.prefs.panel.themeMode, accent: state.prefs.panel.accent });
  shadow.appendChild(root);
  els.root = root;

  document.documentElement.appendChild(host);

  return { host, shadow, root };
}

const tree = buildTree();

// 快捷键（契约 §4.2）：建树后、createApp 前。
// 注册表可用 → 注册「开合面板」+ keydown 捕获阶段统一 dispatchKey；
// 不可用 → install() 内部退回硬编码 ⌘⇧E，行为不退化。
const registryMode = installShortcuts();
registerToggleShortcut(state.prefs.shortcuts.toggle);

const app = Vue.createApp(App);
app.mount(tree.root);

const instance = {
  shadow: tree.shadow,
  destroy() {
    try {
      app.unmount();
    } catch {
      /* 忽略 */
    }
    // 偏好轮询的定时器活在 bridge 模块里，Vue unmount 够不着它，必须显式停
    stopPrefsPoll();
    try {
      disposeShortcuts();
    } catch {
      /* 忽略 */
    }
    tree.host.remove();
    els.root = null;
    els.dock = null;
  },
};

// shadow 引用只挂在隔离世界的全局上，宿主页面看不到（e2e 已验证主世界为 undefined），
// 因此暴露它不会削弱隔离，但给了诊断与自测一个入口。
window[GLOBAL] = {
  version: VERSION,
  destroy: instance.destroy,
  shadow: instance.shadow,
  receive,
  /** 宿主推送远端偏好（eval 入口，替代页面盲轮询；见 bridge.receiveRemote） */
  receiveRemote,
  refresh,
  reinject,
  /** 开合功能面板（诊断 / 自测用，等同于点徽标） */
  togglePanel,
  /** 当前插件注册的功能页 */
  features: () => state.features.map((f) => ({ id: f.id, title: f.title, pluginId: f.pluginId })),
};

// 偏好加载完成后：主题按持久化值重落属性；快捷键组合若与默认不同则换注册
initBridge().then(() => {
  if (registryMode) syncShortcutCombo(state.prefs.shortcuts.toggle);
});
