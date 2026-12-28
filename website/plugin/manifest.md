---
title: manifest 参考
---

# manifest 参考

manifest.json 是插件与宿主之间的契约：宿主据此校验合法性、决定注入到哪些应用、授予哪些 API。
校验逻辑在 `apps/desktop/src/main/plugin-host.js` 的 `#validate()`；坏插件收集进 errors 列表展示，不影响好插件装载。

## 完整字段表

| 字段 | 类型 | 必需 | 默认 | 说明 |
|---|---|---|---|---|
| `id` | `string` | ✅ | — | 反域名格式（如 `com.example.my-plugin`），匹配 `/^[a-z0-9][a-z0-9.-]*$/i`；也是存储、路由前缀的命名空间，**必须与目录名一致**（构建时校验） |
| `name` | `string` | ✅ | — | 显示名 |
| `version` | `string` | ✅ | — | 语义化版本 |
| `description` | `string` | 建议 | — | 一句话描述（控制台插件列表展示） |
| `author` | `string` | 建议 | — | 作者 |
| `apiVersion` | `number` | ✅ | — | **必须是 `1`**，否则装载失败（宿主唯一硬校验的版本字段） |
| `requires.minAppVersion` | `string` | — | — | 声明性字段：宿主目前不比对宿主版本，靠作者如实填写（用了 v4 能力就别写能兼容旧宿主的版本） |
| `requires.capabilities` | `string[]` | — | `[]` | 能力声明，决定 `api` 上有哪些字段（见下） |
| `match` | `object` | — | `{}` | `{ bundleId, name, host }`，OR 语义、宽松子串匹配，**空对象 = 所有增强目标** |
| `scope` | `"main" \| "all"` | — | `"main"` | `main` 只在主视图跑；`all` 每个 view 都跑（标签条这类辅助 view 也会跑，慎用） |
| `world` | `"isolated" \| "main"` | — | `"isolated"` | 隔离世界共享 DOM 看不到页面 JS 变量；主世界可读写页面自身 JS 变量（高风险，双闸门见下） |
| `confirmMainWorld` | `boolean` | — | `false` | `world: "main"` 时必须同时为 `true`，否则校验失败 |
| `feature` | `object` | — | — | 功能面板分页签元信息：`{ id, title, icon, order }`；`order` 越小越靠前，最终 id 带插件前缀（`<plugin-id>.<id>`）跨插件不撞车 |
| `entry.page` | `string` | — | — | 页面入口，**只支持 `src/page.ts` 或 `src/page.js`**；文件必须存在 |
| `entry.main` | `string` | — | — | Node 侧入口（如 `main.js`）；文件必须存在 |

::: warning 已废弃
`entry.html` 已不支持 —— `src/page.*` 已含模板与样式，声明了会直接报装载错误。
:::

## capabilities 决定 API 形状

| capability | 提供 | 风险 |
|---|---|---|
| `page.dom` | `api.dom.query / queryAll / create / style` | 中 |
| `page.css` | `api.css.inject / list`（`<style data-cde-plugin-css>` 挂宿主 `<head>`，重注入 / 卸载整批清理） | 中 |
| `page.main` | 主世界执行（需 `world: "main"` + `confirmMainWorld: true` **加运行时用户授权**） | 高 |
| `ui.panel` | `api.ui.panel({title,top,left}) → {el, close}`、`api.ui.toast(msg, ms)` | 低 |
| `ui.menu` | `api.ui.feature / open` + `api.ui.quickAction`（面板首页网格） | 低 |
| `shortcut` | `api.shortcut.register / unregister / list`（冲突时 register 抛错） | 低 |
| `storage` | `api.storage.get / set` | 低 |
| `net` | `api.net.fetch` | 中 |
| `cdp` | main 侧 `ctx.cdp(appId)`；**page 侧声明它不产生任何 API 字段** | 高 |
| `fs` | 已登记合法，但**尚无 API 字段与之对应**，暂勿依赖 | 高 |

不依赖 capability、所有插件都有：`api.log(...)`、`api.onUnload(fn)`、`api.theme`（主题只读视图）。

## feature.icon 的三种取值

`feature.icon`（以及 `quickAction` 的 `icon`）由 `@cdp-enhancer/ui` 的 `resolveIcon()` 解析（`packages/ui/src/icons.js`）：

1. **内置图标名**（推荐）：如 `"activity"`、`"mouse-pointer"` —— 渲染为内联 SVG，`currentColor` 随主题变色。
   全集以导出的 `ICON_NAMES` 为准（58 枚），常用：
   `home` `search` `layers` `activity` `network` `mouse-pointer` `settings` `puzzle` `zap` `terminal`
   `copy` `trash` `check` `refresh` `x` `play` `pause` `filter` `download` `upload` `eye` `alert` `info`
   `sun` `moon` `list` `grid` `sliders` `keyboard` `clock` `tag`。
2. **内联 SVG 字符串**：以 `<svg` 开头则原样使用（自己保证 24×24 viewBox、`currentColor` 描边）。
3. **其他字符串原样显示**（兼容旧插件）：不在图标表里的 `"✦"` 会当文本渲染 —— 能用但不推荐，emoji 深浅主题下观感不可控。

## match 的匹配语义

`matchesApp` 的规则（plugin-host.js）：

- 三个子字段 `bundleId` / `name` / `host` 是 **OR** 关系，任一命中即注入
- 命中判定是**宽松子串匹配**（不分大小写）：`"bundleId": "obsidian"` 能命中 `md.obsidian`
- `host` 对页面 URL 的 host 做匹配，适合「按目标应用里打开的站点」过滤
- **空对象（默认）对任意应用都注入** —— 向后兼容的语义；做「只针对某应用」的插件时记得写 match
- **只约束功能页（page 侧）注入**：Node 侧（`entry.main`）始终宿主级运行，
  需要自己在 main 里按 `ctx.getSessions()` 过滤目标应用
- 面板「功能开关」列表按当前会话的 app 过滤：不匹配的插件不会出现在别的应用面板里，
  控制台插件页则展示完整列表并标注「注入范围」

::: warning 形状校验（fail fast）
`match` 只接受 `bundleId` / `name` / `host` 三个键，值必须是非空字符串。
空值或未知键会让插件**装载失败**（错误显示在控制台插件页）——
旧版本里 `match: { bundleId: '' }` 这类写法会静默变成「永不注入」，v0.1.2 起直接拒绝。
:::

## scope：main 还是 all

Electron 的一个窗口常拆成多个 webContents，它们在 CDP 里都是独立 page target；宿主每轮同步只选一个
「最该显示浮层」的 `main` 角色。`scope: "main"`（默认）只在主视图跑；`scope: "all"` 连标签条这类
几十像素高的辅助 view 也会跑 —— 那种地方渲染出来的东西基本会被裁掉，除非功能明确需要（如全局样式注入），否则别用。

## 主世界插件的双闸门

`world: "main"` 要过两道门才真正进注入载荷：

```text
manifest（静态闸门）                    运行时授权（真门禁）
world: "main"                           appSupport/plugin-grants.json
+ confirmMainWorld: true      ──要求──→  mainWorld.<pluginId>.decision
（缺一 → 校验失败不加载）                 granted → 进载荷
                                         denied  → 不进载荷，UI 标记已拒绝
                                         无记录  → pending，不进载荷，触发确认询问
```

- 运行时授权由用户在系统对话框给出（Electron 外壳），落盘跨重启保留；控制台可改 / 撤销
  （撤销 = 回到 pending 重新问，与「明确拒绝」是两种语义）。
- CLI / 测试等无 UI 环境保持 pending：不进载荷、不写决定 —— 绝不默认放行。
- 大多数插件不需要主世界；需要时在插件说明里解释为什么。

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
  "feature": { "id": "main", "title": "我的插件", "icon": "puzzle", "order": 100 },
  "entry": { "page": "src/page.ts" }
}
```

改完 manifest 后跑一次 `pnpm plugin:build`（或重启宿主让它重扫）即可生效；目录变更本身也会触发热重载。
