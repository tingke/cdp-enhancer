# cdp-enhancer v4 规划 · 框架优先（定稿）

> **归档说明**：本文写于 2026-12-15，记录 v4 实施当时的规划 / 契约与协作过程，文中的分工、代理角色、
> 行号与「当前」状态都是当时语境；现状以 [ROADMAP](../ROADMAP.md)、[DESIGN](../DESIGN.md) 与代码为准。

> 2026-12-15 建立，同日定稿。决策项见 §11（已全部确认）。
> 配套 `docs/DESIGN.md`（为什么这么做）与 `docs/ROADMAP.md`（做什么、验收什么）使用；本文的条目在 P0 并入 ROADMAP。

## 0. 背景与判断

2026-12，一款同类封闭式增强工具停止维护并下线（此前 3577 star / 11.5 万下载量级），用户生态出现真空。它的功能面可以切成两半：

| 半边 | 功能 | 性质 | 本仓库的处置 |
|---|---|---|---|
| 通用增强 | 增强面板本身、主题、提示词一类的与宿主无关能力 | 合规 | 框架提供能力，具体功能由插件决定 |
| 宿主专属自动化 | 多账号切换、跨账号会话迁移、免打扰、自动续接、签到 / 积分 | 依赖宿主私有文件 / 协议 / UI 结构，有封号与法律风险 | **不进仓库、不随应用分发**；使用者以插件自行实现、自担风险 |

本仓库的定位随之明确：**只做框架**。框架的价值不在复刻任何一家宿主的功能，而在于它是「唯一能在打包好的 Electron 应用里做到这些事」的通道：不开代理、不装证书、不改安装包，直接拿到 DevTools 级的能力。两个招牌插件就按这个标准选：**只有 CDP 级工具才能做、做完了就是完整产品**。

UI 现状是开发者工具形态（A/B/C 分级、caps 列表、诊断页）。重设计不是把它变得「更消费级」，而是把它做得像一个成熟产品：信息分级清楚、普通人能走完主流程、开发者一眼看到证据。

## 1. 目标与验收

| # | 目标 | 验收 |
|---|---|---|
| G1 | 主框架 UI 重做：控制台 + 注入面板，深浅双主题 | 不看文档能走完：扫描 → 增强 → 打开面板 → 用插件功能 → 还原；主题切换即时生效并持久化；截图留档 |
| G2 | 补齐框架能力缺口 | 两个招牌插件不改框架源码即可实现；新增 capability / 句柄有断言与文档 |
| G3 | 两个招牌插件：元素检查 v2、网络监听 v2 | 构建通过；在 Chrome 靶子 + 至少一个真机宿主验证；功能清单见 §6 |
| G4 | 插件开发文档体系 | 10 分钟教程照做能跑通；SDK 参考与 `types.ts` 一致 |

## 2. 不做（本轮）

- 任何宿主专属插件（账号 / 签到 / 会话迁移 / 免打扰 / 续接）
- 不新增插件：招牌插件由现有两个雏形升级而来
- 插件市场 / 远端安装（R3.4），本轮只支持本地目录
- Windows / Linux（R4.1）
- 注入引擎核心（session / injector / launcher / scanner 已真机验收，不动）
- 打包公证（R3.1，依赖开发者账号）

## 3. 现有宿主专属插件处置（D1 已定：移出仓库）

`apps/desktop/plugins/` 现有 4 个内置插件：element-picker、net-monitor（保留并升级）；**trae-checkin、workbuddy-checkin 移出仓库**。

- 目标：仓库外的独立目录 `../cdp-plugins-unofficial/`（与仓库同级，本机使用时拷进运行时 `plugins/` 目录即可加载；目录位置可改）。该操作写到工作区之外，执行时需要一次授权。
- 仓库内只做 `git rm`，不保留副本；仓库只有两次提交，没有需要保留的历史。
- 代码无需改动：`plugin-host.js` 扫的是运行时目录；需核对 `electron-builder.yml` 的 files 与 `pnpm plugin:build` 的扫描范围（后者只扫 `apps/desktop/plugins/`，移出即不再构建）。
- 文档：ROADMAP 基线表、README 的内置插件列表同步；文档站「发布与安装」一节以「本地目录安装」为唯一安装方式说明，并以「宿主专属插件请自行实现、风险自担」划清边界。

## 4. 设计系统（D3 已定：深浅双主题优先）

一句话：**玻璃质感 + 紫罗兰品牌色，深浅双主题，默认跟随系统**。延续现有徽标的紫→靛渐变。

### 4.1 令牌（控制台与面板共用一套 CSS 变量）

| 令牌 | 深色（默认） | 浅色 |
|---|---|---|
| `--cde-bg` | `#0c0f1d` | `#f4f5fb` |
| `--cde-surface` | `rgba(255,255,255,.06)` | `rgba(255,255,255,.72)` |
| `--cde-surface-2` | `rgba(255,255,255,.10)` | `rgba(255,255,255,.9)` |
| `--cde-border` | `rgba(255,255,255,.10)` | `rgba(15,20,40,.10)` |
| `--cde-text` | `#eef0f8` | `#141828` |
| `--cde-text-2` | `#a3a8bf` | `#5a6078` |
| `--cde-text-3` | `#6b7089` | `#8a90a8` |
| `--cde-accent` | `#8b5cf6 → #6366f1` | `#7c3aed → #4f46e5` |
| `--cde-ok` / `--cde-warn` / `--cde-err` | `#34d399` / `#fbbf24` / `#fb7185` | `#059669` / `#d97706` / `#e11d48` |
| `--cde-blur` | `18px` | `20px` |
| `--cde-radius` | `12px` / `8px` / `6px` | 同左 |

- 三种模式：`auto`（跟随系统）/ `dark` / `light`。控制台用 Electron `nativeTheme`，面板在被注入页里用 `matchMedia('(prefers-color-scheme)')`；用户可在两处各自钉死。面板的默认值是 auto，让浮层与宿主窗口的明暗一致。
- 字体用系统栈（SF Pro / PingFang SC），**不加载 Web 字体**：面板注入第三方应用要过 CSP，控制台要离线可用。等宽用 `ui-monospace`。
- 面板底色必须带 alpha（玻璃前提）；文本对比 ≥ 4.5:1，浅色玻璃上用深字。深浅两套都要过对比检查。
- 动效 150–250ms，`prefers-reduced-motion` 下降为 0；进入比退出慢。
- 图标：框架内置约 20 枚内联 SVG（Lucide 风格，无依赖，`currentColor` 跟随主题）。插件 `feature.icon` 可填图标名或内联 SVG；其他字符串原样显示（兼容现有插件）。
- **令牌对插件开放**：面板 Shadow DOM 根上定义 `--cde-*`，插件页用 `var(--cde-text-2)` 等即自动跟随主题。现有两个插件的硬编码色值（`#e9d5ff` 一类）在升级时全部换成令牌。

### 4.2 控制台（Electron 窗口）

布局：左侧 208px 侧栏（品牌 / 导航 / 底部宿主状态）+ 右侧内容区。窗口 880×640 → 1040×680（最小 860×560）；macOS 开 `vibrancy: 'under-window'`（深浅主题下都是真毛玻璃）。

| 页 | 内容 |
|---|---|
| 首页 | 状态条（控制面 / 会话数 / 插件数）；「已增强应用」卡片（真图标、名称、页数；按钮：打开面板 / 重新注入 / 还原）；「可增强」快捷入口；上次异常遗留告警 |
| 应用 | 卡片网格，真图标（IPC `app.getFileIcon`）；等级徽标改成人话：`已开调试端口 · 零重启` / `可增强` / `不支持`（A/B/C 保留在 tooltip 与 CLI）；点卡片展开证据（内核、路径、原因、端口）；主按钮「以增强模式打开」，浏览器目标的警示不变 |
| 插件 | 插件卡（图标 / 名称 / 版本 / 描述 / 能力芯片（人话 + 风险色）/ DEV·BUILT·STALE / 启停开关 / 主世界授权三态 / 打开目录 / 删除）；顶部：插件目录说明、「开发文档」链接、回收站 |
| 主题 | `auto / 深色 / 浅色`；强调色 6 选；模糊强度滑杆；实时生效、持久化（F4） |
| 设置 | 开机启动（`setLoginItemSettings`）、系统通知开关、面板快捷键（可改，冲突校验）、徽标默认位置（四角）、数据 / 日志目录「在访达中显示」、版本信息 |
| 日志 | 现有内容，改为等级筛选 + 关键字过滤 + 清空 / 导出 |

### 4.3 注入面板（Shadow DOM 浮层）

从「顶部横向分页签 + 状态页」改为**左侧 52px 导航轨 + 右侧内容**。默认 420×600，可拖角缩放（360–520 × 440–760）；位置 / 尺寸 / 当前页持久化（F4）。网络监听这类需要大视野的页沿用头部 `⛶` 整屏。

| 区 | 内容 |
|---|---|
| 导航轨 | 首页 / 各插件功能（图标 + tooltip）；底部：诊断、主题（auto → dark → light 循环）、关闭 |
| 首页 | ① 宿主卡：应用名、连接状态、注入版本 ② **快捷操作网格**（来自插件 `ui.quickAction`，如「拾取元素」「暂停 / 继续抓包」）③ 已启用功能列表 + 开关（F7）④ 无插件时的空态：「还没装插件 → 开发文档」 |
| 诊断 | 现有状态页内容原样搬入，降级为底部入口 |
| 插件页 | 不变（`definePage` 组件，封闭 Shadow DOM） |

徽标：保留右下角常驻 + 可拖 + × 隐藏 + `⌘⇧E` 呼回；外观改为玻璃胶囊，随主题。

## 5. 框架改动清单

| # | 改动 | 为什么需要 | 改动面 | 量级 |
|---|---|---|---|---|
| F1 | **`shortcut` capability**：`api.shortcut.register(combo, fn) → unregister`；框架自己的 `⌘⇧E` 改走同一注册表；冲突时后注册者抛错并 toast；只在宿主文档有焦点时生效 | 元素检查 `⌘⇧I` 开关拾取、网络监听暂停 / 继续；ROADMAP R2.4 | plugin-host.js 授权段、overlay keydown 路由 + 注册表（与 `__CDE_UI__` 同生命周期）、types.ts、plugin-admin.mjs 补断言 | 小 |
| F2 | **`page.css` capability**：`api.css.inject(text, { id }) → { update, remove }`；标签 `[data-cde-plugin-css="<id>"]`；重注入 / 卸载时整批清理 | 元素检查的高亮层、盒模型、布局网格、覆盖样式都要往宿主 `<head>` 注入样式并跟随注入生命周期；比手写 `dom.create('style')` + `onUnload` 可靠；控制台能明确显示「此插件会改页面样式」 | 同上 + payload 序言（nuke 时清节点） | 小 |
| F3 | **`ui.quickAction`**：`api.ui.quickAction({ id, title, icon, run, badge? }) → unregister`；首页网格渲染 | 面板首页从「状态页」变成「增强中心」的关键：插件功能可被发现、一键触达 | overlay App.vue + 注册表 | 小–中 |
| F4 | **偏好持久化（必做）**：`GET/PUT /api/ui-prefs` + IPC `cde:prefs:get/set`，落 `appSupport/ui-prefs.json`。键：主题模式与强调色、徽标位置、隐藏态、面板尺寸、当前页、快捷键、通知、开机启动；面板与控制台读写同一份 | D3 双主题的前提；现在面板偏好纯内存，刷新就丢；ROADMAP R3.2 | control-plane.js、index.js、preload、console store.js、overlay bridge.js | 中 |
| F5 | 图标注册表（约 20 枚内联 SVG）；`feature.icon` 支持图标名 / SVG 字符串 | 去 emoji 图标；统一视觉；跟随主题 | overlay（注册表 + 渲染）、console（同表） | 小 |
| F6 | 控制台 `window.cde` 开发态 mock：无 IPC 环境（普通浏览器打开 console 的 Vite dev server）时注入假数据 | 控制台可在浏览器里预览与截图（深浅各一张），不必起 Electron；贡献者改 UI 的门槛骤降 | `packages/console/src/mock.js` + main.js 判断 | 小 |
| F7 | 控制面 `POST /api/plugins/setEnabled`（token 鉴权）→ `pluginHost.setEnabled` → 重注入 | 面板首页的插件开关 | control-plane.js（setEnabled 已有） | 小 |
| F8 | Electron `vibrancy` + `backgroundMaterial` | 玻璃控制台在 macOS 上是真毛玻璃 | index.js createWindow | 小 |
| F9 | **main 侧 live CDP 句柄**（ROADMAP R1.3）：`ctx.cdp(appId) → { targets(), attach(targetId) → { send, on, off, close } }`，复用 session 的连接与 `cdpSend` 重试层（tab inactive 自动激活，DESIGN 5.5）；断连有事件 | 网络监听 v2 的 Network / Fetch 域要走框架句柄而不是自建 WebSocket：避免与注入器各开一条连接抢域、统一超时与重试、断连可感知；也是 Fetch 改包规则的前提 | plugin-host.js（ctx.cdp）、session.js / cdp-client.js（暴露受控 send / 事件）、net-monitor 删 MiniCdp | 中 |

不动：`page.main` 授权门禁、match 过滤、scope、注入引擎。

## 6. 两个招牌插件

### 6.1 元素检查 v2 `com.cdp-enhancer.element-picker`

现状（211 行）：悬停高亮、点击取一个 CSS 选择器、复制、Esc 退出。升级为「任何 Electron 应用里的 DevTools 元素面板」——包括那些关掉了 devtools 的生产包。

| 模块 | 功能 |
|---|---|
| 拾取模式 | `⌘⇧I` 开关；悬停 → 高亮框 + 标签（`tag#id.class`）+ 尺寸 `W×H`；盒模型着色（content / padding / border / margin 四色，DevTools 同款）；点击选中并钉住；Esc 退出；高亮层走 `page.css` 注入，拾取结束后整层摘除 |
| 选择器引擎 | 同时生成候选：**CSS**（最短唯一，优先级 id → `data-*` → aria-label → 文本 → 结构路径；剔除 `css-1abc2d` 这类生成类名）、**XPath**、**`data-testid` 路径**（有则给）；每个候选实时校验唯一性（`querySelectorAll().length`），显示「匹配 N 个」；一键复制 CSS / XPath / `document.querySelector(...)` |
| 元素面板 | 面包屑路径（`html › body › div.foo › …`，可点任一级选中）；属性表（可复制）；**计算样式**分组（布局与盒 / 字体 / 颜色与背景 / Flex · Grid）+ 关键字过滤 |
| 实时编辑 | 计算样式每行可开关、可改值 → 写入 `element.style`（`important`）；高亮层随之刷新；「复制为 CSS」「撤销全部」 |
| 覆盖持久化 | 把编辑过的样式按「选择器 + 属性」存进插件 storage（按应用分），开关「重放覆盖」：导航 / 刷新后自动重新应用；列表里可单条删除。这是与 DevTools 的本质区别——DevTools 改完刷新就没，这里能留住 |
| 布局可视化 | 选中元素若是 flex / grid 容器：一键画子项轮廓、gap 与网格线 |
| 能力 | `page.dom`、`page.css`、`ui.menu`、`shortcut`、`storage`；快捷操作「拾取元素」 |
| 验收 | ① 在 Chrome 靶子测试页上，10 个预置元素的 CSS 候选全部唯一；生成类名不被选用 ② 改值 → 高亮同步 → 复制为 CSS 可直接用 ③ 开启重放后 `Page.reload`，覆盖仍在；关闭后原样 ④ 拾取退出后宿主 `<head>` 无残留 `<style>` |

### 6.2 网络监听 v2 `com.cdp-enhancer.net-monitor`

现状（689 + 470 行）：自建 MiniCdp 连接、请求列表、URL 文本过滤、选中行看请求头 / 响应体、暂停 / 清空、`captureHeaders` 开关。升级为「任何 Electron 应用里的 DevTools 网络面板 + 改包」。

| 模块 | 功能 |
|---|---|
| 连接层 | 删 MiniCdp，改用 `ctx.cdp(appId)`（F9）；按 target 建子连接开 `Network.enable`；target 增减随会话同步；断连自动重连 |
| 请求列表 | 虚拟滚动表（时间 / 方法 / 状态 / 类型 / 域名+路径 / 大小 / 耗时）；结构化筛选：关键字、方法、状态类（2xx–5xx）、资源类型（XHR / Fetch / WS / Doc / Img …）、域名；列排序；默认只看 XHR + Fetch；顶部统计（请求数、传输量、按类型分布） |
| 详情 | General（URL、方法、状态、远端地址、耗时分解）；请求头 / Query / 请求体（JSON 美化）；响应头 / 响应体（`Network.getResponseBody`，JSON / HTML / XML 美化 + 内部搜索）；Cookies；Timing 瀑布；Initiator 调用栈 |
| 全文搜索 | 跨 URL + 头 + 正文（正文按需拉取最近 N 条） |
| HAR 导出 | 标准 HAR 1.2；可选是否带正文；**脱敏选项**默认开（去掉 `Authorization` / `Cookie` / `Set-Cookie`），与框架日志脱敏规则同源 |
| 重放 | 编辑方法 / 头 / 体后重发。两种通道：「从页面重放」（经控制面 `/api/eval`，带页面 cookie 与 origin，最保真）与「从宿主重放」（Node `fetch`，用抓到的头）；展示与原响应的状态 / 耗时对比 |
| **改包规则** | 规则表：按 URL 通配匹配 → **阻断**（`Fetch.failRequest`）/ **放行并改请求头**（`Fetch.continueRequest`）/ **Mock 响应**（`Fetch.fulfillRequest`：状态 + 头 + 体）。规则持久化、可启停、按应用分。这是只有 CDP 级工具才能在打包应用里做到的事：不装代理、不装证书 |
| 能力 | `page.dom`、`ui.menu`、`shortcut`、`storage`；main 侧 `ctx.cdp`；快捷操作「暂停 / 继续抓包」 |
| 验收 | ① 改用框架句柄后，现有功能零回退（ROADMAP R1.3 ②）② 阻断规则命中 → 该请求 `loadingFailed`，UI 标「已阻断」；Mock 规则命中 → 页面拿到 mock 体 ③ 导出的 HAR 能被 `har-validator` 或 Chrome DevTools 导入识别 ④ 脱敏开关开时导出文件里无 `Authorization` 字段值 |

两者能力覆盖的并集 = 本轮全部新增 capability（`shortcut` / `page.css` / `ui.quickAction`）+ 现有 dom / menu / storage + main 侧 `ctx.cdp` / `registerRoute`，文档示例可以从它们身上取全。

## 7. 插件开发文档

现状：`docs/PLUGIN_DEV.md`（10-01，早于 v3 工具链）与 `website/plugin/*`（5 页 365 行）并存且偏薄。本轮以 **VitePress 文档站为唯一正本**，`docs/PLUGIN_DEV.md` 改为一页跳转 + 本地命令速查，避免两份漂移。

| 页 | 动作 | 内容 |
|---|---|---|
| `plugin/index` 概览 | 重写 | 插件能做什么 / 不该做什么（合规边界：宿主专属自动化属使用者自担风险，仓库不内置不背书）、能力总表、目录 |
| `plugin/getting-started` 10 分钟上手 | **新增** | 从 `pnpm plugin:new` 到 `plugin:build`，做一个「迷你高亮器」（悬停描边 + 点击复制选择器，约 80 行，即元素检查的雏形）；dev HMR 与 vue-devtools；常见报错 |
| `plugin/develop` 开发指南 | 重写 | 生命周期（注入 → 注册 → 挂载 → 切页卸载 → 重注入）、隔离世界、Shadow DOM、page 与 main 分工、调试方法 |
| `plugin/manifest` | 更新 | 新 capability（`shortcut` / `page.css` / `ui.quickAction`）、`icon` 图标名、match / scope / feature |
| `plugin/sdk` | 更新 | `PageApi` 全字段（与 types.ts 对齐）、`useApi / useCall / useStorage / useInterval / useShortcut / useCss / useQuickAction`、main 侧 `registerRoute` / `storage` / `cdp` |
| `plugin/cdp` 网络与 CDP 类插件 | **新增** | 用 `ctx.cdp` 开 Network / Fetch 域、事件订阅、超时与重试语义、Trae `Network.enable` 超时一类的目标限制怎么处理 |
| `plugin/design` 插件 UI 设计规范 | **新增** | `--cde-*` 令牌、组件配方（卡片 / 开关 / 表格 / 空态 / 错误）、图标、可访问性、深浅主题下的对比、动效；让第三方插件在两种主题下都像原生的 |
| `plugin/examples` 示例拆解 | 重写 | 元素检查 v2、网络监听 v2：架构图、关键代码、踩坑（选择器稳定性 / 样式生命周期 / 虚拟列表在 Shadow DOM 内 / Fetch 域与注入器共存） |
| `plugin/publish` 发布与安装 | **新增** | 目录约定、版本与 `minAppVersion`、本地安装（拷贝 / git clone 到 plugins 目录）、权限清单与用户授权、合规自检清单 |
| README | 重写头部 | 新截图（深浅各一）、一句话定位、「内置插件」、「快速开始」、合规与免责 |
| `docs/PLUGIN_DEV.md` | 瘦身 | 跳转文档站 + 本地命令速查 |

## 8. 实施顺序

```
P0 基线      trae-checkin / workbuddy-checkin 移出仓库 → 本文条目并入 ROADMAP → 令牌文件（深浅两套）
P1 框架底座  F1 shortcut · F2 page.css · F3 quickAction · F5 图标 · F9 CDP 句柄 · F4 prefs（含 IPC / 控制面）
             + types.ts + plugin-admin.mjs 断言
P2 面板重做  overlay App.vue / style.css（导航轨 / 首页 / 诊断 / 主题三态 / 缩放 / 持久化）
P3 控制台重做 console App.vue / store.js / style.css + mock（F6）+ 主题 / 设置页 IPC（F7 / F8）
   ↓ P2 / P3 落地后 API 冻结，以下三路并行
P4a 元素检查 v2   选择器引擎 · 面板 · 实时编辑 · 覆盖持久化 · 布局可视化 · Chrome 靶子验收
P4b 网络监听 v2   连接层迁移 · 列表 / 详情 / 搜索 · HAR · 重放 · 改包规则 · Chrome 靶子验收
P4c 文档          §7 全部页面 + README + 截图
P5 收尾           e2e / 真机 / 截图 / DESIGN 附录 G / ROADMAP 落地记录 / electron-builder files 核对
```

并行方式：P4a / P4b / P4c 三个子代理同时跑（API 已冻结、各自独立目录），主线程做集成审查与验证。

## 9. 验证

- 单测：`node test/plugin-admin.mjs` 补 F1–F3 的授权与生命周期断言、F9 句柄的 send / on / 断连断言；`node test/plugin-assets.mjs`
- 构建：`pnpm build`（overlay + console + 内置插件 + assets 同步）
- e2e：`node test/e2e.js`（Chrome 临时 profile 靶子；本机沙箱 `ps` 受限，若因此失败会如实标注）；补两条：`page.css` 注入与重注入清理、`shortcut` 注册与冲突
- 真机：Obsidian（B 类零重启）验证面板 + 两个插件；网络监听在 Obsidian / Trae 上各验一次（后者覆盖 R5.1 的已知限制场景）
- 截图：控制台深浅各一张（F6 浏览器 mock + Electron `CDE_SHOT`）、面板深浅各一张、两个插件的功能页各一张
- 文档：`pnpm docs:build` 通过；教程步骤按文档原文复跑一遍

## 10. 风险

| 风险 | 应对 |
|---|---|
| Fetch 域与注入器在同一 target 上开域互相干扰（注入器已开 Page / Runtime / Network） | F9 句柄按 target 复用同一条连接分发事件；e2e 补「开 Fetch 后注入不回退」；Trae 已知 `Network.enable` 超时 → 规则功能在该宿主自动禁用并提示 |
| 改包规则把页面改坏 | 规则默认关、按应用分、面板首页有总开关；关闭即 `Fetch.disable`，无需刷新 |
| 覆盖持久化让宿主样式被意外改掉 | 只在用户显式开启「重放覆盖」后生效；面板显示当前覆盖条数；一键清空 |
| 虚拟列表 / 大表在 Shadow DOM 内的滚动与尺寸 | 面板可缩放 + 整屏模式；列表用 `content-visibility` 或简易窗口化，不做重型依赖 |
| 新 capability 扩大攻击面 | `page.css` 可覆盖页面样式做伪装 → 控制台芯片标「改页面样式」；`shortcut` 仅文档焦点内生效；`ctx.cdp` 是 main 侧能力，已受插件启用状态与主世界授权模型约束 |
| e2e 在本机沙箱跑不了 | 用 Chrome 靶子手工验证 + mock 截图；如实标注未跑的项 |
| 空窗期被竞品填满 | P1–P3 + 两个插件 + 教程即可发版 |

## 11. 决策记录

| 决策 | 结论 | 日期 |
|---|---|---|
| D1 现有宿主专属插件 | 移出仓库到独立目录 `../cdp-plugins-unofficial/` | 2026-12-15 |
| D2 两个招牌插件 | 不复刻停更工具的功能面；由现有 element-picker / net-monitor 升级为完整产品 | 2026-12-15 |
| D3 视觉方向 | 深浅双主题优先，默认跟随系统；玻璃质感 + 紫罗兰 | 2026-12-15 |
