/**
 * 面板预览（普通浏览器 / 无 Electron）：
 *   pnpm plugin:dev → http://127.0.0.1:5180/com.cdp-enhancer.element-picker/preview.html
 *   ?theme=light    浅色主题（默认深色）
 *   ?pick=1         自动演示拾取：悬停高亮 + 钉住示例卡片
 *   ?outline=1      追加：钉住卡片的 flex 子项轮廓
 *
 * fakeApi 只为 SDK mountPage 提供宿主能力的等价实现；高亮层 css.inject / dom.create 是真实现，
 * 因此拾取高亮会真实画在示例 DOM 上。
 */
import '@cdp-enhancer/ui/tokens.css';
import { mountPage } from '@cdp-enhancer/plugin-sdk';
import page from './src/page.ts';
import { getService } from './src/service';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') === 'light' ? 'light' : 'dark';

const root = document.getElementById('panel-sim');
root.setAttribute('data-cde-theme', theme);
document.title = `元素检查 · ${theme}`;

/* ------------------------------ fakeApi ------------------------------ */

const themeListeners = new Set();
const fakeTheme = {
  mode: theme,
  resolved: theme,
  accent: 'violet',
  onChange(cb) {
    themeListeners.add(cb);
    try {
      cb({ ...fakeTheme });
    } catch {
      /* 忽略 */
    }
    return () => themeListeners.delete(cb);
  },
};

const storageKey = (k) => `cde-ep-preview:${k}`;
const fakeStorage = {
  async get(key) {
    try {
      const raw = localStorage.getItem(storageKey(key));
      return raw == null ? null : JSON.parse(raw);
    } catch {
      return null;
    }
  },
  async set(key, value) {
    localStorage.setItem(storageKey(key), JSON.stringify(value ?? null));
    return { ok: true };
  },
};

function fakeToast(msg, ms = 2400) {
  const el = document.createElement('div');
  el.textContent = msg;
  el.style.cssText =
    'position:fixed;z-index:2147483647;left:50%;bottom:28px;transform:translateX(-50%);' +
    'background:rgba(13,16,30,.94);color:#eef0f8;border:1px solid rgba(139,92,246,.55);border-radius:8px;' +
    'padding:8px 16px;font:12px/1.5 -apple-system,PingFang SC,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.4);';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), ms);
  return el;
}

const fakeApi = {
  id: 'com.cdp-enhancer.element-picker',
  caps: ['page.dom', 'page.css', 'ui.menu', 'shortcut', 'storage'],
  log: (...args) => console.log('[preview]', ...args),
  onUnload: () => {},
  theme: fakeTheme,
  dom: {
    query: (s) => document.querySelector(s),
    queryAll: (s) => Array.from(document.querySelectorAll(s)),
    create(tag, css, parent) {
      const el = document.createElement(tag);
      if (css) el.style.cssText = css;
      (parent || document.body).appendChild(el);
      return el;
    },
    style(el, css) {
      el.style.cssText += ';' + css;
      return el;
    },
  },
  ui: {
    // 功能页直接挂进模拟面板容器
    feature(spec) {
      spec.mount(root);
      return () => {};
    },
    open: () => true,
    toast: fakeToast,
    quickAction(spec) {
      console.log('[preview] quickAction:', spec.title, spec.badge ? `(badge ${spec.badge})` : '');
      return () => {};
    },
  },
  shortcut: {
    register(combo, handler) {
      console.log('[preview] shortcut:', combo);
      window.__previewShortcuts = { ...(window.__previewShortcuts || {}), [combo]: handler };
      return () => {};
    },
    unregister(combo) {
      delete (window.__previewShortcuts || {})[combo];
      return true;
    },
    list: () => Object.keys(window.__previewShortcuts || {}).map((combo) => ({ combo })),
  },
  css: {
    inject(cssText, opts) {
      const el = document.createElement('style');
      el.setAttribute('data-preview-css', opts?.id || 'main');
      el.textContent = cssText == null ? '' : String(cssText);
      document.head.appendChild(el);
      return {
        id: opts?.id || 'main',
        update(css) {
          el.textContent = css == null ? '' : String(css);
        },
        remove() {
          el.remove();
        },
      };
    },
    list: () => Array.from(document.querySelectorAll('[data-preview-css]')).map((el) => ({ id: el.getAttribute('data-preview-css'), pluginId: fakeApi.id })),
  },
  storage: fakeStorage,
};
window.__CDE_CONFIG__ = { appId: 'preview-demo', apiBase: 'http://127.0.0.1:0', token: '' };

mountPage(page, fakeApi, { id: 'main', title: '元素检查', icon: 'mouse-pointer', order: 10 });

/* ------------------------------ 演示编排 ------------------------------ */

if (params.get('pick') === '1') {
  const svc = getService(fakeApi);
  const target = document.querySelector('[data-testid="save-draft"]');
  const card = document.getElementById('demo-card');
  svc.startPicking();
  // 悬停高亮：真实派发 mousemove，服务端 rAF 捕获后画盒模型四层 + 标签
  if (target) target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 8, clientY: 8 }));
  // 钉住示例卡片（面板出现完整信息），高亮层保留钉住描边
  if (card) svc.pinElement(card);
  if (params.get('outline') === '1' && card) svc.toggleChildOutline(true);
  // 演示一条已改样式：标题颜色改紫并记入覆盖
  const title = document.querySelector('.sample h2');
  if (title) {
    svc.pinElement(title);
    svc.applyStyle('color', '#a78bfa');
    svc.pinElement(card);
  }
}

// ?debug=1：headless 截图排查探针 —— 把令牌解析结果写进 title（dump-dom 可读）
if (params.get('debug') === '1') {
  setTimeout(() => {
    const panel = document.getElementById('panel-sim');
    const cs = getComputedStyle(panel);
    const rootEl = document.querySelector('.ep-root');
    document.title = [
      'debug',
      `theme=${panel.getAttribute('data-cde-theme')}`,
      `glass=${cs.getPropertyValue('--cde-glass').trim()}`,
      `text=${rootEl ? getComputedStyle(rootEl).color : 'n/a'}`,
      `sheets=${document.styleSheets.length}`,
      `adopted=${document.adoptedStyleSheets ? document.adoptedStyleSheets.length : 'x'}`,
    ].join(' | ');
  }, 400);
}
