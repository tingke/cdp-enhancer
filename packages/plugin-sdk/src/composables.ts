import { inject, onMounted, onUnmounted, ref, watch, type Ref } from 'vue';
import { API_KEY } from './runtime';
import type { CssHandle, PageContext } from './types';

/** 功能页组件内取能力上下文（等价旧 this.$api，另带 call） */
export function useApi(): PageContext {
  const ctx = inject<PageContext | null>(API_KEY, null);
  if (!ctx) throw new Error('useApi 只能在插件功能页组件内使用（app 必须由 SDK mountPage 创建）');
  return ctx;
}

/** 等价旧 this.$call：useCall()('/state') / ('/x', 'POST', body) */
export function useCall() {
  return useApi().call;
}

/** 插件私有存储的响应式视图：初始化拉一次，变更写穿透（deep） */
export function useStorage<T>(key: string, initial: T): Ref<T> {
  const api = useApi().api;
  if (!api.storage) throw new Error('useStorage 需要在 manifest 声明 "storage" capability');
  const r = ref<T>(initial) as Ref<T>;
  api.storage
    .get(key)
    .then((v) => {
      if (v !== null && v !== undefined) r.value = v as T;
    })
    .catch(() => {});
  watch(
    r,
    (v) => {
      api.storage!.set(key, v).catch(() => {});
    },
    { deep: true },
  );
  return r;
}

/** 定时器随组件卸载自动清理 */
export function useInterval(fn: () => void, ms: number): void {
  const t = setInterval(fn, ms);
  onUnmounted(() => clearInterval(t));
}

/**
 * 组合键随组件生命周期注册 / 注销（v4 F1）。
 * 组合键已被占用时 register 会 throw —— 这里降级为 warn + toast，不打断功能页挂载。
 * 需要 manifest 声明 "shortcut" capability。
 */
export function useShortcut(combo: string, handler: (e: KeyboardEvent) => void): void {
  const api = useApi().api;
  if (!api.shortcut) throw new Error('useShortcut 需要在 manifest 声明 "shortcut" capability');
  onMounted(() => {
    try {
      api.shortcut!.register(combo, handler);
    } catch (e) {
      console.warn(`[cde:${api.id}] 注册快捷键 ${combo} 失败:`, e);
      api.ui?.toast?.(`快捷键 ${combo} 已被占用`);
    }
  });
  // register 的注销函数已在宿主侧登记 onUnload，这里按 combo 注销是幂等的（返回 false 而已）
  onUnmounted(() => {
    try {
      api.shortcut!.unregister(combo);
    } catch {
      /* 忽略 */
    }
  });
}

/**
 * 页面 CSS 随组件生命周期注入 / 移除（v4 F2）。
 * 传 Ref 时值变化即 update（热改样式不重挂）；返回句柄 Ref（挂载前为 null）。
 * 需要 manifest 声明 "page.css" capability。
 */
export function useCss(css: Ref<string> | string, id?: string): Ref<CssHandle | null> {
  const api = useApi().api;
  if (!api.css) throw new Error('useCss 需要在 manifest 声明 "page.css" capability');
  const handle = ref<CssHandle | null>(null);
  onMounted(() => {
    handle.value = api.css!.inject(typeof css === 'string' ? css : css.value, id ? { id } : undefined);
  });
  if (typeof css !== 'string') {
    watch(css, (v) => {
      handle.value?.update(v);
    });
  }
  onUnmounted(() => {
    handle.value?.remove();
    handle.value = null;
  });
  return handle;
}
