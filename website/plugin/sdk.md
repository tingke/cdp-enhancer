---
title: SDK 参考
---

# SDK 参考

插件 SDK 的包名是 `@cdp-enhancer/plugin-sdk`(源码在 `packages/plugin-sdk/`)，页面侧与 Node 侧各有一套接口。

## 页面侧:组合式函数

在 `<script setup>` 中调用，底层从 PageContext 取值:

```ts
import { useApi, useCall, useStorage } from '@cdp-enhancer/plugin-sdk';
```

| 函数 | 返回 | 说明 |
|---|---|---|
| `useApi()` | `api` 对象 | 形状由 manifest 的 `requires.capabilities` 决定；`api.log` / `api.onUnload` 全员可用 |
| `useCall()` | `(path, body?) => Promise` | 调用本插件在控制面注册的路由(即 main.js 里的 `registerRoute`)，自动带 apiBase / token / 插件 id 前缀 |
| `useStorage(key, initial)` | 响应式视图 | 插件私有存储的响应式代理，需声明 `storage` 能力；写回走宿主侧 JSON 文件 |

## 页面侧:definePage

```ts
import { definePage, remount } from '@cdp-enhancer/plugin-sdk';

export default definePage({
  component: App,        // Vue 3 组件(<script setup>)
  // feature 可省略(用 manifest.feature)；在此覆盖可改 title / icon / order
});
```

组件生命周期:分页签被激活时挂载、切走时 unmount；页面重注入时整个注册表一次丢弃。`remount(next)` 供 HMR 的 `import.meta.hot.accept` 回调使用(骨架已生成，一般不用手写)。

### Vue 由谁提供

Vue 实例由 overlay 经 `window.__CDE_VUE__` 暴露(完整版，含运行时模板编译器)，插件构建时 `vue` 依赖被替换为 vue-shim 转发共享，**不会**打进第二份 Vue —— 插件源码里照常 `import { ref } from 'vue'` 即可。

### 样式隔离

插件 UI 挂在浮层的**封闭 Shadow DOM** 里，天然与页面样式隔离；构建管线会把 `<style scoped>` 编译产物登记进 Shadow DOM(`applyCss` 支持热更新)。不需要 `all:initial` 那套防御性 CSS。

## Node 侧:activate(ctx)

`main.js` 导出 `activate(ctx)`(可 async)，宿主 `import(...)` 后调用:

```js
export async function activate(ctx) {
  ctx.log('插件已启动');
  ctx.registerRoute('POST', '/list', async ({ body }) => ({ items: [] }));
  ctx.onUnload(() => { /* 关连接、停定时器 */ });
}
```

| 成员 | 说明 |
|---|---|
| `ctx.pluginId` | 当前插件 id |
| `ctx.log(...a)` | 打日志(自动带 `[插件id]` 前缀) |
| `ctx.getSessions()` | 活动会话列表(`appId / name / port` 等)；可据此对每个 page target 自建 CDP WebSocket 连接(CDP 允许同一 target 多连接，域启用按连接隔离，与注入器互不干扰) |
| `ctx.registerRoute(method, path, handler)` | 控制面注册自定义路由，页面侧用 `useCall()` 调；handler 签名 `async ({ req, res, url, body })`，返回值包成 `{ ok: true, ...result }`，抛错即 500；鉴权沿用控制面全局 token |
| `ctx.storage.get(key)` / `ctx.storage.set(key, value)` | 插件私有 JSON，宿主侧落盘(`plugin-data/<id>.json`) |
| `ctx.onUnload(fn)` | 清理钩子；目录重载、停用、宿主退出时依次执行 |

::: tip 路由路径自动加前缀
页面侧 `useCall('/list')` 实际命中的是控制面上 `/api/plugins/<id>/list` 这条注册路由 —— 插件之间不会互相覆盖，token 由 SDK 自动携带。
:::

## main 侧与 page 侧怎么分工

经验法则:**能放 page 侧的放 page 侧**(有 UI、有 HMR)，只有页面世界干不了的才放 main 侧:

- 需要直连 CDP 观测网络 / 性能 → main 侧自建连接(参考 net-monitor)
- 需要请求外部 API 而目标页面 CSP 拦上行 → main 侧代理(main 侧无页面 CSP 约束)
- 需要定时器长期后台跑 → main 侧(`onUnload` 清理)
- 其余 DOM 操作、面板 UI、toast → page 侧
