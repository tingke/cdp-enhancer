import { definePage, remount } from '@cdp-enhancer/plugin-sdk';
import App from './App.vue';

export default definePage({
  feature: { id: 'picker', title: '元素检查', icon: '⊙', order: 50 },
  component: App,
});

if (import.meta.hot) {
  import.meta.hot.accept((m) => {
    if (m) remount(m.default);
  });
}
