---
title: SDK 参考
---

# SDK 参考

插件 SDK 的包名是 `@cdp-enhancer/plugin-sdk`（源码在 `packages/plugin-sdk/`，类型以 `src/types.ts` 为准），
页面侧与 Node 侧各有一套接口。

## 页面侧：definePage

```ts
// 文件：src/page.ts（骨架生成）
import { definePage, remount } from '@cdp-enhancer/plugin-sdk';
import App from './App.vue';

export default definePage({
  component: App,               // Vue 3 组件（<script setup>），必需
  // feature 可省略（用 manifest.feature）；在此覆盖可改 id / title / icon / order
  // setup?(ctx) 可选：注入时执行一次（早于任何挂载），适合服务级初始化
});

if (import.meta.hot) {
  import.meta.hot.accept((m) => {
    if (m) remount(m.default);   // HMR 入口，骨架已生成
  });
}
```

生命周期：模块在载荷注入时执行（`setup` 同步跑一次）；功能页组件在分页签激活时挂载、切走时 unmount；
页面重注入时整个注册表一次丢弃。

## 页面侧：PageApi 全字段

`PageApi` 除 `id / caps / log / onUnload / theme` 外全部可选 —— 由 manifest 的
`requires.capabilities` 决定是否存在（未声明的字段**根本不会有**，尽早暴露问题）：

| 字段 | 签名 | capability |
|---|---|---|
| `id` / `caps` | `string` / `readonly string[]` | — |
| `log(...args)` | 控制台输出，自动带 `[cde:<插件id>]` 前缀 | — |
| `onUnload(fn)` | 注册清理钩子（重注入 / 卸载时依次执行） | — |
| `theme` | `{ mode, resolved, accent, onChange(cb) → 退订 }`；**所有插件可读** | — |
| `dom` | `query(s)` / `queryAll(s)` / `create(tag, css?, parent?)` / `style(el, css)` | `page.dom` |
| `css` | `inject(cssText, { id? }) → { id, update(css), remove() }`（默认 id `'main'`，同 id 再 inject = 替换）；`list()` 仅本插件 | `page.css` |
| `ui.panel` | `panel(opts?) → { el, close }`（宿主页面上的独立浮层）；`toast(msg, ms?)` | `ui.panel` |
| `ui.feature` | `feature({ id?, title?, icon?, order?, mount(root), unmount? }) → 注销函数`（低层注册，`definePage` 已代办） | `ui.menu` |
| `ui.open` | `open(id?) → boolean` 打开面板并定位到某功能页 | `ui.menu` |
| `ui.quickAction` | `quickAction({ id, title, icon?, run, badge?, order? }) → 注销函数`（面板首页网格；同 id 替换） | `ui.menu` |
| `shortcut` | `register(combo, handler(e)) → 注销`（冲突 **throw** `'快捷键已占用: <combo>'`，且已自动登记 onUnload）；`unregister(combo) → boolean`；`list()` 全量快照（剥 handler） | `shortcut` |
| `storage` | `get(key) → Promise<unknown>` / `set(key, value) → Promise<{ok}>`（宿主侧 `plugin-data/<id>.json`） | `storage` |
| `net` | `fetch(url, init?)` | `net` |

组合键规范化容错很宽：`'⌘⇧E'`、`'Mod+Shift+E'`、`'ctrl + shift + p'` 都合法（`Mod` 在 mac = ⌘、其他平台 = Ctrl）；
非法输入（空 / 纯修饰键 / 双键名 / F25+）注册时抛 `'无效的快捷键: <str>'`。快捷键只在宿主文档有焦点时派发。

## 页面侧：组合式函数

在 `<script setup>` 中调用（`packages/plugin-sdk/src/composables.ts`）：

```ts
import { useApi, useCall, useStorage, useInterval, useShortcut, useCss } from '@cdp-enhancer/plugin-sdk';
```

| 函数 | 说明 |
|---|---|
| `useApi()` | 取 `{ api, call }`（PageContext）；只能在 SDK 挂载的功能页组件内用，否则 throw |
| `useCall()` | `(path, method?, body?) → Promise`，调本插件的控制面路由（自动带 apiBase / token / 插件 id 前缀） |
| `useStorage(key, initial)` | 插件私有存储的响应式 `Ref`：初始化拉一次，变更 deep watch 写穿透；需 `storage` |
| `useInterval(fn, ms)` | `setInterval` 随组件卸载自动清理 |
| `useShortcut(combo, handler)` | 随组件挂载注册 / 卸载注销；冲突降级为 warn + toast，不打断挂载；需 `shortcut` |
| `useCss(css, id?)` | 随组件挂载注入 / 卸载移除；传 `Ref` 时值变化即 `update`（热改样式不重挂）；返回句柄 `Ref`；需 `page.css` |

### Vue 由谁提供

Vue 实例由 overlay 经 `window.__CDE_VUE__` 暴露（完整版，含运行时模板编译器），插件构建时 `vue` 依赖被
替换为 vue-shim 转发共享，**不会**打进第二份 Vue —— 插件源码里照常 `import { ref } from 'vue'`。

### 样式隔离

插件 UI 挂在浮层的**封闭 Shadow DOM** 里；构建管线把 `<style scoped>` 编译产物登记进 CSS 登记表
（`cssRegistry`），挂载时合入 shadow 的 adoptedStyleSheets，热更新时只重刷样式不重挂组件。
不需要 `all:initial` 那套防御性 CSS；颜色规范见 [design 页](/plugin/design)。

## Node 侧：activate(ctx)

`main.js` 导出 `activate(ctx)`（可 async），宿主 `import(...)` 后调用；缺失或不是函数则启动失败并记日志：

```js
// 文件：main.js
export async function activate(ctx) {
  ctx.log('插件已启动');
  ctx.registerRoute('GET', `/api/plugin/${ctx.pluginId}/state`, () => ({ items: [] }));
  ctx.onUnload(() => { /* 关连接、停定时器 */ });
}
```

| 成员 | 说明 |
|---|---|
| `ctx.pluginId` | 当前插件 id |
| `ctx.log(...a)` | 打日志（自动带 `[<插件id>]` 前缀） |
| `ctx.getSessions()` | 活动会话列表（`appId / name / port` 等），对账循环的数据源 |
| `ctx.controlPlane` | 控制面实例（读 `port` 识别自流量等） |
| `ctx.registerRoute(method, path, handler)` | 控制面注册路由。**path 必须带全前缀 `/api/plugin/<插件id>/...`**（与页面侧 `useCall` 拼出的地址严格一致）；handler 签名 `async ({ req, res, url, body }) => 任意可序列化结果`，返回值包成 `{ ok: true, ...result }`，抛错即 500；鉴权沿用控制面全局 token |
| `ctx.storage.get(key)` / `set(key, value)` | 插件私有 JSON（同步读写 `plugin-data/<id>.json`） |
| `ctx.onUnload(fn)` | 清理钩子；目录重载、停用、宿主退出时依次执行 |
| `ctx.cdp(appId)` | **仅声明 `cdp` capability 后存在**；live CDP 句柄，用法与语义见 [CDP 插件指南](/plugin/cdp) |

::: tip 路由路径与 useCall 的对应关系
页面侧 `useCall('/state')` 实际请求 `${apiBase}/api/plugin/<插件id>/state` —— 所以 main 侧注册时写的
path 要一字不差含前缀（net-monitor 里是 `` const PREFIX = `/api/plugin/${PLUGIN_ID}` `` 再拼子路径）。
插件之间不会互相覆盖路由，token 由 SDK 自动携带。
:::

## ctx.cdp 十行速览

```js
const handle = ctx.cdp(appId);                 // 无会话 → null
const off = handle.onTargets(() => resync());  // 仅 target 增减时回调
for (const t of handle.targets()) {            // SPA 改 url/title 需轮询 targets()
  const th = await handle.attach(t.id);        // 不存在 → throw（预期，下轮重试）
  th.on('Network.requestWillBeSent', log);
  await th.send('Network.enable', {}, 8000);   // 走框架 inactive 重试层
  th.close();                                  // 复用连接=只退订；自建=真关
}
off();
```

完整语义（attach 抛错 = 预期、onTargets 仅增减、close 按归属分流、Fetch 单监听者原则）见[CDP 插件指南](/plugin/cdp)。

## main 侧与 page 侧怎么分工

经验法则：**能放 page 侧的放 page 侧**（有 UI、有 HMR），只有页面世界干不了的才放 main 侧：
CDP 观测 / 改包 → main；CSP 拦上行的外部请求 → main 代理；长期定时 → main；其余全在 page。
详细分工表见[开发指南](/plugin/develop#page-与-main-怎么分工)。
