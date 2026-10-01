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
  dom?: DomApi;
  ui?: Partial<UiPanelApi> & Partial<UiMenuApi>;
  storage?: StorageApi;
  net?: NetApi;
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
