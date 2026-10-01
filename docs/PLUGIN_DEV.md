# 插件开发指南

> 三条命令的闭环:`plugin:new` 生成骨架 → `plugin:dev` 真机热更新调试 → `plugin:build` 构建产物入库。
>
> 本文是仓库内的权威版本；官网文档站(见 `website/`)的「插件开发」分区与本文保持同步。

## 一个插件是什么

一个目录、一份声明、可选两段代码:

```
apps/desktop/plugins/<plugin-id>/
├── manifest.json     必需，声明式:id / capabilities / match / feature / entry
├── src/page.ts       功能页入口:definePage({ component: App })(可选，没有就是纯声明式插件)
├── src/App.vue       功能页 UI:<script setup lang="ts"> + scoped style
├── main.js           可选，跑在宿主 Node 进程
└── dist/
    ├── page.mjs           pnpm plugin:build 的产物(入库提交，prod 从这里加载)
    └── .build-info.json   构建时间戳与 hash，宿主用于 stale 判定
```

页面侧跑在目标应用的**隔离世界**(共享 DOM，看不到页面自身的 JS 变量),UI 渲染在浮层的**封闭 Shadow DOM** 里，天然与页面样式隔离。Node 侧(`main.js`)跑在宿主主进程，适合 CDP 直连、代理外部 API、定时任务这类页面世界干不了的事。

## 第 1 步:生成骨架

```bash
pnpm plugin:new -- com.example.my-plugin 我的插件
```

生成 `apps/desktop/plugins/com.example.my-plugin/`，内含 `manifest.json`、`src/page.ts`、`src/App.vue`(一个可点的 demo 按钮)。生成器实现见 `packages/plugin-toolkit/src/scaffold.mjs`。

## 第 2 步:改 manifest —— 决定「在哪跑、能干什么」

宿主按 manifest 校验并授权(`apps/desktop/src/main/plugin-host.js`)，关键字段:

| 字段 | 说明 |
|---|---|
| `id` | 反域名格式，建议 `com.<作者>.<名称>` |
| `apiVersion` | 必须是 `1` |
| `requires.capabilities` | **能力即授权**:没声明的 API 字段根本不存在。可选值见下表 |
| `match` | `{ bundleId, name, host }`,OR 语义、宽松子串匹配，任一命中即注入；**留空 `{}` = 对所有增强目标生效** |
| `scope` | `main`(默认，只在主视图跑)或 `all`(每个 view 都跑，标签条这类辅助 view 也会跑，慎用) |
| `world` | `isolated`(默认)或 `main`。用 `main` 必须同时声明 `confirmMainWorld: true`(高风险:可读写页面自身 JS 变量) |
| `feature` | 功能面板分页签的元信息:`{ id, title, icon, order }`,`order` 越小越靠前 |
| `entry` | `{ page: "src/page.ts", main: "main.js" }`，均可选；`page` 只支持 `src/page.ts` / `src/page.js`，旧的 `entry.html` 已废弃 |

能力清单:

| capability | 提供 |
|---|---|
| `page.dom` | `api.dom.query / queryAll / create / style` |
| `ui.panel` | 独立浮层:`api.ui.panel({title,top,left}) → {el,close}`、`api.ui.toast(msg,ms)` |
| `ui.menu` | 功能面板分页签:`api.ui.feature({id,title,icon,order,mount,unmount})`、`api.ui.open(id?)` |
| `storage` | `api.storage.get/set`(宿主侧 JSON 文件) |
| `net` | `api.net.fetch` |
| `page.main` | 主世界执行，可读写页面自身 JS 变量(高风险；需显式 `world: "main"` 且 `confirmMainWorld: true`) |

所有插件都有 `api.log(...)` 与 `api.onUnload(fn)`。

## 第 3 步:页面侧 —— definePage + 组合式函数

`src/page.ts` 导出页面定义，组件激活时由 SDK 挂进浮层的 Shadow DOM，切走即 unmount:

```ts
import { definePage, remount } from '@cdp-enhancer/plugin-sdk';
import App from './App.vue';

export default definePage({ component: App });

if (import.meta.hot) {
  import.meta.hot.accept((m) => {
    if (m) remount(m.default);
  });
}
```

组件内用 SDK 组合式函数取上下文:

```ts
import { useApi, useCall, useStorage } from '@cdp-enhancer/plugin-sdk';

const api = useApi();                  // PageContext.api:caps 决定上有哪些字段
const call = useCall();                // 调本插件的控制面路由(自动带 apiBase / token / 插件 id 前缀)
const todos = useStorage('todos', []); // 插件私有存储的响应式视图(需声明 storage capability)
```

注意:功能页是 Vue 3 组件(`<script setup>`)，不是注入执行的字符串函数；需要 `await` 的逻辑放组件生命周期里。Vue 实例由 overlay 经 `window.__CDE_VUE__` 暴露共享，插件构建时 `vue` 依赖被替换为 vue-shim 转发，**不会**打进第二份 Vue。

## 第 4 步(可选):Node 侧 main.js

页面隔离世界干不了的事(CDP 直连、绕 CORS、定时任务)放 `main.js`,manifest 里加:

```json
{ "entry": { "page": "src/page.ts", "main": "main.js" } }
```

入口契约是**导出 `activate(ctx)`**(异步亦可)，宿主 `import(...)` 后调用；缺失或不是函数则启动失败并记日志。ctx 提供:

| 成员 | 说明 |
|---|---|
| `pluginId` | 当前插件 id |
| `log(...a)` | 打日志(自动带 `[插件id]` 前缀) |
| `getSessions()` | 活动会话列表(`appId / name / port` 等)，据此可对每个 target 自建 CDP WebSocket 连接(与注入器那条互不干扰) |
| `registerRoute(method, path, handler)` | 在控制面注册自定义路由，供页面侧 `useCall()` 调用；handler 签名 `async ({ req, res, url, body })`，返回值包成 `{ ok: true, ...result }`，抛错即 500；鉴权沿用控制面全局 token |
| `storage.get/set(key, value)` | 插件私有 JSON(宿主侧落盘) |
| `onUnload(fn)` | 清理钩子(关连接、停定时器)，目录重载/停用时依次执行 |

参考实现:`apps/desktop/plugins/com.cdp-enhancer.net-monitor/main.js` —— 用 `getSessions()` 扫 `/json/list`，给每个 page target 建自有 CDP 连接开 Network 域收集请求，环形缓冲，页面 UI 通过 `registerRoute` 取数据。

## 第 5 步:开发与构建

```bash
pnpm plugin:dev     # dev server(127.0.0.1:5180):真机 HMR + vue-devtools
pnpm plugin:build   # 逐插件构建 dist/page.mjs(产物入库提交)
```

**dev/prod 双源加载**:页面 loader 对每个插件只是动态 `import(moduleUrl)`，模块地址由宿主组装载荷时决定 —— `plugin:dev` 活着时宿主探活 `5180/__cdp-plugin-dev` 命中，插件全部切到 dev server 实时编译(**改 `src/**` 保存即生效，无需重注入**)；不在则从控制面静态服务加载已构建的 `dist/page.mjs`。控制台插件列表用 `DEV / BUILT / STALE` 徽标标示当前来源(STALE = src 比 dist 新，重跑 `pnpm plugin:build` 即可)。

main.js 不走 dev server:目录 watch 触发宿主 reload 时带 `?t=` 时间戳重新 `import`，改完保存即可。

## 调试与验收

- **vue-devtools**:`plugin:dev` 内置(vite-plugin-vue-devtools 的 `appendTo` 把 devtools 注进非 HTML 入口)，组件树 / 状态直接在 devtools 面板里查
- **控制台**:宿主控制台的插件页可启停插件、看 DEV / BUILT / STALE 徽标与装载错误
- **管理链路断言**:`pnpm test:plugin`(装载 / 启停 / 路由 / 防穿越)
- **看渲染**:`CDE_SHOT=/tmp/console.png` 启动宿主会自动截一张控制台画面

## 收尾核对表

- [ ] manifest `capabilities` 按**最小需要**声明
- [ ] 只对真正需要的应用生效时，`match` 别留空
- [ ] `main.js` 里 `onUnload` 清干净定时器与连接
- [ ] `pnpm plugin:build` 通过，`dist/page.mjs` + `.build-info.json` 一并提交
- [ ] `pnpm test:plugin` 通过
