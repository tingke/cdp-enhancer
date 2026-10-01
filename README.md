# CDP Enhancer

开放式桌面端增强工具：扫描本机所有 Chromium 内核应用 → 你选中一个 → 它以「增强模式」重新打开 → 注入一个浮层 → 功能由插件决定。

零重签名（不碰 `.app` 任何字节）、零侵入（不碰进程内存），唯一入口是 Chrome DevTools Protocol 官方调试通道。

> 设计依据见 `docs/DESIGN.md`；注入策略吸取了同类工具（如 WorkDaddy）公开踩坑的教训。
>
> 📖 插件开发指南见 [`docs/PLUGIN_DEV.md`](docs/PLUGIN_DEV.md)；官网与文档站在 [`website/`](website/)（VitePress，`pnpm docs:dev` 本地预览）。

## 它能做什么

- **扫描**：识别本机全部 Electron / CEF / NW.js 应用，三级分类（A 可增强 / B 已在调试态 / C 不可用）
- **增强**：优雅退出目标应用，带调试参数重新拉起，注入浮层与插件
- **一应用一浮层**：一个应用往往由多个 webContents 组成（标签条 / 主内容 / 弹层 BrowserView），只在「最该显示」的那一个上渲染面板
- **持久**：刷新、跳转后自动重挂（事件驱动，不用会累积旧版本的持久注册）
- **增强徽标 + 功能面板**：窗口左上角常驻一枚可拖动徽标，点开是功能面板 —— 内置「状态」页 + 各插件注册的功能页，全部渲染在闭环的 Shadow DOM 里
- **插件**：manifest 声明 + 可选 JS 入口，能力按声明授权，目录变更自动热重载
- **可恢复**：增强态落盘登记，宿主崩溃后重启会自动摘掉残留注入并提示还原

## 快速开始

前置要求：macOS、Node ≥ 22（CLI / e2e 依赖 Node 内置的 WebSocket；Node 20 可加 `--experimental-websocket` 兜底）、pnpm ≥ 10。

```bash
pnpm install           # 一次装全部 workspace 依赖
pnpm build             # 构建浮层 IIFE 与控制台，并同步产物到 apps/desktop/resources

# 方式一：CLI
pnpm scan                       # 看看有哪些应用可增强
pnpm enhance -- Obsidian        # 以增强模式打开（Ctrl+C 退出并清理）
pnpm serve                      # 常驻控制面，通过 HTTP API 操作

# 方式二：桌面 App
pnpm app                        # 启动 Electron 控制台（Tray 常驻）

# 宿主已在跑时，让 CLI 去指挥它（读 state.json 里的端口与令牌）
pnpm host -- status
pnpm host -- enhance md.obsidian
pnpm host -- logs --tail 40
pnpm host -- stop               # 让宿主优雅退出并还原全部增强
```

### 首次运行需要先装 Electron 二进制

`npm i electron` 只装包、不一定会把二进制拉下来。国内网络建议走镜像，且**架构要对**：

```bash
V=44.3.0; A=arm64          # Intel 机器改成 x64
curl -L -o /tmp/e.zip "https://npmmirror.com/mirrors/electron/$V/electron-v$V-darwin-$A.zip"
mkdir -p node_modules/electron/dist
unzip -oq /tmp/e.zip -d node_modules/electron/dist/
```

然后写 `node_modules/electron/path.txt`：

> ⚠️ **必须用代码写，不要用 `echo`**。`echo` 会带上换行符，electron 的路径解析不做 trim，
> 会把 `Electron.app/Contents/MacOS/Electron\n` 当成不存在 → 触发它重新下载二进制（表现为卡死）。
>
> ```bash
> node -e "require('fs').writeFileSync('node_modules/electron/path.txt','Electron.app/Contents/MacOS/Electron')"
> ```


### CLI

| 命令 | 作用 |
|---|---|
| `pnpm scan` | 扫描全部 `.app`，输出三级分类 |
| `pnpm scan:v` | 同上，附带判定证据 |
| `pnpm probe -- <port>` | 端口归属校验：这个端口上跑的是谁 |
| `pnpm enhance -- <appId\|名称\|路径>` | 单目标增强闭环 |
| `pnpm serve` | 启动控制面（127.0.0.1:47311，token 鉴权） |
| `pnpm status` | 列出当前处于调试态的应用 |
| `pnpm host -- <子命令>` | 指挥**正在运行**的宿主：`status` / `apps` / `plugins` / `logs` / `enhance` / `inject` / `restore` / `stop` |

### 控制面 API

```
GET  /api/health                     探活（无需 token）
GET  /api/apps                       扫描结果
GET  /api/plugins                    已加载插件
GET  /api/plugin-assets/:id/*        插件构建产物（公开静态资产，免 token）
POST /api/plugins/reload             重扫插件并重注入
GET  /api/status                     宿主、全部会话、崩溃遗留（orphans）
GET  /api/logs?tail=N                日志尾部（已脱敏）
POST /api/enhance   { appId }        增强
POST /api/restore   { appId }        还原
POST /api/inject    { appId, targetId? }  重新注入
POST /api/eval      { appId, targetId?, expression }
POST /api/emit      浮层/插件 → 宿主事件
POST /api/plugin/storage             插件私有存储
POST /api/shutdown                   请求宿主优雅退出（会先还原）
```

所有请求（除 health）需带 `x-cde-token` 头；例外是 `GET /api/plugin-assets/*`（插件构建产物公开、无秘钥，免 token）。控制面只监听 `127.0.0.1`。
宿主启动时会把**端口与令牌写进 `~/Library/Application Support/cdp-enhancer/state.json`（0600）**，
CLI 的 `host` 子命令靠它找到并连上正在跑的宿主。令牌本来就在注入载荷里、存在于页面 JS 世界，落盘不额外扩大暴露面。

## 插件开发

```
plugins/<plugin-id>/
├── manifest.json     必需，声明式（id / capabilities / feature / entry）
├── src/page.ts       功能页入口：definePage({ component: App })（可选，没有就是纯声明式插件）
├── src/App.vue       功能页 UI：<script setup lang="ts"> + scoped style
├── main.js           可选，跑在宿主 Node 进程
└── dist/
    ├── page.mjs           pnpm plugin:build 的产物（入库提交，prod 从这里加载）
    └── .build-info.json   构建时间戳与 hash，宿主用于 stale 判定
```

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

`scope` 只有两个取值：`main`（默认，只在主视图跑）与 `all`（每个 view 都跑 —— 标签条这类辅助 view 也会跑，慎用）。

### 三条命令

```bash
pnpm plugin:new -- com.example.my-plugin 我的插件   # 生成 TS + SFC 骨架（apps/desktop/plugins/<id>/）
pnpm plugin:dev                                    # dev server（127.0.0.1:5180）：真机 HMR + vue-devtools
pnpm plugin:build                                  # 逐插件构建出 dist/page.mjs（提交仓库）
```

dev 模式在目标应用里直接跑源码：改 `src/**` 由 Vite HMR 即时生效，无需重注入。dev server 内置 **vue-devtools**，插件组件树 / 状态可以直接在 devtools 面板里查。这里用的是 vite-plugin-vue-devtools **v7**（v7.7.10 —— 设计稿写的 v8 需要 Vite ≥ 6，本仓库工具链固定在 Vite 5）；它的 `appendTo` 选项能把 devtools 注入**非 HTML 入口**（插件入口是 `src/page.ts` 模块，没有 .html 宿主页），这是本工具链能直接复用它的关键。

### 能力即授权

宿主按 `requires.capabilities` **授予 API 对象**，没声明的 capability 对应字段根本不存在：

| capability | 提供 |
|---|---|
| `page.dom` | `api.dom.query / queryAll / create / style` |
| `ui.panel` | 独立浮层：`api.ui.panel({title,top,left}) → {el,close}`、`api.ui.toast(msg,ms)` |
| `ui.menu` | 功能面板分页签：`api.ui.feature({id,title,icon,order,mount,unmount})`、`api.ui.open(id?)` |
| `storage` | `api.storage.get/set`（宿主侧 JSON 文件） |
| `net` | `api.net.fetch` |
| `page.main` | 主世界执行，可读写页面自身 JS 变量（高风险；manifest 需显式 `world: "main"` 且 `confirmMainWorld: true`，当前仅声明式校验，无运行时 UI 确认） |

所有插件都有 `api.log(...)` 与 `api.onUnload(fn)`。

功能页组件内用 SDK 组合式函数取上下文（等价旧的 `this.$api` / `this.$call`）：

```ts
import { useApi, useCall, useStorage } from '@cdp-enhancer/plugin-sdk';

const api = useApi();                  // PageContext.api：caps 决定上表哪些字段存在
const call = useCall();                // 调本插件的控制面路由（自动带 apiBase / token / 插件 id 前缀）
const todos = useStorage('todos', []); // 插件私有存储的响应式视图（需声明 storage capability）
```

### dev/prod 双源加载

页面 loader 对每个插件只是动态 `import(moduleUrl)`，模块地址由宿主组装载荷时决定：`pnpm plugin:dev` 活着时宿主探活 `5180/__cdp-plugin-dev` 命中 → module 插件全部切到 dev server 实时编译；不在 → 从控制面静态服务加载已构建的 `dist/page.mjs`。dev/prod 走同一条 module loader 路径，插件代码无感知。控制台插件列表用 `DEV / BUILT / STALE` 徽标标示当前来源（STALE = src 比 dist 新，重跑 `pnpm plugin:build` 即可）。

### 功能面板：插件功能统一入口

左上角徽标（`⌘⇧E` 也能开合）点开就是功能面板：**「状态」页是框架内置的**，其余分页签来自各插件。声明 `ui.menu` capability 后，`src/page.ts` 导出 `definePage({ component: App })` 即自动注册功能页，分页签元信息取 manifest 的 `feature` 字段（`id` 最终是 `<plugin-id>.main`，跨插件不会撞车；`order` 越小越靠前；`definePage` 里也可覆盖）。

组件被激活时 SDK 用 overlay 暴露的 Vue 把它挂进浮层的**封闭 Shadow DOM** —— 插件 UI 天然与页面样式隔离，不用再写 `all:initial` 那套防御性 CSS；分页签只在被激活时才挂载，切走即 `unmount`，页面重注入时整个注册表一次丢弃。需要自己控制挂载时机（比如跟随页面某个元素的独立面板）再用低层的 `api.ui.feature` / `api.ui.panel`。

### page 插件注意

- 功能页是 Vue 3 组件（`<script setup>`），不是注入执行的字符串函数；需要 `await` 的逻辑放组件生命周期里
- Vue 实例由 overlay 经 `window.__CDE_VUE__` 暴露（完整版，含运行时模板编译器），插件构建时 `vue` 依赖替换为 vue-shim 转发共享，**不会**打进第二份 Vue
- 默认运行在隔离世界：共享 DOM，但看不到页面自身的 JS 变量（`window.__CDE_*` 对页面不可见）
- 默认只在**主视图**运行（`scope: "main"`）。写成 `scope: "all"` 才会跑在每个 view 上，包括标签条那种几十像素高的辅助 view —— 那种地方渲染出来的东西基本会被裁掉
- 保存文件后自动热重载：dev 模式走 Vite HMR（组件级更新，无需重注入）；prod 形态是目录 watch → 重组载荷 → 重新注入

## 安全模型

| 层 | 措施 |
|---|---|
| 端口归属 | `/json/version` + `/json/list` 多重信号（产品名 token / 内核大版本指纹 / 包路径 / 标题），端口上跑的不是目标应用就不注入（WorkDaddy 曾把注入发进 Antigravity） |
| 复用端口更严 | B 类目标（别人已开着的调试端口）门槛从 2 分提到 3 分，不接受「仅内核版本相同」这一条证据 |
| 控制面 | 仅绑 127.0.0.1 + 会话随机 token + Origin 白名单（静态白名单 + 注入期按 target 动态登记页面源，摘掉即撤销） |
| 注入 | 强制 `exceptionDetails` 检查 + DOM 回读双确认，失败写诊断快照，绝不静默 |
| 插件 | 默认隔离世界；能力按声明授予；`world: "main"` 需显式声明 `confirmMainWorld: true`（当前仅声明式校验，无运行时 UI 确认） |
| 自我保护 | 排除本工具自身，**并排除本进程的祖先进程**（本工具跑在某个 Electron 宿主内部时，注入它等于切断自己） |
| 崩溃可恢复 | 增强态落盘；启动时对账，进程还活着就自动摘掉注入并列进「上次未正常退出」 |
| 日志 | token / authorization / cookie 输出前脱敏 |

## 已知限制与坑

- **一个应用 ≠ 一个渲染页面**：Electron 的一个窗口常拆成多个 webContents（如即时设计：标签条 BrowserView + 每个标签一个主内容 BrowserView + 弹层 view），它们在 CDP 里都是独立的 page target。早期实现逐个注入，实测后果是**同一个窗口里冒出好几个浮层**，而且 40px 高的标签条上那个会被 view 边界裁掉半个。
  现在每轮同步会探测每个 view 的 `{可见性, 视口面积, 窗口焦点}`，只有一个拿 `main` 角色（渲染面板 + 全部插件）：
  判定顺序 = 可见性 → 焦点（`document.hasFocus()`，面板跟着用户正在看的窗口走）→ 面积；
  - `aux`：可见但更小 / 被隐藏的 view → 不渲染面板，只跑声明了 `scope: "all"` 的插件
  - `skip`：隐藏且视口 0×0（窗口还没建出来、或后台辅助渲染进程）→ **根本不注入**
  判定是纯函数（`pickMainView` / `isBlankView`），多标签应用的面板会跟着激活的标签走。想回到「每个 view 都挂」：`CDE_PANEL_SCOPE=all`。
- **被注入页面的源要进白名单**：页面是 `https://js.design` 这类正常网页源时，控制面的静态白名单（`null` / `file://` / `app://` / 本机）放不进去，浏览器拿不到 CORS 头，浮层挂得上但面板会直接显示 **Failed to fetch**、「已附着页面 0 个」。现在注入哪个 target 就把它的源登记进来、target 摘掉自动撤销。鉴权仍然只看 token。
- **「启动器 + 主进程」结构的应用无法增强**：实测 Apifox 的 `--remote-debugging-port` 落在启动器进程上，端口上只有 `renderer/dexie-host` 这类隐藏辅助 view（`Page.enable` 都不返回），真正的主窗口在另一个进程里、没有调试端口。这种情况不会注入任何东西，`enhance` 的返回值里会带 `hint` 说明原因，别误以为是插件坏了。
- **CDP 端点只在进程启动时刻存在** —— A 类目标「以增强模式打开」必然意味着它重启一次，这不是缺陷而是协议事实
- **B 类目标不重启，还原时也不重启**：它本来就是你自己的调试态，我们只是搭车；还原只摘注入
- **重启有数据风险**：退出走三级降级（AppleScript → SIGTERM → SIGKILL），首次会请求 macOS「自动化」授权；编辑器类应用请先保存
- **必须给子进程一份干净环境**：宿主从终端启动时会继承 `NODE_OPTIONS`（常被开发工具写成 `--require ...shim.cjs`）一类变量，目标应用也是 Electron，会照单全收。实测带上它之后 Obsidian 的子进程全部起不来，表现为「应用拉起来了但调试端口永远不就绪」。`launcher.spawnEnv()` 负责剔除并补全 `PATH`
- **进程枚举不能失败得太安静**：`ps` 在受限环境下会 EPERM。若把它当作「应用没在运行」，就会重复拉起 → 撞单实例锁 → 新进程自杀 → 端口永不就绪。现在有 `pgrep` 兜底，且两条路都不通时**拒绝增强**而不是硬来
- **扫描缓存要带判定逻辑版本**：缓存键只含 mtime/size 时，改了识别规则却仍返回旧结论（实测控制台把 Doubao 显示成 Electron）。改判定规则必须把 `DETECT_VERSION` +1
- CDP 端口本身无鉴权（协议限制），端口段固定 9600-9699 只缓解不根治；交付形态建议切 `--remote-debugging-pipe`
- 纯原生应用（微信主程序、QQ 原生部分等）没有可附着的渲染进程，无法支持
- 未开 App Sandbox ⇒ 无法上架 Mac App Store

## 工程结构

pnpm workspace 管理的 monorepo（根目录 `pnpm-workspace.yaml`）：

```
cdp-enhancer/
├── apps/
│   └── desktop/                  Electron 外壳（主进程 + 控制面 + CLI 共生）
│       ├── package.json          name=@cdp-enhancer/desktop，main=src/main/index.js
│       ├── electron-builder.yml  打包配置（路径相对本目录）
│       ├── src/
│       │   ├── shared/          常量、脱敏日志（被 main / cli 共用）
│       │   ├── main/
│       │   │   ├── scanner.js    三级目标扫描 + 端口归属校验
│       │   │   ├── launcher.js   三级降级退出 / 带参拉起 / 幂等分支
│       │   │   ├── cdp-client.js 逐 target 直连 + inactive 自动激活重试
│       │   │   ├── injector.js   清理 → 注入 → 回读校验 → loadEventFired 重挂
│       │   │   ├── payload.js    载荷组装（清理 + 幂等守卫 + 占位符替换）
│       │   │   ├── control-plane.js  HTTP 控制面（token / Origin 校验）
│       │   │   ├── session.js    多目标会话管理 + target 轮询
│       │   │   ├── plugin-host.js manifest 校验 + 能力授权 + 热重载
│       │   │   └── index.js      Electron 主进程（Tray 常驻）
│       │   ├── preload/index.cjs contextBridge
│       │   └── cli.js            CLI 入口（与外壳共用同一套引擎）
│       ├── plugins/              内置示例插件 ×2（随应用分发，运行时加载）
│       ├── resources/            构建期同步进来的产物（overlay.iife.js + console/）—— 不入库
│       └── scripts/sync-assets.mjs  把两个 Vite 子包的产物拷进 resources/
├── packages/
│   ├── overlay/                  @cdp-enhancer/overlay：注入浮层（Vue 3 → 单文件 IIFE）
│   ├── console/                  @cdp-enhancer/console：控制台 UI（Vue 3 + Vite）
│   ├── plugin-sdk/               @cdp-enhancer/plugin-sdk：插件页 SDK（definePage / composables / vue-shim）
│   └── plugin-toolkit/           @cdp-enhancer/plugin-toolkit：插件脚手架 / 构建 / dev CLI
├── test/
│   ├── e2e.js                    端到端验证（74 项断言，Chrome 靶子）
│   ├── plugin-admin.mjs          插件宿主断言（manifest 校验 / 能力授权 / 热重载）
│   └── plugin-assets.mjs         插件静态服务断言（免 token 资产 / 防路径穿越）
└── tools/scan-targets.py         独立扫描工具（Python 版）
```

两个 Vue 子包各产出到自己的 `dist/`，由 `pnpm build:assets` 统一同步进 `apps/desktop/resources/`，
再被 Electron 在 dev 与打包后读取（`app.getAppPath()/resources`）。

常用命令（根目录执行）：

```bash
pnpm install           # 一次装全部 workspace 依赖
pnpm build             # 构建 overlay + console，并同步产物到 resources/
pnpm app               # 启动 Electron 控制台（= 进 apps/desktop 跑 electron .）
pnpm e2e               # 先构建插件与 overlay，再跑端到端
```

## 验证

```bash
pnpm e2e
```

用临时 profile 的 Chrome 当靶子（用完即杀，不碰你正在跑的应用），覆盖 74 项断言：
端口归属校验（含严格门槛）、视图角色判定与 origin 解析（纯函数）、页面源白名单（伪造源被拒 / 登记后放行 / 摘掉即撤销）、
附着、注入、Shadow DOM 封闭性、隔离世界、上行通道、异常可见性、刷新/跳转重挂、幂等性、
视图角色隔离（aux 不渲染面板不跑插件）、插件执行与存储、增强态落盘与崩溃对账。

> 调试渲染问题时可以加 `CDE_SHOT=/tmp/console.png` 启动宿主，它会自动截一张控制台画面。
> 需要登录 macOS 桌面会话才能跑 GUI；无头/受限环境里 Electron 的 GPU 子进程可能起不来，
> 加 `--no-sandbox --disable-gpu` 可以绕过（仅调试用，不要写进分发配置）。

## 分期状态

| 阶段 | 状态 |
|---|---|
| P0 通道闭环（扫描→重启→注入→重挂→还原） | ✅ 真机验收（Obsidian） |
| P1 控制面 + token + 双向通信 + 失败可见性 | ✅ |
| P2 插件系统（manifest + capability + 热重载） | ✅ |
| P3 Electron 外壳 + 控制台 UI + Tray | ✅ |
| P3+ 打包分发（electron-builder、公证、登录项） | 待做 |

## 使用风险与免责

- 本工具会**优雅退出并以增强模式重启目标应用**，重启前请保存工作；增强态虽落盘可恢复，但无法保证在所有应用的任意状态下都无损
- 只在你拥有使用权的应用上、以合法目的使用；不要用它做违反目标应用服务条款或当地法律法规的事
- 本项目与所增强的应用官方无关；软件按「现状」提供（见 LICENSE），作者不对使用本工具造成的任何损失负责

## 许可

[MIT](LICENSE)。设计思路受到同类工具（WorkDaddy 等）公开实践的启发，一并致谢。
