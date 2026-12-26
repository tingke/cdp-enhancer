// 元素检查 v2 —— 功能页入口（纯 page 插件，无 main.js）。
// 服务（拾取 / 覆盖重放）在 setup 里初始化：生命周期从注入起算，不依赖面板页是否打开。
import { definePage, remount } from '@cdp-enhancer/plugin-sdk';
import App from './App.vue';
import { getService } from './service';

export default definePage({
  feature: { id: 'main', title: '元素检查', icon: 'mouse-pointer', order: 10 },
  component: App,
  setup(ctx) {
    const svc = getService(ctx.api);
    svc.registerShortcut(); // Mod+Shift+I 开关拾取；冲突时 warn + toast，不影响其他功能
  },
});

if (import.meta.hot) {
  import.meta.hot.accept((m) => {
    if (m) remount(m.default);
  });
}
