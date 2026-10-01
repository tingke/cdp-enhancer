import { inject, onUnmounted, ref, watch, type Ref } from 'vue';
import { API_KEY } from './runtime';
import type { PageContext } from './types';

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
