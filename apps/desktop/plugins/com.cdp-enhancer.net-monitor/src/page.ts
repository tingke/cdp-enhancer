// 网络监听 v2 —— 功能页入口（definePage 新链路）。
// 收集逻辑在 main.js 的 Node 主进程侧（框架 CDP 句柄 ctx.cdp），本页只渲染与轮询。
// feature 不在此覆盖：manifest.feature（id: main / 网络监听 / activity / order 20）为唯一正本。
import { definePage, remount } from '@cdp-enhancer/plugin-sdk';
import App from './App.vue';

export default definePage({
  component: App,
});

if (import.meta.hot) {
  import.meta.hot.accept((m) => {
    if (m) remount(m.default);
  });
}
