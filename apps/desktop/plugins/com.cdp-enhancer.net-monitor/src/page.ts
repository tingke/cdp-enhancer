// 网络请求监听 —— 功能页入口（definePage 新链路）。
// 收集逻辑在 main.js 的 Node 主进程侧（自有 CDP 连接），本页只渲染与轮询。
import { definePage, remount } from '@cdp-enhancer/plugin-sdk';
import App from './App.vue';

// feature 照抄原 page.js 的 api.ui.feature({...}) 实参
export default definePage({
  feature: { id: 'monitor', title: '网络监听', icon: '⚡', order: 20 },
  component: App,
});

if (import.meta.hot) {
  import.meta.hot.accept((m) => {
    if (m) remount(m.default);
  });
}
