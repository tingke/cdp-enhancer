import type { Component } from 'vue';

/** 功能页在面板里的元信息（最终分页签） */
export interface PluginFeatureMeta {
  id: string;
  title: string;
  icon: string;
  order: number;
}

/** definePage / manifest.feature 里的可选形态 */
export interface ManifestFeatureInput {
  id?: string;
  title?: string;
  icon?: string;
  order?: number;
}

export interface DomApi {
  query(s: string): HTMLElement | null;
  queryAll(s: string): HTMLElement[];
  create(tag: string, css?: string, parent?: HTMLElement): HTMLElement;
  style(el: HTMLElement, css: string): HTMLElement;
}

export interface PanelHandle {
  el: HTMLElement;
  close(): void;
}

export interface UiPanelApi {
  panel(opts?: { title?: string; top?: number; left?: number }): PanelHandle;
  toast(msg: string, ms?: number): HTMLElement;
}

export interface FeatureSpec {
  id?: string;
  title?: string;
  icon?: string;
  order?: number;
  mount(root: HTMLElement): void;
  unmount?(): void;
}

export interface UiMenuApi {
  feature(spec: FeatureSpec): () => void;
  open(id?: string): boolean;
  /** 面板首页「快捷操作」网格（v4 F3）；返回注销函数 */
  quickAction(spec: QuickActionSpec): () => void;
}

/** api.ui.quickAction 的入参（pluginId/pluginName 由宿主自动带上） */
export interface QuickActionSpec {
  id: string;
  title: string;
  icon?: string;
  run: () => void;
  badge?: string;
  order?: number;
}

/** api.shortcut.list() / 注册表 shortcuts 的公开形态（剥掉 handler） */
export interface ShortcutRecord {
  combo: string;
  pluginId: string;
  pluginName?: string;
  title?: string;
}

/** cap 'shortcut'：组合键注册（v4 F1）；冲突时 register 直接 throw */
export interface ShortcutApi {
  register(combo: string, handler: (e: KeyboardEvent) => void): () => void;
  unregister(combo: string): boolean;
  list(): ShortcutRecord[];
}

/** api.css.inject 返回的样式句柄（同 id 再 inject = 替换内容并返回新句柄） */
export interface CssHandle {
  id: string;
  update(cssText: string): void;
  remove(): void;
}

/** cap 'page.css'：往宿主 <head> 注入 <style data-cde-plugin-css>（v4 F2） */
export interface CssApi {
  inject(cssText: string, opts?: { id?: string }): CssHandle;
  list(): Array<{ id: string; pluginId: string }>;
}

/** 主题：所有 page 插件可读，无需 capability（v4 D3） */
export interface ThemeSnapshot {
  mode: 'auto' | 'dark' | 'light';
  resolved: 'dark' | 'light';
  accent: string;
}

export interface ThemeApi {
  readonly mode: ThemeSnapshot['mode'];
  readonly resolved: ThemeSnapshot['resolved'];
  readonly accent: string;
  onChange(cb: (theme: ThemeSnapshot) => void): () => void;
}

export interface StorageApi {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<{ ok: boolean }>;
}

export interface NetApi {
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/**
 * 页面侧能力对象（loader 传入 mountPage）。
 * 除 id/caps/log/onUnload 外全部可选 —— 由 manifest.requires.capabilities 决定是否存在，
 * 未声明 capability 的字段根本不会有，尽早暴露问题而不是运行一半报权限错。
 * （旧链路的 api.vue / api.html 已随 legacy 删除；Vue 实例由构建期 vue-shim 转发，不经 api 暴露。）
 */
export interface PageApi {
  readonly id: string;
  readonly caps: readonly string[];
  log(...args: unknown[]): void;
  onUnload(fn: () => void): void;
  /** 必有：所有 page 插件可读，无需 capability */
  theme: ThemeApi;
  dom?: DomApi;
  ui?: Partial<UiPanelApi> & Partial<UiMenuApi>;
  storage?: StorageApi;
  net?: NetApi;
  shortcut?: ShortcutApi;
  css?: CssApi;
}

/** definePage 的 setup(ctx) 拿到的上下文：api + 便捷调用 */
export interface PageContext {
  api: PageApi;
  /** 调本插件的控制面路由（自动带 apiBase/token/插件 id 前缀），等价旧 this.$call */
  call<T = any>(path: string, method?: string, body?: unknown): Promise<T>;
}

/** 插件入口 export default 的描述符 */
export interface PageDescriptor {
  /** 覆盖 manifest.feature；缺省用 manifest.feature */
  feature?: ManifestFeatureInput;
  component: Component;
  setup?(ctx: PageContext): void;
}
