<div align="center">

# CDP Enhancer

**开放式桌面端增强框架**

扫描本机 Chromium 内核应用，以「增强模式」重新打开并注入浮层 —— **功能由插件决定**。

零重签名 · 零内存补丁 · 唯一入口是 Chrome DevTools Protocol 官方调试通道

[![CI](https://github.com/tingke/cdp-enhancer/actions/workflows/ci.yml/badge.svg)](https://github.com/tingke/cdp-enhancer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)](#环境要求)
[![pnpm](https://img.shields.io/badge/pnpm-10.18-F69220?logo=pnpm&logoColor=white)](#环境要求)
[![Docs](https://img.shields.io/badge/docs-文档站-blue)](https://tingke.github.io/cdp-enhancer/)

[文档站](https://tingke.github.io/cdp-enhancer/) · [设计文档](docs/DESIGN.md) · [插件开发](website/plugin/index.md) · [路线图](docs/ROADMAP.md) · [贡献指南](CONTRIBUTING.md)

</div>

> **注意**
> 项目处于 `0.1.0` 预发布期：核心链路（扫描 → 注入 → 插件 → 还原）已闭环，插件 API 可能随版本演进。
> macOS 是当前验证环境；Windows / Linux 代码路径有纯函数单测覆盖，真机验收见 [platform-checklist](docs/platform-checklist.md)。

## 目录

- [这是什么](#这是什么)
- [界面](#界面)
- [内置插件](#内置插件)
- [快速开始](#快速开始)
- [使用方式](#使用方式)
- [工作原理](#工作原理)
- [工程结构](#工程结构)
- [插件开发](#插件开发)
- [安全模型](#安全模型)
- [平台支持与验证状态](#平台支持与验证状态)
- [已知限制](#已知限制)
- [测试](#测试)
- [路线图](#路线图)
- [参与贡献](#参与贡献)
- [许可与致谢](#许可与致谢)

## 这是什么

很多桌面应用（Obsidian、飞书、各类 IDE、Electron / CEF / NW.js 应用）自带完整的 Chromium 内核，
却把 Developer Tools 关在门外。**CDP Enhancer** 不改应用文件、不注入原生库、不做内存补丁，
只是让目标应用带上 `--remote-debugging-port` 重新启动，再通过 Chrome DevTools Protocol
把一个小浮层挂到页面里 —— 然后所有能力都以插件形式接入：

- **元素检查**：盒模型高亮、稳定选择器、实时改样式
- **网络监听**：抓包、搜索、HAR 导出、重放、阻断 / 改包
- **以及任何你写的插件**：manifest 声明 + 可选页 / Node 入口

它同时是一个 Electron 控制台桌面应用和一套 CLI，两者共用同一个引擎。

### 核心能力

| 能力 | 说明 |
|---|---|
| 🔍 **全机扫描** | 识别 Electron / CEF / NW.js 应用，三级分类（A 可增强 / B 已在调试态 / C 不可用）；端口归属用产品名 token、内核版本指纹、包路径等多重信号校验 |
| 🪄 **一应用一浮层** | 多 webContents 应用只在「最该显示」的视图渲染面板（可见性 → 焦点 → 面积），不会在标签条上冒出一排小浮层 |
| 🧩 **插件系统** | manifest 声明 + Vue 3 功能页，capability 决定 API 形状；Vite HMR 真机热更新，dev / prod 双源加载 |
| 🎨 **设计系统** | 深浅双主题 + 强调色，`--cde-*` 令牌让插件面板和宿主 UI 自动统一 |
| 🔒 **安全模型** | 控制面仅监听 `127.0.0.1` + 会话随机 token + Origin 白名单；插件默认隔离世界；日志脱敏 |
| 🛡️ **可恢复** | 刷新 / 跳转自动重挂；增强态落盘，崩溃重启后对账并摘除残留注入 |
| 🖥️ **桌面控制台 + CLI** | Electron + Tray 常驻；CLI 可脚本化驱动同一套引擎 |

## 界面

| 控制台（深色） | 控制台（浅色） |
|---|---|
| ![控制台深色](docs/screenshots/console-home-dark.png) | ![控制台浅色](docs/screenshots/console-home-light.png) |

| 注入浮层（深色） | 注入浮层（浅色） |
|---|---|
| ![浮层深色](docs/screenshots/panel-home-dark.png) | ![浮层浅色](docs/screenshots/panel-home-light.png) |

| 元素检查 | 网络监听 |
|---|---|
| ![元素检查](docs/screenshots/element-picker.png) | ![网络监听](docs/screenshots/net-monitor.png) |

## 内置插件

随应用分发的两个示范插件，也是插件 SDK 的完整用例：

| 插件 | 定位 | 亮点 |
|---|---|---|
| **元素检查** `com.cdp-enhancer.element-picker` | 被增强应用里的 DevTools 元素面板 | 盒模型四色高亮、稳定的 CSS / XPath / testid 候选选择器、计算样式实时编辑、覆盖可持久化重放 |
| **网络监听** `com.cdp-enhancer.net-monitor` | 网络面板 + 改包工具 | 结构化筛选与全文搜索、HAR 导出（默认脱敏）、重放、按 URL 规则阻断 / 改请求头 / Mock 响应 —— 不装代理、不装证书 |

> **注意**
> 依赖特定宿主私有协议 / 账号体系的插件（多账号、签到、会话迁移一类）**不随本仓库分发、不背书**：
> 这类功能有封号与法律风险，使用者以插件自行实现、风险自担。

## 快速开始

### 环境要求

- **操作系统**：macOS 12+ / Windows 10+ / 主流 Linux 发行版（glibc ≥ 2.28）
  - macOS 是验证环境；Windows / Linux 见[平台支持与验证状态](#平台支持与验证状态)
- **Node.js** ≥ 22，推荐 24
  - 内置插件单测直接运行 `.ts`（依赖 Node 的 type stripping，Node 22.18+ 默认开启）
- **pnpm** 10.18（`packageManager` 已锁定）
- 一个 Chromium 内核目标应用；运行 e2e 需要本机装有 Chrome / Chromium

### 下载安装（无需 Node）

到 [Releases](https://github.com/tingke/cdp-enhancer/releases/latest) 下载对应平台的安装包：

| 平台 | 文件 | 说明 |
|---|---|---|
| macOS（Apple Silicon） | `CDP.Enhancer-<版本>-arm64-mac.zip` / `.dmg` | 解压 / 打开后把 **CDP Enhancer.app** 拖进「应用程序」 |
| macOS（Intel） | `CDP.Enhancer-<版本>-x64-mac.zip` / `.dmg` | 同上 |
| Windows 10+（x64） | `CDP Enhancer Setup <版本>.exe` | NSIS 安装包；未签名，SmartScreen 会提示「未知发布者」 |
| Linux（x64） | `CDP Enhancer-<版本>.AppImage` / `cdp-enhancer_<版本>_amd64.deb` | AppImage 需 `chmod +x` 后运行；deb 用 `sudo apt install ./cdp-enhancer_*.deb` |

macOS 包为 ad-hoc 签名、未公证，首次打开可能需要在「系统设置 → 隐私与安全性」里放行。
Windows / Linux 安装包由 CI 在对应系统上构建，真机功能验收尚未完成（见[平台支持与验证状态](#平台支持与验证状态)）。

### 从源码启动（三平台开发）

```bash
git clone https://github.com/tingke/cdp-enhancer.git
cd cdp-enhancer
pnpm install
pnpm build      # 构建浮层 / 控制台 / 内置插件，并同步产物到 apps/desktop/resources
pnpm app        # 启动 Electron 控制台（Tray 常驻）
```

首次运行如果 Electron 二进制没下载下来（国内网络常见），按[文档站 · 快速开始](website/guide/getting-started.md#首次运行需要先装-electron-二进制)
的手动步骤装好；`node_modules/electron/path.txt` 必须用代码写、不能带换行。

不想开 GUI 也可以直接用 CLI：

```bash
pnpm scan                       # 看看有哪些应用可增强
pnpm enhance -- Obsidian        # 以增强模式打开（Ctrl+C 退出并清理）
pnpm serve                      # 常驻控制面（127.0.0.1:47311，token 鉴权）
```

> **注意**
> 「增强模式」会把目标应用优雅退出再重新拉起（CDP 端点只在进程启动时存在）。
> **编辑器类应用请先保存**；不同平台的退出降级链和风险见[已知限制](website/guide/limitations.md)。

## 使用方式

### CLI

| 命令 | 作用 |
|---|---|
| `pnpm scan` / `pnpm scan:v` | 扫描并三级分类；`scan:v` 附带判定证据，`--json` 供脚本消费 |
| `pnpm probe -- <port>` | 端口归属校验：这个端口上跑的是谁 |
| `pnpm enhance -- <appId \| 名称 \| 路径>` | 单目标增强闭环（扫描 → 退出 → 拉起 → 注入） |
| `pnpm serve` | 启动控制面常驻（无 GUI） |
| `pnpm status` | 列出当前处于调试态的应用 |
| `pnpm host -- <子命令>` | 指挥**正在运行**的宿主：`status` / `apps` / `plugins` / `logs` / `enhance` / `inject` / `restore` / `stop` |

完整参数与 `state.json` 发现机制见[文档站 · CLI 与控制面](website/guide/cli.md)。

### 控制面 API

所有请求（除 `/api/health`）需带 `x-cde-token` 头；插件静态资产 `/api/plugin-assets/:id/*` 免 token。
控制面只监听 `127.0.0.1`。

```
GET    /api/health                  探活（免 token）
GET    /api/status                  宿主、全部会话、崩溃遗留
GET    /api/apps                    扫描结果
GET    /api/plugins                 已加载插件
POST   /api/plugins/setEnabled      启用 / 停用插件
POST   /api/plugins/reload          重扫插件并重注入
GET    /api/plugin-assets/:id/*     插件构建产物（静态资产）
GET    /api/grants                  main-world 授权决定
POST   /api/grants/set              设置 / 撤销 main-world 授权
GET    /api/ui-prefs                读取 UI 偏好
PUT    /api/ui-prefs                保存 UI 偏好（深合并）
GET    /api/logs?tail=N             日志尾部（已脱敏）
POST   /api/enhance                 增强 { appId }
POST   /api/restore                 还原 { appId }
POST   /api/inject                  重新注入 { appId, targetId? }
POST   /api/eval                    在目标页面求值
POST   /api/emit                    浮层 / 插件 → 宿主事件
POST   /api/plugin/storage          插件私有存储
POST   /api/shutdown                优雅退出（会先还原）
```

完整列表与请求体见[文档站 · CLI 与控制面](website/guide/cli.md#控制面-api)。

## 工作原理

```
┌──────────────┐   scan / enhance   ┌────────────────────┐
│ 控制台 / CLI  │ ─────────────────▶ │ 目标 Chromium 应用  │
│ (Electron)   │ ◀───────────────── │  (--remote-debugging-port)
└──────┬───────┘   CDP WebSocket    └─────────┬──────────┘
       │                                      │ 注入浮层 + 插件 loader
       │  127.0.0.1 HTTP + token              ▼
       │  ◀──────────────────────────  封闭 Shadow DOM 面板
       │                                └── 插件功能页 / 快捷操作
       ▼
  SessionManager · PluginHost · Injector · ControlPlane
```

1. **扫描**：读取已安装应用与运行进程，按内核证据分类；端口归属校验防止注入到错误的 Chromium 实例
2. **增强**：优雅退出目标应用 → 带 `--remote-debugging-port` 重新拉起 → 逐 target 注入浮层与插件载荷
3. **通信**：浮层 / 插件通过本机 HTTP 控制面（token 鉴权）回调宿主；非主世界插件读取不到页面 JS 变量
4. **还原**：摘除注入；B 类目标（本来就是调试态）不重启，只摘注入

背后的取舍与踩坑记录都在 [docs/DESIGN.md](docs/DESIGN.md)（包括为什么不用 `Page.addScriptToEvaluateOnNewDocument`、
为什么放弃 `Runtime.addBinding` 等等）。

## 工程结构

pnpm workspace 管理的 monorepo：

```
cdp-enhancer/
├── apps/desktop/                  Electron 外壳（主进程 + 控制面 + CLI 共生）
│   ├── src/main/                  scanner / launcher / injector / plugin-host / session …
│   ├── src/main/platform/         平台抽象层（darwin / win32 / linux / detect）
│   ├── src/shared/                常量、日志脱敏、prefs、UI 注册表源
│   ├── src/preload/, src/cli.js   contextBridge / CLI 入口
│   ├── plugins/                   内置插件（随应用分发，运行时加载）
│   ├── scripts/                   Electron 启动包装、产物同步
│   └── electron-builder.yml       三平台打包配置
├── packages/
│   ├── overlay/                   @cdp-enhancer/overlay：注入浮层（Vue 3 → 单文件 IIFE）
│   ├── console/                   @cdp-enhancer/console：控制台 UI（Vue 3 + Vite）
│   ├── ui/                        @cdp-enhancer/ui：设计令牌、主题与内联图标
│   ├── plugin-sdk/                @cdp-enhancer/plugin-sdk：插件页 SDK 与类型
│   └── plugin-toolkit/            @cdp-enhancer/plugin-toolkit：脚手架 / 构建 / dev CLI
├── website/                       VitePress 文档站（独立安装依赖，部署到 GitHub Pages）
├── docs/                          设计文档、路线图、平台验收清单（archive/ 为历史规划）
├── test/                          单元测试与 e2e
└── tools/scan-targets.py          独立扫描脚本（Python）
```

更详细的模块清单见[文档站 · 工程结构](website/guide/architecture.md)。

### 架构要点

- **能力即授权**：宿主按 `requires.capabilities` 授予 API 对象 —— 未声明的 capability 对应字段**根本不存在**
- **一应用一浮层**：`pickMainView()` 按 可见性 → 焦点 → 面积 选出 `main` 角色；其余 view 为 `aux`（不渲染面板、不跑插件）
- **隔离世界**：插件默认运行在 isolated world，共享 DOM 但看不到页面 JS 变量；`page.main` 需双闸门 + 运行时用户授权
- **产物同步**：`packages/overlay`、`packages/console` 各产出到自己的 `dist/`，再由 `build:assets` 同步进 `apps/desktop/resources/`；
  插件 `dist/page.mjs` 入库提交，prod 从控制面静态服务加载

## 插件开发

插件是「一个目录 + 一份 manifest + 可选代码」：

```
apps/desktop/plugins/<plugin-id>/     ← 或用户目录 appSupport/plugins/<id>/
├── manifest.json     必需：id / capabilities / match / feature / entry
├── src/page.ts       可选：definePage({ component: App })
├── src/App.vue       可选：Vue 3 功能页（封闭 Shadow DOM 内渲染）
├── main.js           可选：宿主 Node 进程侧入口（ctx.cdp / registerRoute / 定时任务）
├── preview.html/js   可选：无宿主浏览器预览
└── dist/page.mjs     pnpm plugin:build 的产物（入库提交）
```

```bash
pnpm plugin:new -- com.example.my-plugin 我的插件   # 生成 TS + SFC 骨架
pnpm plugin:dev                                    # dev server（127.0.0.1:5180）：真机 HMR + vue-devtools
pnpm plugin:build                                  # 构建所有插件的 dist/page.mjs
```

完整插件文档以文档站为准，按学习路径组织：

| 文档 | 内容 |
|---|---|
| [概览](website/plugin/index.md) | 插件能做什么、能力总表、目录结构 |
| [10 分钟上手](website/plugin/getting-started.md) | 从零做一个「迷你高亮器」 |
| [开发指南](website/plugin/develop.md) | 生命周期、隔离世界、Shadow DOM、调试方法 |
| [manifest 参考](website/plugin/manifest.md) | 全部字段与 match / scope / 主世界双闸门 |
| [SDK 参考](website/plugin/sdk.md) | `PageApi` 全字段与组合式函数 |
| [网络与 CDP 插件](website/plugin/cdp.md) | `ctx.cdp` 开 Network / Fetch 域、HAR 脱敏 |
| [UI 设计规范](website/plugin/design.md) | `--cde-*` 令牌、组件配方、可访问性 |
| [示例拆解](website/plugin/examples.md) | 内置插件源码导读与踩坑 |
| [发布与安装](website/plugin/publish.md) | 本地安装、权限清单与合规自检 |

> 本地只保留命令速查：[docs/PLUGIN_DEV.md](docs/PLUGIN_DEV.md)。
> 设计取舍与契约见 [docs/DESIGN.md](docs/DESIGN.md) 与 [v4 API 契约（归档）](docs/archive/SPEC-v4-api.md)。

## 安全模型

本工具会向第三方应用注入代码，安全边界是设计的第一优先级：

| 层 | 措施 |
|---|---|
| 端口归属 | `/json/version` + `/json/list` 多重信号校验；不是目标应用就不注入。复用别人已开的调试端口时门槛更高（3 分） |
| 控制面 | 仅 `127.0.0.1` + 会话随机 token + Origin 白名单（静态 + 注入期动态登记，target 摘除即撤销） |
| 注入 | 强制 `exceptionDetails` 检查 + DOM 回读双确认；失败写诊断快照，绝不静默 |
| 插件 | 默认隔离世界；能力按声明授予；`world: "main"` 需 `confirmMainWorld: true` **加**运行时用户授权（落盘可撤销） |
| 自我保护 | 排除本工具自身及其祖先进程，不会自我注入 |
| 崩溃恢复 | 增强态落盘；启动时对账，残留注入自动摘除 |
| 日志 | token / authorization / cookie 输出前脱敏 |

完整模型与边界见[文档站 · 安全模型](website/guide/security.md)；漏洞报告请按 [SECURITY.md](SECURITY.md) 私下提交。

## 平台支持与验证状态

| 平台 | 发现应用 | 退出 / 拉起 | 验证状态 |
|---|---|---|---|
| **macOS** 12+ | `/Applications` 深扫 `.app` | AppleScript → SIGTERM → SIGKILL | ✅ 当前验证环境 |
| **Windows** 10+ | 运行进程反推 + 安装目录浅扫 | `taskkill`（WM_CLOSE）→ `/F /T` | 🧪 有单测，真机验收待完成 |
| **Linux** | `/proc` + `.desktop` 解析 | SIGTERM → SIGKILL | 🧪 有单测，真机验收待完成 |

- 平台专属逻辑集中在 `apps/desktop/src/main/platform/`，`index.js` 按 `process.platform` 分发
- Windows / Linux 的代码路径由纯函数单测覆盖（`pnpm test:platform`），真机行为按
  [docs/platform-checklist.md](docs/platform-checklist.md) 逐项验收
- 未运行的应用在 Linux 上可能发现不全；Wayland 下 `document.hasFocus()` 可能不可靠（已有降级逻辑）

## 已知限制

- **重启有数据风险**：增强会退出并重新拉起目标应用，编辑器类应用请先保存
- **纯原生应用无法支持**：没有可附着的渲染进程（如微信主程序、QQ 原生部分）
- **「启动器 + 主进程」结构**的部分应用无法增强（调试端口落在启动器进程上）
- **CDP 端口本身无鉴权**（协议限制），端口段 9600–9699 只缓解不根治；交付形态建议未来切 `--remote-debugging-pipe`
- **未开 App Sandbox** ⇒ 无法上架 Mac App Store
- **macOS 安装包只做 ad-hoc 签名、未公证**：首次打开需在「系统设置 → 隐私与安全性」放行；正式分发需开发者证书 + 公证
- Windows 安装包未签名，首次安装会弹 SmartScreen 警告

完整清单与逐条解释见[文档站 · 已知限制与坑](website/guide/limitations.md)。

## 测试

```bash
pnpm build        # 构建产物（测试依赖部分构建结果）
pnpm test         # 全部单测：宿主 / 控制面 / 平台层 / 静态服务 / 内置插件纯函数
pnpm typecheck    # 插件 SDK 类型检查
pnpm e2e          # 端到端：用临时 profile 的 Chrome 作靶子，不碰你正在跑的浏览器
pnpm docs:build   # 文档站构建校验
```

| 套件 | 覆盖 |
|---|---|
| `test/plugin-admin.mjs` | manifest 校验、能力授权、热重载、插件管理链路 |
| `test/host-services.mjs` | prefs 持久化、控制面路由、`ctx.cdp` 句柄 |
| `test/platform.mjs` | 三平台解析器、路径归一、平台分发（fixture 驱动） |
| `test/plugin-assets.mjs` | 插件静态服务：免 token 资产、路径穿越防护 |
| 内置插件 `test/*.test.mjs` | 选择器引擎、网络监听纯函数（HAR / 过滤 / 脱敏） |
| `test/e2e.js` | 端口归属、注入、Shadow DOM、隔离世界、重挂、插件执行、崩溃对账（77 项断言） |

> e2e 需要图形会话或 headless Chrome；受限环境可用 `CDE_E2E_NO_SANDBOX=1`，Chrome 路径用 `CDE_E2E_CHROME` 指定。
> 只跑某一部分：`pnpm test:plugin` / `test:host` / `test:platform` / `test:assets` / `test:plugins`。

### 打安装包与自动发布

本地打包（先 `pnpm build`，输出在 `release/`）：

```bash
pnpm --filter @cdp-enhancer/desktop run dist     # 当前平台
# 或指定目标（在 apps/desktop 下执行）
pnpm exec electron-builder --mac arm64 dmg zip
pnpm exec electron-builder --win nsis --x64
pnpm exec electron-builder --linux AppImage deb --x64
```

无证书环境使用 ad-hoc 签名（`identity: "-"`）；正式分发需配置开发者证书与公证。

自动构建：`.github/workflows/release.yml` 在推送 `v*` tag 时自动
**校验（build + 单测 + typecheck）→ 三平台矩阵打包（macOS arm64 / macOS x64 / Windows x64 / Linux x64）
→ 汇总产物并发布 GitHub Release**；也可在 Actions 页手动触发（勾选 `draft` 决定是否只建草稿）。

```bash
git tag v0.2.0 && git push origin v0.2.0     # 触发 Release workflow 并生成 Release
```

> 三平台产物已验证可打包；Windows / Linux 的真机功能验收仍需按
> [platform-checklist](docs/platform-checklist.md) 完成。

## 路线图

- 已完成：通道闭环（扫描 → 增强 → 注入 → 重挂 → 还原）、控制面 + token、插件系统（manifest / capability / 热重载）、
  Electron 控制台 + Tray、v4 框架能力（`shortcut` / `page.css` / `ui.quickAction` / `ctx.cdp` / prefs）、
  平台抽象层（macOS / Windows / Linux）
- 进行中 / 待办：真实三平台真机验收、打包公证、`--remote-debugging-pipe`、`fs` capability、
  诊断面板、插件市场等 —— 见 [docs/ROADMAP.md](docs/ROADMAP.md)

## 参与贡献

欢迎 Issue 与 PR！开始前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [行为准则](CODE_OF_CONDUCT.md)。

- 提交信息使用 [Conventional Commits](https://www.conventionalcommits.org/) 前缀
- 新增能力需同步测试与文档；改了识别规则记得 `DETECT_VERSION` +1
- 安全漏洞请通过 [SECURITY.md](SECURITY.md) 的私下渠道报告，不要公开开 Issue

## 许可与致谢

[MIT](LICENSE) © tingke

设计思路受益于同类工具公开的实践与踩坑记录；也感谢所有贡献者。
