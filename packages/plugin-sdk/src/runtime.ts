import { createApp, type App } from 'vue';
import { cssRegistry } from './css';
import type { PageApi, PageContext, PageDescriptor, PluginFeatureMeta } from './types';

/** app.provide/inject 的键（字符串键：避免跨模块 symbol 身份问题） */
export const API_KEY = 'cdp:plugin-api';

/** 等价旧 this.$call：调本插件控制面路由 */
export function makeCall(api: PageApi) {
  return function call<T = any>(p: string, method = 'GET', body?: unknown): Promise<T> {
    const c = (window as any).__CDE_CONFIG__ || {};
    return fetch(`${c.apiBase}/api/plugin/${api.id}${p}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-cde-token': c.token || '' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
      .then((r) => r.json())
      .then((j: any) => {
        if (j && j.error) throw new Error(j.error);
        return j as T;
      });
  };
}

function featureMeta(desc: PageDescriptor, fallback?: Partial<PluginFeatureMeta>): PluginFeatureMeta {
  const f = desc.feature ?? {};
  return {
    id: f.id ?? fallback?.id ?? 'main',
    title: f.title ?? fallback?.title ?? '插件功能',
    icon: f.icon ?? fallback?.icon ?? '',
    order: typeof f.order === 'number' ? f.order : typeof fallback?.order === 'number' ? fallback.order : 100,
  };
}

interface Mounted {
  unregister?: () => void;
  app?: App;
  sheets: CSSStyleSheet[];
  unsubCss?: () => void;
  api?: PageApi;
  fallback?: Partial<PluginFeatureMeta>;
}

/** 当前挂载实例（模块级单例：一个产物一个实例；remount 复用它） */
const current: Mounted = { sheets: [] };

/** 把登记表里的全部 CSS 合入容器所在 Shadow DOM 的 adoptedStyleSheets */
function applyCss(root: HTMLElement, m: Mounted) {
  const node = root.getRootNode() as ShadowRoot | Document;
  if (!('adoptedStyleSheets' in node)) return; // 不在 shadow 内（如独立 ui.panel 容器）时跳过
  const prev = (node.adoptedStyleSheets as CSSStyleSheet[]) ?? [];
  const stale = m.sheets.slice(); // 上一轮合入的旧 sheet：重建 m.sheets 前先缓存引用，下方统一按它过滤移除
  m.sheets = cssRegistry().entries().map(([, css]) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    return sheet;
  });
  (node as any).adoptedStyleSheets = [...prev.filter((s) => !stale.includes(s)), ...m.sheets];
}

/**
 * 由页面 loader 调用：mod.mountPage(mod.default, makeApi(p), manifest.feature)。
 * 注册功能页 → mount 时 createApp + provide api + 样式合入 shadow。
 */
export async function mountPage(
  desc: PageDescriptor,
  api: PageApi,
  fallbackFeature?: Partial<PluginFeatureMeta>,
): Promise<void> {
  if (!api?.ui?.feature) {
    throw new Error('注册功能页需要在 manifest.requires.capabilities 声明 "ui.menu"');
  }
  unmountPage(); // remount / 重复挂载先卸旧

  current.api = api;
  current.fallback = fallbackFeature;

  const ctx: PageContext = { api, call: makeCall(api) };
  const meta = featureMeta(desc, fallbackFeature);

  current.unregister = api.ui.feature({
    ...meta,
    mount(root: HTMLElement) {
      const app = createApp(desc.component);
      app.provide(API_KEY, ctx);
      app.mount(root);
      current.app = app;
      applyCss(root, current);
      // 样式热更新：css 登记表变化时重刷 adoptedStyleSheets（无需重挂组件）
      current.unsubCss = cssRegistry().subscribe(() => {
        if (current.app) applyCss(root, current);
      });
    },
    unmount() {
      current.unsubCss?.();
      current.unsubCss = undefined;
      try {
        current.app?.unmount();
      } catch {
        /* 忽略 */
      }
      current.app = undefined;
    },
  });

  desc.setup?.(ctx);
}

export function unmountPage(): void {
  current.unregister?.();
  current.unregister = undefined;
}

/** HMR 入口：import.meta.hot.accept((m) => m && remount(m.default)) */
export async function remount(next?: PageDescriptor): Promise<void> {
  if (!next || !current.api) return;
  await mountPage(next, current.api, current.fallback);
}
