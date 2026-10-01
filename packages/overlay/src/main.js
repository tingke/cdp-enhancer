import * as Vue from 'vue';
import App from './App.vue';
import styles from './style.css?inline';
import { initBridge, receive, refresh, reinject, state, toggleCollapsed, togglePanel } from './bridge.js';

const GLOBAL = '__CDE_WIDGET__';
const VUE_GLOBAL = '__CDE_VUE__'; // 与 shared/constants.js 的 OVERLAY.vueGlobal 约定一致
const VERSION = window.__CDE_CONFIG__?.version ?? 'dev';

// 完整版 Vue（经 vite alias 换成 esm-bundler，带运行时模板编译器）
// 经 window.__CDE_VUE__ 暴露给插件 vue-shim（prod 链路单实例共享）：
// 插件运行时（pluginsCode）在 bundle 之后执行，此时该全局已就绪。
window[VUE_GLOBAL] = Vue;

function mount() {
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
  styleEl.textContent = styles;
  shadow.appendChild(styleEl);

  const root = document.createElement('div');
  root.className = 'root';
  shadow.appendChild(root);

  document.documentElement.appendChild(host);

  const app = Vue.createApp(App);
  app.mount(root);

  return {
    shadow,
    destroy() {
      try {
        app.unmount();
      } catch {
        /* 忽略 */
      }
      host.remove();
    },
  };
}

const instance = mount();

// shadow 引用只挂在隔离世界的全局上，宿主页面看不到（e2e 已验证主世界为 undefined），
// 因此暴露它不会削弱隔离，但给了诊断与自测一个入口。
window[GLOBAL] = {
  version: VERSION,
  destroy: instance.destroy,
  shadow: instance.shadow,
  receive,
  refresh,
  reinject,
  /** 开合功能面板（诊断 / 自测用，等同于点徽标） */
  togglePanel,
  /** 收起 / 展开徽标（诊断 / 自测用） */
  toggleCollapsed,
  /** 当前插件注册的功能页 */
  features: () => state.features.map((f) => ({ id: f.id, title: f.title, pluginId: f.pluginId })),
};

initBridge();
