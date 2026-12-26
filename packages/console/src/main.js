import { createApp } from 'vue';
import App from './App.vue';
import { systemPrefersDark } from '@cdp-enhancer/ui/themes';
import '@cdp-enhancer/ui/tokens.css';
import './style.css';
import { useStore } from './store.js';

// 浏览器里直接开 dev server 时没有 Electron IPC：注入假数据，让 UI 可预览、可截图（F6）
if (!window.cde) await import('./mock.js');

const store = useStore();
store.themeSystemDark = systemPrefersDark();

// prefs 决定初始主题（data-cde-theme / data-cde-accent / --cde-blur），先拉一次再挂载，避免闪白
await store.loadPrefs();

createApp(App).mount('#app');
