import type { PageDescriptor } from './types';

/** 插件入口用；运行期只是校验 + 透传，类型由它收口 */
export function definePage(d: PageDescriptor): PageDescriptor {
  if (!d || typeof d !== 'object') throw new Error('definePage 需要一个描述符对象');
  if (!d.component) throw new Error('definePage 缺少 component（import App from "./App.vue"）');
  return d;
}
