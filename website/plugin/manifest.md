---
title: manifest 参考
---

# manifest 参考

manifest.json 是插件与宿主之间的契约:宿主据此校验合法性、决定注入到哪些应用、授予哪些 API。校验逻辑在 `apps/desktop/src/main/plugin-host.js`。

## 完整字段表

| 字段 | 类型 | 必需 | 默认 | 说明 |
|---|---|---|---|---|
| `id` | `string` | ✅ | — | 反域名格式(如 `com.example.my-plugin`)，也是存储、路由前缀的命名空间 |
| `name` | `string` | ✅ | — | 显示名 |
| `version` | `string` | ✅ | — | 语义化版本 |
| `description` | `string` | 建议 | — | 一句话描述(控制台插件列表展示) |
| `author` | `string` | 建议 | — | 作者 |
| `apiVersion` | `number` | ✅ | — | **必须是 `1`**，否则装载失败 |
| `requires.minAppVersion` | `string` | — | — | 宿主最低版本要求 |
| `requires.capabilities` | `string[]` | — | `[]` | 能力声明，决定 `api` 上有哪些字段(见下) |
| `match` | `object` | — | `{}` | `{ bundleId, name, host }`,OR 语义、宽松子串匹配，**空对象 = 所有增强目标** |
| `scope` | `"main" \| "all"` | — | `"main"` | `main` 只在主视图跑；`all` 每个 view 都跑(标签条这类辅助 view 也会跑，慎用) |
| `world` | `"isolated" \| "main"` | — | `"isolated"` | 隔离世界共享 DOM 看不到页面 JS 变量；主世界可读写页面自身 JS 变量(高风险) |
| `confirmMainWorld` | `boolean` | — | `false` | `world: "main"` 时必须同时为 `true`，双重确认 |
| `feature` | `object` | — | — | 功能面板分页签:`{ id, title, icon, order }`;`order` 越小越靠前，`id` 会带插件前缀避免跨插件撞车 |
| `entry.page` | `string` | — | — | 页面入口，**只支持 `src/page.ts` 或 `src/page.js`**；文件必须存在 |
| `entry.main` | `string` | — | — | Node 侧入口(如 `main.js`)；文件必须存在 |

::: warning 已废弃
`entry.html` 已不支持 —— `src/page.*` 已含模板与样式，声明了会直接报装载错误。
:::

## match 的匹配语义

`#matchesApp` 的规则(plugin-host.js):

- 三个子字段 `bundleId` / `name` / `host` 是 **OR** 关系，任一命中即注入
- 命中判定是**宽松子串匹配**(不分大小写):`"bundleId": "obsidian"` 能命中 `md.obsidian`
- `host` 对页面 URL 的 host 做匹配，适合「按目标应用里打开的站点」过滤
- **空对象(默认)对任意应用都注入** —— 向后兼容的语义；做「只针对某应用」的插件时记得写 match

## capabilities 决定 API 形状

| capability | 提供 |
|---|---|
| `page.dom` | `api.dom.query / queryAll / create / style` |
| `ui.panel` | `api.ui.panel({title,top,left}) → {el, close}`、`api.ui.toast(msg, ms)` |
| `ui.menu` | `api.ui.feature({id,title,icon,order,mount,unmount})`、`api.ui.open(id?)` |
| `storage` | `api.storage.get/set` |
| `net` | `api.net.fetch` |
| `page.main` | 主世界执行(需 `world: "main"` + `confirmMainWorld: true`) |

不依赖 capability、所有插件都有:`api.log(...)`、`api.onUnload(fn)`。

## 一个可直接抄的例子

```json
{
  "id": "com.example.my-plugin",
  "name": "我的插件",
  "version": "0.1.0",
  "apiVersion": 1,
  "requires": { "capabilities": ["page.dom", "ui.menu"] },
  "scope": "main",
  "world": "isolated",
  "feature": { "id": "main", "title": "我的插件", "icon": "✦", "order": 100 },
  "entry": { "page": "src/page.ts" }
}
```

改完 manifest 后跑一次 `pnpm plugin:build`(或重启宿主让它重扫)即可生效；目录变更本身也会触发热重载。
