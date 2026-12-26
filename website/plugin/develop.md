---
title: 开发指南
---

# 插件开发指南

> 10 分钟的最小闭环见[上手教程](/plugin/getting-started)；本文讲清「插件在宿主里到底怎么活」——
> 生命周期、两个隔离边界、page 与 main 的分工、调试手段。字段级细节见 [manifest](/plugin/manifest) 与 [SDK](/plugin/sdk)。

## 生命周期

从「以增强模式打开」那一刻起，一条链路上发生这些事（实现：`apps/desktop/src/main/plugin-host.js` 与 `packages/plugin-sdk/`）：

```mermaid
sequenceDiagram
  participant H as 宿主（Node 主进程）
  participant P as 页面（隔离世界）
  participant M as main.js（Node 侧）
  H->>H: 目录扫描 + manifest 校验（fail-fast 收集 errors）
  H->>M: import(main.js) → activate(ctx)
  H->>P: 组装载荷：序言建注册表 __CDE_UI__ → 注入
  P->>P: 浮层建树、挂载面板
  P->>P: 动态 import(page.mjs) → mountPage → 注册功能页
  Note over P: 用户点开分页签 → createApp 挂载 App.vue<br/>切走 → unmount
  H->>H: 目录变更 watch（500ms 防抖）→ reload()
  H->>P: 重注入 = 清理表达式 nuke() 整体丢弃（注册表、样式、全局）
  H->>M: emitUnload() 依次执行 onUnload 钩子
```

关键语义：

- **插件模块在载荷注入时执行一次**（`runModule` 动态 `import` + `?t=` 时间戳 bust 缓存），
  `definePage` 的 `setup(ctx)` 也在这时跑 —— 服务级初始化（如元素检查的覆盖重放轮询）放这里，
  生命周期从注入起算，不依赖面板页是否打开。
- **功能页组件是懒挂载的**：分页签激活时 `createApp(App).mount(root)`，切走即 `unmount`；
  `onMounted` / `onUnmounted` 跟随页签而不是注入。
- **重注入 = 整体丢弃**：页面刷新、导航、插件目录变更、启停插件都会触发重新组装载荷；
  载荷顶部的 `nuke()` 删掉上一轮的所有 DOM 节点、`[data-cde-plugin-css]` 样式、
  `window.__CDE_UI__` 注册表与守卫变量。所以**不要依赖模块级状态跨注入存活**（dev HMR 的
  `remount` 会复用当前实例，但那是同一次注入内的行为）。
- **main 侧独立于页面**：`activate(ctx)` 在宿主 Node 进程里跑，面板切页 / 重注入不影响它；
  卸载（停用、删除、目录重载）时 `ctx.onUnload` 的钩子依次执行。

## 两个隔离边界

**隔离世界（isolated world）**：page 侧代码默认跑在 `Page.createIsolatedWorld` 建出的隔离世界 ——
共享 DOM，但看不到页面自身的 JS 变量；反过来 `window.__CDE_UI__` / `__CDE_CONFIG__` 这些框架全局
对页面也不可见。要读写页面 JS 状态需要 `world: "main"` + `confirmMainWorld: true` + 运行时用户授权
（双闸门，见 [manifest 参考](/plugin/manifest#主世界插件的双闸门)）。

**封闭 Shadow DOM**：功能页容器在浮层的封闭 shadow root 里（`attachShadow({ mode: 'closed' })`）。
后果三条：

1. 插件 UI 与页面样式天然互不干扰 —— `<style scoped>` 由 SDK 合入 shadow 的 adoptedStyleSheets；
2. `document.querySelector` 摸不到面板内的节点 —— 需要区分「事件来自面板还是页面」时，
   用 `composedPath()` 查 `.cde-root`（元素检查的 `fromOverlay()` 就是这么做的）；
3. 面板内的自定义元素 / 事件不外泄，但注意 **`api.css.inject` 写的是宿主 `<head>`**，
   看不到面板的 `--cde-*` 令牌 —— 见 [design 页](/plugin/design#深浅主题注意事项)。

## page 与 main 怎么分工

经验法则：**能放 page 侧的放 page 侧**（有 UI、有 HMR），只有页面世界干不了的才放 main：

| 需求 | 放哪 | 原因 |
|---|---|---|
| 功能页 UI、DOM 增强、toast | page | 有组件生命周期与热更新 |
| 直连 CDP 观测网络 / 驱动 Fetch 域 | main（`ctx.cdp`） | 需要稳定的 Node 侧连接与超时重试层 |
| 请求外部 API 且页面 CSP 拦上行 | main（`registerRoute` 代理） | Node 侧无页面 CSP 约束 |
| 长期后台轮询 / 定时 | main（`onUnload` 清理） | 页面切页即卸载，靠不住 |

main 侧通过 `ctx.registerRoute(method, path, handler)` 暴露数据，页面侧 `useCall()` 调用 ——
路径要带全前缀 `/api/plugin/<插件id>/...`，与 `useCall()` 拼出来的地址严格一致；鉴权沿用控制面
token，插件之间不会互相覆盖路由。

## 调试手段

### dev server（5180）：真机 HMR

```bash
pnpm plugin:dev
```

dev server 活着时宿主探活 `http://127.0.0.1:5180/__cdp-plugin-dev` 命中 → **所有 module 插件**
切到 dev 源实时编译（`dist` 产物不再使用），改 `src/**` 保存即生效（Vite HMR，组件级更新，无需重注入）；
server 一关自动回落 `dist/page.mjs`。控制台插件列表的 `DEV / BUILT / STALE` 徽标标示当前来源。
dev server 起来时会顺带 POST `/api/plugins/reload` 通知在跑的宿主立即切源。

注意：dev 模式下 devtools 覆盖层与多插件的 CSS 登记键会被工具链按插件 id 改写
（`packages/plugin-toolkit/src/vite-plugin.js` 的 `cdp-plugin-css-dev-key` transform），
排查「样式互相覆盖」时先确认 dev/prod 各自的键。

### vue-devtools

dev server 内置 vite-plugin-vue-devtools v7 —— 它的 `appendTo` 能把 devtools 注进**非 HTML 入口**
（插件入口是 `src/page.ts` 模块，没有 .html 宿主页），组件树 / 状态 / 路由直接在面板里查。

### 浏览器里预览（preview.html）

不起 Electron 也能调 UI：给插件加 `preview.html` + `preview.js`，做一个 fakeApi 喂给 SDK 的
`mountPage`。两个内置插件是现成模板：

- [元素检查的 preview.js](https://github.com/tingke/cdp-enhancer/blob/main/apps/desktop/plugins/com.cdp-enhancer.element-picker/preview.js)：fakeApi 覆盖 `theme / dom / ui / shortcut / css / storage`（localStorage 落底），
  高亮层的 `css.inject / dom.create` 用真实现 —— 拾取演示真实画在示例 DOM 上；`?theme=light`、`?pick=1` 参数编排演示。
- [网络监听的 preview.js](https://github.com/tingke/cdp-enhancer/blob/main/apps/desktop/plugins/com.cdp-enhancer.net-monitor/preview.js)：打补丁 `window.fetch` 拦截自己的控制面路由返回 30 条假数据，页面侧代码零改动跑起来。

浏览器打开 `http://127.0.0.1:5180/<插件id>/preview.html`（dev server 根就是插件目录）。
net-monitor 的 preview 特意用 `?inline` 自注入 CSS 而不依赖 adoptedStyleSheets —— 因为 dev server
把全部插件的 CSS 登记进 `window.__cdpCss` 的同一个键，预览页直接用会互相覆盖。

### 控制台与断言

- 控制台「插件」页：启停、main-world 授权三态、DEV/BUILT/STALE、装载错误列表（坏插件不影响好插件）。
- `pnpm test`：全部单测（宿主装载 / 能力授权 / 生命周期、控制面与 prefs、平台层解析、插件静态服务）；也可单独跑 `pnpm test:plugin` / `test:host` / `test:platform` / `test:plugins`。
- 内置插件的测试是纯函数单测样板：`pnpm test:plugins` 会跑 `element-picker/test/selector.test.mjs` 与 `net-monitor/test/lib.test.mjs`
  （直接运行 `.ts`，需要 Node ≥ 22.18 / 推荐 24 的 type stripping）。

## 收尾核对表

- [ ] manifest `capabilities` 按**最小需要**声明；`match` 按真实作用范围写
- [ ] `onUnload` 清干净定时器、连接、注入样式（page 侧 `api.css` 已自动登记）
- [ ] 功能页在 360px 宽（面板最小宽度）与整屏两种形态下都能用，深浅主题都过眼
- [ ] `pnpm plugin:build` 通过，`dist/page.mjs` + `.build-info.json` 一并提交
- [ ] 插件测试通过（有纯函数就抽出来测，参考两个内置插件）
