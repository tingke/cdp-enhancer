# cdp-enhancer · 设计文档 v2

> 设计吸取了同类封闭式增强工具公开版本的实践经验与踩坑教训；文中标注「实测」的结论均在本机复现验证。
> v2 推翻了 v1 的两条核心假设，修订依据均来自生产环境踩坑记录，不是推演。

---

## 0. 修订清单

| # | 项目 | v1 方案 | v2 方案 | 依据 |
|---|---|---|---|---|
| 1 | 刷新后重挂 | `Page.addScriptToEvaluateOnNewDocument` | `Page.loadEventFired` 事件 + 主动重注入 | 持久注册会跨进程重启累积旧版本；旧注册先执行并占住幂等守卫，**导致新代码永远被拦截** |
| 2 | 反向通信 | `Runtime.addBinding` | 本地 HTTP 控制面 + token 鉴权 | 实现更简单，且顺带补上 v1 缺失的鉴权 |
| 3 | target 覆盖 | `Target.setAutoAttach` + sessionId 路由 | `/json/list` 枚举 + 逐 target 直连 | 单连接 + id 路由足够，少一层协议复杂度 |
| 4 | 端口策略 | 随机高位端口 | 固定段位 + **端口归属校验** + 持久化 | 同类工具曾把注入发进 Antigravity（任意 Chromium 被误认） |
| 5 | 失效恢复 | 未考虑 | `tab inactive` 自动激活重试 | 窗口失焦/最小化时，`Input.*`、`Page.reload`、截屏被 CDP 直接拒绝 |
| 6 | 插件形态 | 纯双端 JS | manifest 声明 + 可选 JS 入口 | 兼取声明式的可校验性与代码的灵活性 |
| 7 | 应用外壳 | CLI 脚本 | Electron 外壳 | 自带 Node 运行时，补上同类工具「要求用户自己装 Node」的短板 |
| 8 | 注入失败可见性 | 未考虑 | 强制 `exceptionDetails` 检查 + DOM 回读双确认 | `Runtime.evaluate` 的页面异常不会产生 protocol error，会被误判成功 |

---

## 1. 定位与约束

### 1.1 产品定位

开放式桌面端增强工具：扫描本机所有可注入应用 → 用户勾选 → 以增强模式打开 → 注入浮层 → 插件提供具体功能。

### 1.2 不可动摇的约束

| 约束 | 含义 |
|---|---|
| 零重签名 | 不修改目标 `.app` bundle 任何字节 |
| 零侵入 | 不修改目标进程内存（排除 hook / DYLD 注入） |
| 仅渲染进程 | 入口只能是官方 CDP 通道 |
| 必须由本工具拉起 | CDP 端点只在进程启动时刻存在，「事后附加」物理上不存在 |

第四条是整件事的钥匙，也决定了「以增强模式打开」这个产品措辞——按钮上不写「注入」，写「以增强模式打开」，让用户预期到应用会重启一次。

### 1.3 关键取舍：为什么用 Electron 做外壳

同类工具的形态是「bash 脚本 + 用户自备 Node」，好处是包体极小（几 MB），代价是**依赖用户机器上已有 Node**，找不到就弹通知让用户去装。这对开发者无感，对普通用户是硬门槛。

本工具要做用户友好的独立 app，所以选 Electron：

| 维度 | Electron 外壳 | Tauri 外壳 | bash + 系统 Node |
|---|---|---|---|
| 自带 JS 运行时 | 是（内置 Node） | 否（需 externalBin） | 否（用户自备） |
| 控制台 UI 技术栈 | Vue 3 直接复用 | 需 Rust 胶水层 | 无原生窗口 |
| daemon 常驻 | 主进程 + Tray | 需 sidecar | launchd |
| 包体 | ~120 MB | ~10 MB | ~5 MB |
| 跨平台 | 一致 | 一致 | 需重写两套 |

代价是包体大一个数量级。可接受——目标用户是「想让手头应用更好用的人」，不是「在意 100MB 的人」。

---

## 2. 架构总览

```
┌──────────────────────────────────────────────────────────┐
│  cdp-enhancer.app  (Electron)                            │
│                                                          │
│  主进程 ─────────────────────────────────────────────   │
│    ├── 扫描器        发现 A/B/C 三级目标                 │
│    ├── launcher      退出 + 带参拉起 + 归属校验          │
│    ├── 会话管理      Map<appId, CdpSession>             │
│    ├── 注入引擎      evaluate 清理 + 注入 + 回读校验      │
│    ├── 控制面服务    HTTP + token（47311）               │
│    └── 插件宿主      manifest 校验 + 载荷组装 + 热重载    │
│                                                          │
│  渲染进程 ───────────────────────────────────────────   │
│    控制台 UI（Vue 3）：应用列表 / 插件管理 / 实时日志      │
│                                                          │
│  Tray 常驻：关闭窗口不退出，增强会话保持                  │
└──────────────────────────────────────────────────────────┘
        │                          ▲
        │ CDP WebSocket            │ HTTP /api/*（带 token）
        ▼                          │
┌──────────────────────────────────────────────────────────┐
│  被增强应用 A（渲染进程）                                 │
│    └── 注入浮层（Vue 3 IIFE + Shadow DOM）               │
├──────────────────────────────────────────────────────────┤
│  被增强应用 B（渲染进程）                                 │
│    └── 注入浮层                                          │
└──────────────────────────────────────────────────────────┘
```

**两条通道，方向相反，互不承担对方职责：**

- **下行（Node → 页面）**：CDP WebSocket。注入代码、触发操作、读取 DOM 状态。
- **上行（页面 → Node）**：本地 HTTP。浮层按钮点击、数据回传、插件请求宿主能力。

注：控制面是**单实例多路复用**，所有被增强的页面连同一个端口，用 `targetId` 区分。同类封闭式工具是每个 profile 一个端口段，那是固定客户端场景的简化；开放式多目标用单端口更合适。

---

## 3. 目标发现与归属判定

### 3.1 三级分类

| 分级 | 判定依据 | UI 处理 |
|---|---|---|
| **A · 可增强** | `Frameworks/Electron Framework.framework` 或 `Resources/*.asar` 或 `Frameworks/* Helper (Renderer).app` 或框架二进制含 `Chrome/x Electron/y` 特征串 | 可勾选，展示内核版本 |
| **B · 已在调试态** | 进程命令行已含 `--remote-debugging-port` / `--remote-debugging-pipe`，且 `/json/version` 可达 | **零重启**直连，最优路径 |
| **C · 不可用** | 原生 AppKit / 系统组件 | 灰显 + 一行原因说明 |

判定必须用**多重特征交叉**，不能只看目录名。实测教训：
- QQ 的框架目录叫 `QQNT`
- ChatGPT 的框架叫 `Codex Framework`（OpenAI 把 Electron 整个改名，靠 `NSPrincipalClass = BrowserCrApplication` 露馅）

参考实现：`tools/scan-targets.py`（已验证，命中 47 个 `.app` 中的 11 个）。

### 3.2 端口归属校验（强制）

**这是同类工具用血换来的教训**：早期版本把任意 Chromium 当目标，实际把注入发进了 Antigravity（Google 的 AI IDE，同端口）。

每个候选端口必须通过双重校验才可使用：

```
1. GET /json/version
   → Browser / User-Agent 必须包含目标应用的特征标识
2. GET /json/list
   → 必须存在归属匹配的 page target
```

两步都过才算命中；只过第一步说明端口开着但不是我们的目标。

### 3.3 target 归属判定

对每个 page target 打分，只有高分才注入：

| 信号 | 权重 | 说明 |
|---|---|---|
| URL 含目标 `.app` 包路径 | 强 | `file:///Applications/Xxx.app/...`（注意 `%20` 要还原成空格再匹配） |
| URL 域名匹配 | 强 | 应用自有域名 |
| 标题匹配 | 弱 | 仅在同一 profile 已绑定端口时可用；未绑定时禁用，否则会误连同族应用 |
| 已存在本单位注入标记 | 排除 | 说明是别的会话注入的，不得覆盖 |
| 检测到本单位历史误注入 | 仅清理 | 清理 DOM 节点，不执行任何新注入 |

### 3.4 自我保护

扫描结果**必须排除本工具自身**。否则用户手一抖重启了自己，整个会话当场断掉。

判定方式：比对 `process.execPath` 所属的 `.app` 路径，以及本工具自己的 bundleId。

---

## 4. 启动与生命周期

### 4.1 端口分配

```
CDP 端口池：9600 – 9699（每个被增强应用分配一个，持久化到 state.json）
控制面端口：47311（单例，持久化）
```

选择顺序：已持久化的端口 → 池内第一个空闲 → 报错并提示。

### 4.2 幂等分支（关键优化）

幂等分支（同类工具验证过的形态，直接采纳）：

```
if 目标已开着调试端口（且归属校验通过）:
    直接附着注入         ← 零重启
else:
    优雅退出 → 带参拉起 → 等端口就绪 → 附着注入
```

对开发者用户（本来就开着调试端口）体验好一个量级。

### 4.3 优雅退出三级降级

```
1. AppleScript quit         最优雅，能触发应用的保存流程
   ↓ 失败 / 超时 5s
2. SIGTERM
   ↓ 等待 5s
3. SIGKILL                  最后手段，可能丢未保存数据
```

**TCC 坑**：第 1 级需要「自动化」权限授权，首次调用会弹系统对话框。必须：
- 首次启动时预引导，配图文说明用户该点哪个按钮
- 授权被拒时静默降级到第 2 级，不要卡住
- UI 上对「有未保存状态风险」的应用（编辑器、设计工具）显示更强警示

### 4.4 常驻与还原

- 关闭窗口 → 隐藏到 Tray，主进程继续持有增强会话
- 真正退出时，按 `state.json` 里的增强态清单逐个还原（可选重启回普通模式）
- 登录项：`app.setLoginItemSettings({ openAtLogin })`，让 Tray 常驻

---

## 5. 注入引擎

这是 v2 改动最大的模块，v1 的 `src/enhancer.js` 需要重写。

### 5.1 注入策略（推翻 v1）

**不使用 `addScriptToEvaluateOnNewDocument`。**

持久注册的问题同类工具早有记录：它会在浏览器里持久化注册，多次重启会叠加旧版本；旧注册先执行并占住幂等守卫变量（如 `window.__wbsWidget`），导致新代码被拦截。

改用：

```
1. Runtime.evaluate  清理表达式
   └── 不调用旧版本的 destroy（防止旧版清理逻辑有 bug 清不干净）
   └── 直接删除所有已知 DOM 节点 + delete 全局守卫变量
2. Runtime.evaluate  最新载荷
   └── 载荷顶部自带同样的暴力清理 + 幂等守卫，可安全反复注入
```

「刷新后重挂」的职责改由事件承担（见 5.3）。

### 5.2 失败可见性（强制）

`Runtime.evaluate` 有两条静默失败路径，都必须显式处理：

```js
// 路径一：页面内抛异常 → CDP 不产生 protocol error
result.exceptionDetails
  → 记录 exception.description || exception.value || exceptionDetails.text
  → 写诊断快照到磁盘

// 路径二：脚本执行了但没挂载成功（DOM 还没就绪）
Runtime.evaluate 检查 { root: !!document.querySelector('.xxx-root'),
                        widget: !!window.__xxxWidget }
  → 双确认通过才算成功
```

重试节奏（本机实测值）：

| 来源 | 检查次数 | 间隔 |
|---|---|---|
| 手动触发（用户点按钮 / launcher） | 5 次 | 首次 120ms，之后 300ms（总约 1.3s） |
| 自动触发（事件驱动） | 1 次 | 120ms |

失败后 700ms 补试一次，标记为 `-retry` 避免无限递归。

### 5.3 事件订阅

连接建立后立即：

```js
Page.enable()
Runtime.enable()
Network.enable()
```

订阅并响应的事件：

| 事件 | 动作 |
|---|---|
| `Page.loadEventFired` | **重新注入**（替代持久注入的核心机制）+ 恢复已保存的主题状态 |
| `Page.frameNavigated` | 触发状态同步 |
| `Runtime.exceptionThrown` | 采集注入脚本的异常（诊断模式下） |
| `Runtime.consoleAPICalled` | 采集渲染进程日志，给插件开发者用 |

### 5.4 节流与补种

v1 完全没有考虑节流，但节流本身有个反直觉的坑：

```
节流规则：抑制 connect 与 page-load 在 1s 内连发的重复注入（防闪烁）
例外：manual 来源（用户显式触发 / launcher 调用）恒不节流
```

**同类工具的线上事故**：launcher 检测到 CDP 后调 `/api/inject`，结果被 1.5s 节流跳过，而页面此时又不会再触发补种——于是**多台用户机器上悬浮按钮直接消失**，且无法自愈。

所以：被节流跳过的**自动**注入，必须在 1.5s 后补种一次（载荷幂等，补种安全）。

### 5.5 `tab inactive` 处理

Electron 窗口失焦 / 最小化 / 被遮挡时，页面 lifecycle 变为 `inactive`，以下 CDP 命令会被**直接拒绝**：

- `Input.*`（所有模拟输入）
- `Page.captureScreenshot`
- `Page.reload`

统一在命令发送层拦截：

```js
cdpSend(method, params, retry = 0)
  .catch(e => {
    if (retry < 1 && /inactive/i.test(e.message)) {
      return cdpActivatePage()      // Page.setWebLifecycleState { state: 'active' }
        .then(() => cdpSend(method, params, retry + 1));
    }
    throw e;
  })
```

调用方无感，不需要各自处理。

### 5.6 载荷组装

载荷在注入时做**占位符替换**，而不是运行时探测：

```
__XXX_API__        → http://127.0.0.1:<控制面端口>
__XXX_API_TOKEN__  → <本次会话令牌>
__XXX_VERSION__    → <宿主版本>
__XXX_TARGET_ID__  → <目标标识>
__XXX_CAPS__       → <该目标的可用能力，JSON>
```

好处：单一 bundle 支持多目标，端口和令牌不硬编码。

---

## 6. 控制面通信

### 6.1 为什么放弃 `Runtime.addBinding`

v1 用 CDP binding 做页面 → Node 的回传。同类工具的做法更简单：

- 宿主起一个本地 HTTP 服务（带 token）
- 注入时把端口和 token 写进载荷
- 页面内直接 `fetch('/api/...')`

优点：
1. 不需要管理 binding 注册与生命周期
2. **天然多路复用**——N 个被增强应用连同一个控制面，用 `targetId` 区分
3. 顺带补上鉴权（v1 的控制通道是完全裸奔的）

### 6.2 强制安全措施

| 措施 | 值 |
|---|---|
| 绑定地址 | `127.0.0.1`，**绝不允许** `0.0.0.0` |
| 鉴权 | 每次会话随机生成 token，注入时下发，请求必须带 |
| Origin 校验 | 拒绝非预期 Origin 的请求 |
| 端口 | 固定 47311，被占用时在相邻段重选并持久化 |

CDP 端口本身仍然无鉴权（协议限制），但控制面必须有——这是 v1 的漏洞。

### 6.3 API 形态

```
GET  /api/status                      宿主与所有会话状态
GET  /api/targets                     已增强目标列表
POST /api/inject      { targetId }    手动重新注入
POST /api/plugin/...                  插件能力调用
GET  /api/logs?tail=N                 日志尾部
```

日志输出必须做脱敏（token、Authorization header、cookie）。

---

## 7. 插件系统

### 7.1 形态：声明 + 可选代码

同类封闭式工具选了纯声明式 JSON（manifest + schema 校验），安全、可校验、兼容可控，但表达能力受限。v1 选了纯 JS，灵活但没约束。

v2 兼取：

```
plugins/<plugin-id>/
├── manifest.json     必需，声明式，JSON Schema 校验
├── page.js           可选，运行在注入页面内
└── main.js           可选，运行在宿主 Node 侧
```

```json
{
  "id": "com.example.force-dark",
  "name": "强制深色",
  "version": "1.2.0",
  "apiVersion": 1,
  "requires": {
    "minAppVersion": "0.2.0",
    "capabilities": ["page.dom", "ui.panel", "storage"]
  },
  "match": {
    "apps": ["md.obsidian"],
    "urls": ["app://obsidian.md/*"]
  },
  "world": "isolated",
  "entry": { "page": "page.js" }
}
```

只有 `manifest.json` 的插件就是纯声明式自动化（低风险档）；带 JS 入口的是高能力档。

### 7.2 能力声明驱动授权

借鉴同类工具 `requires.capabilities` 的思路：宿主**按声明授予 API**，而不是给全量。

| capability | 授予的能力 |
|---|---|
| `page.dom` | 读写 DOM |
| `page.css` | 往宿主 `<head>` 注入 / 更新 / 移除插件样式（v4） |
| `page.main` | 主世界执行，可读写页面 JS 变量（需 manifest 显式 `world: "main"` 且 `confirmMainWorld: true`，再加运行时用户授权） |
| `ui.panel` | 创建浮层面板 / toast |
| `ui.menu` | 注册功能页、面板首页快捷操作（`ui.quickAction`，v4） |
| `shortcut` | 注册 / 注销快捷键（v4） |
| `storage` | 插件私有持久化空间 |
| `net` | 发网络请求 |
| `cdp` | main 侧插件拿到框架的 live CDP 句柄 `ctx.cdp(appId)`（v4） |
| `fs` | 已登记为合法 capability，但尚无对应 API 字段（暂勿依赖） |

> v4 起的最终能力表以 [文档站 · 插件系统概览](../website/plugin/index.md) 与
> [manifest 参考](../website/plugin/manifest.md) 为准；本节保留设计演进记录。

未声明的 capability 对应的 API 对象**不存在**（而不是存在但拒绝调用），让插件尽早暴露问题。

### 7.3 `world` 默认值

| 值 | 能力 | 风险 |
|---|---|---|
| `isolated`（默认） | 改 DOM、注入浮层、监听事件 | 低，页面代码碰不到插件 |
| `main` | 以上全部 + 读写页面自身 JS 状态 | 高，插件与页面共享全局，互相可篡改 |

选 `main` 需 manifest 显式 `world: "main"` 且 `confirmMainWorld: true`，并在首次加载时经用户运行时授权（决定落盘 `plugin-grants.json`，可在控制台撤销；无 UI 的 CLI 环境保持 pending、不进注入载荷，见附录 F）。绝大多数插件不需要它。

### 7.4 热重载

v2 的注入机制天然支持：插件目录被 watch，变更后重新组装载荷 → 触发一次注入（清理 + 重注入）→ 页面内立即生效，无需刷新。

同一机制用于框架自身更新和插件更新，只有一条代码路径。

### 7.5 脚手架

`pnpm plugin:new` 生成骨架 + 带 JSDoc 的 API 类型声明。没有这个，用户面对空白文件不知道从哪下手。

---

## 8. 打包与分发

### 8.1 硬约束

| 项 | 要求 | 原因 |
|---|---|---|
| App Sandbox | **必须关闭** | 沙箱内无法 spawn 外部应用、无法监听本地端口 |
| Mac App Store | **不可上架** | 沙箱要求的直接后果 |
| 签名 | 开发期 ad-hoc（`codesign -s -`），分发需开发者证书 + 公证 | — |
| GUI 环境变量 | spawn 时用绝对路径 + `shell: false` | Finder 启动的 app 拿不到 shell 的 `PATH` |
| TCC 权限 | 首次需引导授权「自动化」 | AppleScript 退出其他应用的前置条件 |

### 8.2 目标应用兼容性

| 目标类型 | 处理 |
|---|---|
| Electron（A 类） | 完整支持 |
| CEF 内核（如剪映 VideoFusion） | 支持，但需实测 target 结构 |
| 原生壳 + 内嵌 CEF（如微信小程序容器 `WeChatAppEx`） | 未验证，需单独探 |
| 纯原生（微信主程序、QQ 桌面版原生部分） | 不支持，UI 上明确标注 |

---

## 9. 工程结构

```
cdp-enhancer/
├── package.json
├── electron-builder.yml
├── docs/DESIGN.md                  本文档
├── src/
│   ├── main/                       Electron 主进程
│   │   ├── index.js                生命周期、Tray、窗口
│   │   ├── scanner.js              三级目标扫描
│   │   ├── launcher.js             退出/拉起/归属校验
│   │   ├── session.js              Map<appId, CdpSession>
│   │   ├── injector.js             清理 + 注入 + 回读校验 + 事件订阅
│   │   ├── control-plane.js        HTTP + token
│   │   └── plugin-host.js          manifest 校验 + 载荷组装 + watch
│   ├── preload/index.js            contextBridge
│   └── shared/                     主/渲染共用：常量、类型、schema
├── console/                        控制台 UI（Vue 3 + Vite）
├── overlay/                        注入浮层（Vue 3 → 单文件 IIFE）
├── plugins/                        用户插件目录
├── tools/scan-targets.py           独立扫描工具（已实现，可移植为 scanner.js）
└── test/
```

### 9.1 现有代码复用清单

| 文件 | 处置 |
|---|---|
| `src/util.js` | 保留，扩充日志脱敏 |
| `src/launcher.js` | 改造：加端口归属校验、三级降级、幂等分支 |
| `src/cdp-client.js` | 改造：去掉 sessionId 路由，改逐 target 直连 + `cdpSend` 重试层 |
| `src/enhancer.js` | **重写**：注入策略整体推翻（第 5 节） |
| `src/payload.js` | 改造：加占位符替换 |
| `src/index.js` | 重写为 Electron 主进程入口 |
| `overlay/` | 保留，作为注入浮层基础（已验证可构建单文件 IIFE） |
| `test/e2e.js` | 保留，扩充注入失败路径的用例 |
| `tools/scan-targets.py` | 保留，效果验证过 |

---

## 10. 分期

| 阶段 | 目标 | 验收标准 |
|---|---|---|
| **P0** | 通道闭环 | 扫描出目标 → 选中 → 以增强模式重启 → 浮层出现 → **刷新后自动重挂** → 退出还原。无插件、无控制台 UI，用 Obsidian 当靶子 |
| **P1** | 通信与控制面 | HTTP 控制面带 token；浮层按钮点击能回调宿主；`exceptionDetails` + DOM 回读校验全部到位；多目标会话共存 |
| **P2** | 插件系统 | manifest 校验 + capability 授权 + page 侧插件 + 热重载；至少三个示例插件 |
| **P3** | 产品化 | Electron 控制台 UI、Tray 常驻、退出还原、TCC 引导、签名打包 |

P0 必须先做，因为第 5 节的所有机制（清理策略、回读校验、事件驱动重挂）都要在这阶段验证。这些是真问题发生的地方。

---

## 11. 风险清单

| 风险 | 等级 | 应对 |
|---|---|---|
| 开放式扫描误判，注入到非目标应用 | 高 | 端口归属 + target 归属双重校验；未命中只清理不注入 |
| 目标应用版本升级后结构变化，注入失败 | 高 | 回读校验 + 诊断快照；失败要显式可见，不能静默 |
| 未保存数据被强制退出丢失 | 高 | 三级降级；对编辑器类应用显示强警示；默认可选「不重启」分支 |
| TCC 授权被拒导致退出失败 | 中 | 静默降级到 SIGTERM；引导文案讲清楚 |
| 控制面被本机其他进程访问 | 中 | 仅绑 127.0.0.1 + token + Origin 校验 |
| 插件恶意代码读取页面敏感数据 | 中 | 默认 isolated world；capability 声明；`main` 需 manifest 显式声明 `confirmMainWorld: true` 并获运行时用户授权 |
| 包体过大（~120MB） | 低 | 接受；若不可接受改用 Tauri + externalBin 自带 Node |

---

## 附录：同类封闭式工具的取舍与本工具的差异

| 维度 | 同类封闭式工具 | cdp-enhancer |
|---|---|---|
| 目标范围 | 封闭：WorkBuddy / CodeBuddy 四个客户端 | 开放：全机扫描 |
| 目标选择 | 编译期写死 | 运行期用户勾选 |
| 外壳 | bash + 用户自备 Node | Electron（自带 Node） |
| 控制面 | 每 profile 一个端口段 | 单端口多路复用 |
| 插件形态 | 纯声明式 JSON | 声明 + 可选 JS |
| 常驻 | launchd LaunchAgent | Tray + 登录项 |
| 借鉴点 | 注入策略、端口校验、节流补种、tab inactive、失败可见性 | — |

同类工具的封闭式设计让它可以写死端口段和 target 判定规则；本工具做开放式，第 3 节的归属判定是必答题而不是加分题。

---

# 附录 B · 实现阶段实测补充（2026-09-11）

设计文档的前半部分是推演，这一节全部是**跑起来之后**才暴露的事实。改这块代码前先读这一节。

## B.1 被实测推翻或修正的设计

| 原设计 | 实测结论 |
|---|---|
| 归属校验 = UA 命中 + 路径命中 | **不够**。① 比对必须大小写不敏感（Electron 应用 UA 里产品名是小写，如 `obsidian/1.12.7`）；② 浏览器类目标（Chrome / Edge）的 URL 与 UA 里**都没有**自家产品名，需要补一条「Chromium 大版本指纹」信号；③ 复用别人开着的端口时门槛要更高（见 B.2） |
| 会话只留在内存 | **不够**。宿主崩溃后目标应用会一直带着调试端口跑，且没有任何记录能说明该还原谁。需要落盘登记 + 启动时对账（`SessionManager.persistRegistry()` / `reconcile()`） |
| 还原 = 退出并重开 | **B 类目标不能这样**。它的调试端口不是我们开的，是用户自己的调试态；还原只能摘注入，绝不重启 |
| 扫描缓存键 = 路径 + mtime + size | **不够**。改识别规则后旧缓存仍返回错误结论（实测把 Tauri 应用 Doubao 显示成 Electron）。缓存必须带 `DETECT_VERSION`，改规则就 +1 |
| `{...process.env}` 传给目标应用 | **有坑**。宿主从终端启动时会继承 `NODE_OPTIONS`（开发工具常写成 `--require ...shim.cjs`），目标应用也是 Electron 会照单全收 → 子进程全崩、端口永不就绪。必须走 `spawnEnv()` |

## B.2 端口归属的多重信号与门槛

| 信号 | 分值 | 说明 |
|---|---|---|
| 产品名 token 出现在 UA 或页面 URL | +2 | token 来自 name / bundleId / bundleName / 可执行名 / bundleId 尾段，并剔除 `chrome`、`app`、`client` 这类泛词 |
| 页面 URL 含目标包路径 | +3 | 最强的信号（`file:///Applications/X.app/...`） |
| 页面标题含应用名 | +1 | 辅助 |
| Chromium 大版本与扫描结果一致 | +2 | 浏览器类目标的唯一可用信号 |

- 默认门槛 **2 分**：适用于「端口是我们自己开出来的」场景，校验只作 sanity check。
- **复用端口门槛 3 分**：端口不是我们开的，有可能是完全另一个应用，不接受「仅内核版本相同」这一条证据。

## B.3 环境与进程枚举

- **`ps` 会 EPERM**（沙箱 / 受限环境）。一旦失败被当成「应用没在运行」，就会重复拉起 → 撞单实例锁 → 新进程自杀 → 端口永不就绪，而且报错是「端口 X 未就绪」，完全指不到真因。
  → `listProcesses()` 必须有 `pgrep -fl .` 兜底；两条路都不通时 `scanner` 标记 `processInfoUnavailable`，`SessionManager.enhance` **直接拒绝**而不是硬来。
- **祖先进程保护**：本工具可能跑在某个 Electron 宿主内部（或被别的注入工具拉起来）。那个宿主必然出现在祖先链上，注入它等于切断自己。用 pid 判定（`ancestorPids()`）比按 bundleId 硬编码可靠；`ps` 不可用时至少保住 `process.ppid` 这一跳。
- **`CODEBUDDY_*` 类变量会把子进程也带进沙箱**：`spawnEnv()` 里连同 `NODE_OPTIONS` 一起剔除。

## B.4 会话生命周期

- **死亡检测**：端口连续 3 次（约 6s）不可达、或记录的 pid 已消失 → 摘掉会话并释放端口占用。
  不做的话会「僵死」：会话留在列表里，用户再点「以增强模式打开」会走 `already` 分支直接返回，什么都不发生。
- **失败回滚**：如果是在「已经把它退掉、带调试参数重新拉起」之后才发现归属校验不通过，必须把它回滚成普通模式。否则用户的应用就停在「开着调试端口、却没被增强、也没记录可还原」的中间态。
  回滚时用 `pidOnPort()` 从端口反查真实 pid —— spawn 返回的 pid 不可靠（应用可能 re-exec 或转交给已有实例）。

## B.5 增强态的持久化与对账

```
state.json
├── controlPort / controlToken / controlPid   控制面（0600，CLI 的 `host` 子命令靠它连上）
├── apps.<id>.port                            端口预留（避免反复换端口）
└── enhanced.<id> = { name, path, execPath, bundleId, port, pid, startedAt }
                                              已增强清单（用于崩溃恢复）
```

启动时 `reconcile()`：pid 已死 → 丢记录；进程还在 → 连上去把注入摘干净，并把该应用列入 `orphans`，
控制台顶部显示橙色告警条提供「还原为普通模式」。**注入被自动清理、但进程状态不擅自改动。**

## B.6 验收记录

| 项 | 结果 |
|---|---|
| `npm run e2e`（Chrome 临时 profile 靶子） | 57/57 通过 |
| 真机：Obsidian 1.13.7（Electron 39.8.3 / Chromium 142）B 类零重启附着 | ✅ 页面内 `.cde-root`=1，浮层 + 2 个 page 插件全部渲染 |
| 真机：还原 | ✅ `injectionCleaned: true, relaunched: false`，Obsidian 存活、残留 0 |
| 控制台渲染 | ✅ 截图确认（应用列表 / 插件 / 日志） |
| 真机：即时设计（Electron 29.4.6 / Chromium 122）多 BrowserView | ✅ 症状定位 → v2.1 修订（见 C 节） |

---

## C. v2.1 修订（2026-09-11 实机）

起因：用户截图反馈「打开即时设计和 Apifox，怎么有 2 个弹窗」。截图里能同时看到一个**被裁掉一半**的面板（顶部标签条位置）和一个**完整但报 Failed to fetch** 的面板（主内容区）。

### C.1 一个窗口 = 多个 page target

逆向 `/Applications/即时设计.app/Contents/Resources/app.asar` 确认其结构：

```
BrowserWindow
├── tabBarView      : BrowserView → file://…/desktopTabBar.html      ← 高约 40px
├── view（每个标签）: BrowserView → https://js.design/…             ← DEFAULT_ORIGIN = 'https://js.design'
└── popupPanelView  : BrowserView → file://…（新建文件菜单 / 历史菜单）
```

每个 BrowserView 在 CDP 里都是独立的 page target，而 `#syncTargets` 对端口上**所有** page target 一视同仁地注入 ⇒ 同一窗口内叠出多个浮层；标签条那个的浮层主体被 40px 的 view 边界裁掉，只剩标题栏；插件徽标（`bottom:16px`）也落在了标签条上。

**修订**：新增视图角色。每轮同步探测 `{width, height, visibilityState}`，

| 角色 | 条件 | 行为 |
|---|---|---|
| `main` | 可见性优先、**焦点次之**（`document.hasFocus()`）、面积最大（`pickMainView`） | 注入，渲染面板 + 全部插件 |
| `aux` | 其余有尺寸的 view | 注入，不渲染面板；只跑 `scope: "all"` 的插件 |
| `skip` | 隐藏且视口 0×0（`isBlankView`） | **不注入** |

焦点信号是 v2.2 实测补的：即时设计开两个 1440x860 窗口时可见性与面积全打平，main 归属近似随机 —— 用户盯着 workspace，徽标却挂在 fastPreview 上，看起来就是「注入失败」。页面内唯一能区分「用户在看哪个窗口」的信号就是 `document.hasFocus()`；所有窗口都没焦点时（用户在别的应用里）自然退回可见性+面积。

配套：`injector.start({ silent: true })` 先建域不注入 → 探测 → 再决定是否注入；`injectedRole` 记账做到"只在角色变化时重注入"；角色翻转注入源为 `role`（不走节流）。`CDE_PANEL_SCOPE=all` 可退回旧行为。

### C.2 页面源不在白名单 ⇒ 面板 Failed to fetch

控制面 CORS 白名单原本是静态的（`null` / `file://` / `app://` / 本机）。被注入的主内容 view 是 `https://js.design`，浏览器拿不到 `Access-Control-Allow-Origin`，页面侧表现为 **Failed to fetch**、`已附着页面 0 个` —— 浮层挂得上、徽标正常，但面板完全是死的。这是最容易误判成"注入失败"的一种症状。

**修订**：白名单动态化。注入哪个 target 就把 `originOfUrl(target.url)` 登记进 `ControlPlane.allowOrigins`，target 摘掉自动撤销（`#syncOrigins()` 对账）。鉴权仍只看 token —— 白名单只决定"浏览器允不允许读响应"。

v2.2.2 补充：`originOfUrl` 原本对 http/https 之外一律返回 null（以为自定义协议"要么发 Origin: null 要么被静态白名单覆盖"）。实测 **Trae（vscode workbench）发的是真实协议前缀 Origin `vscode-file://vscode-app`**，静态 RE（`null|file://|app://|本机`）接不住、动态白名单又不登记 ⇒ 同样的 Failed to fetch。修法：`originOfUrl` 对带 host 的自定义 scheme（`vscode-file://<host>`、`chrome-extension://<id>`…）返回 `protocol//host`，走动态白名单。

### C.2.1 页面 CSP 拦上行 ⇒ 白名单再对也到不了服务器（v2.2.2 实测 Trae）

修完 C.2 之后 Trae 依然 Failed to fetch —— `curl -H "Origin: vscode-file://vscode-app"` 返回 200，浏览器里却连请求都发不出去。抓 console 才看到真凶：**vscode workbench 的 CSP** `connect-src 'self' solo-remote-file: https: ws:`，不含 `http://127.0.0.1:*`，浮层所有 fetch 在文档 CSP 层就被拒（isolated world 也受文档 CSP 约束）。C.2 的动态白名单是服务端 CORS，根本轮不到出场。

**修订**：`injector.start()` 建 Page 域后立刻 `Page.setBypassCSP({enabled:true})`（DevTools "bypass CSP" 同款）。实测要点：
- ~~当前文档即时生效，不需要 reload~~（v2.2.3 推翻，见 C.2.2：只对「开启后新提交」的文档生效，09-22 的 A/B 实验做在刚拉起的应用上，文档 commit 晚于设置，属于幸存者样本）；
- per-CDP-session：我们的连接断开自动恢复原 CSP，只影响增强会话，不改应用持久状态；
- 旧内核没有该方法时 try/catch 降级 —— 页面若没有拦 127.0.0.1 的 CSP 仍能正常工作。

排查教训：Failed to fetch 是个「三层共用症状」——① 服务端没回 CORS 头（C.2）、② 控制面 403 拒源、③ **文档 CSP 拦 connect-src**。验证顺序应该从里往外：先抓页面 console 看有没有 `Refused to connect ... violates CSP`，再用 curl 仿 Origin 头测控制面，最后才怀疑网络层。

### C.2.2 setBypassCSP 对「reuse 的旧文档」静默无效（v2.2.3 实测 Trae，2026-09-23）

症状：宿主重启后 enhance 重连 Trae（应用本身 22 小时没关、workbench 文档还是老的），注入成功、服务端 Origin 白名单也放行（curl 仿 Origin 200），但浮层→控制面全部 `Failed to fetch`，console 报 `violates CSP directive: connect-src` —— C.2.1 的修复「失效」了。

根因：`Page.setBypassCSP` 的生效条件是**文档在 bypass 开启之后 commit**。对已经提交的旧文档，协议调用返回 `{}`（成功），但实际不产生任何效果。09-22 验证时 Trae 是宿主刚拉起的（文档 commit 晚于设置），所以「即时生效」的结论是以偏概全。佐证：同一文档上先设 bypass 再 `Page.reload`，新文档 commit 后上行立刻恢复 200。

**修订**（`injector.inject()` 内、每次连接至多一次，`page-load` 与重试代不触发）：
- 主世界直接 `fetch(apiBase + '/api/status')` 探测：resolve（含 401/403 等 HTTP 响应）= 上行通，不动；reject = CSP/网络层拦截；
- 探测被拒 → `Page.reload()` 一次，文档在 bypass 下重新 commit，`loadEventFired` 自动重注入；reload 等价于应用内刷新窗口，日志打 WARN 说明原因；
- `cspReloaded` 守卫杜绝 reload 循环；evaluate 本身失败（半死 target）不 reload，交给注入重试链路。

### C.3 隐藏辅助渲染进程会让 CDP 域开不起来

实测 Apifox：`--remote-debugging-port` 落在**启动器进程**上，端口上只有 `renderer/dexie-host` 这类隐藏 view，`Page.enable` 直接不返回（默认 15s 超时）⇒ 每轮轮询打一条 ERROR，还会把半途失败的 rec 留在 `session.targets` 里继续参与角色判定。

**修订**：
- `Page.enable` / `Runtime.enable` / `Page.getFrameTree` 使用 `TIMEOUT.domainEnable = 8s`
- `#ensureDomains()` 失败即记 `skip` 并按 10s 慢节奏重试；`#attachTarget` 失败时把 rec 与连接摘干净
- 探测超时降到 2.5s（`PROBE_TIMEOUT_MS`），空白 view 10s 才重探 —— 不让一个不响应的渲染进程拖住整个同步循环
- `enhance` 返回值带上 `hint`：若一个 view 都没注入成功，直接说明"可能是启动器 + 主进程结构，真正的主窗口不在此端口上"

### C.4 CLI 模式下 main 插件启动失败

`cli.js boot()` 给的 `getSessionsHook` 是 `sessions.status()`（`{sessions, orphans}` 对象），而 `index.js` 给的是 `sessions.status().sessions`（数组）。`host-heartbeat` 插件 `sessions.map(...)` 直接报 `sessions.map is not a function`。

**修订**：统一为 `.sessions`。

---

## D. v2.2 修订（2026-09-14）：浮层收敛为「增强徽标 + 功能面板」

### D.1 起因

原形态是「框架右上角一个状态面板 + 每个插件各自往页面挂浮层」，实际用起来两个问题：

1. **插件功能没有统一入口** —— 便签、签到、元素拾取各自飘在页面上，用户看不出这个应用到底被增强了什么，装了新插件也没有任何迹象；
2. 插件浮层挂在页面 `document.body` 上，只能靠 `all:initial` 那套防御性 CSS 跟页面样式对抗。

参考同类工具的形态（右下角 fab + 带分页签的面板）收敛为：**一枚常驻徽标 + 一个分页签面板**。

### D.2 结构

- 徽标**右下角**常驻、可拖动，点击开合面板（`⌘⇧E` 同效）。v2.2.2 起默认钉在窗口右下角（right/bottom 定位、面板向上生长）：即时设计、VSCode 类、Apifox 等宿主应用喜欢把常驻控件也放右下，浮层占同一侧会盖住它们的入口；钉右下、用相对应式保留向上空间。拖动直接用 left/top 定位，面板向下生长。
- 面板 = 头部 + 分页签 + 分页容器。内置一个「状态」页（原框架面板的内容整体搬进来），其余分页签来自插件。
- 徽标与面板只在 `main` 角色的 view 上渲染，`aux` 连徽标都没有：多 view 应用不会出现多个入口。

### D.3 功能注册表

载荷**序言**（`payload.js`）里建立 `window.__CDE_UI__`：`{ features, register(spec)→unregister, subscribe(cb), open(id) }`。

- **为什么放载荷序言而不是插件运行时**：插件注册顺序由目录名决定，浮层不能假设"注册那一刻我已经在监听"。序言在 overlay bundle 之前建表，浮层挂载即订阅；两边时序冲突由 `subscribe` 的立即回调兜住。
- **生命周期严格等于本次注入**：`nuke()` 与 `cleanupExpression()` 都把它整个删掉 —— 否则上一轮的功能页会变成幽灵分页签。
- `unregister` 按 **id** 匹配而非对象身份：同一 id 重复注册会替换旧记录，按身份比对时先返回的句柄永远注销不掉（实测踩过）。

### D.4 插件侧 API 与取舍

`ui.menu` capability → `api.ui.feature({id,title,icon,order,mount,unmount})` 与 `api.ui.open(id?)`；`mount(root)` 拿到的容器在浮层的**封闭 Shadow DOM** 内。

收益：插件 UI 与页面样式彻底隔离；外观一致；功能可被发现。
代价：插件界面受浮层排版约束（宽度 320px、内容区滚动、切走即卸载）。需要「跟随页面某个元素」的自定义面板仍走 `ui.panel`。

### D.5 插件集合调整

删掉三个纯演示插件（快捷便签 / 宿主心跳 / 增强徽标 —— 徽标已由框架自己做），保留样例插件并新增 `com.cdp-enhancer.element-picker`：常驻的元素拾取功能页，作为 `ui.menu` 的活样例。（部分插件不随仓库分发，不在本文档展开。）

删除走插件宿主自己的「移入回收站」路径（`appSupport/plugins-trash/<id>-<时间戳>/`），不是物理抹除，随时可拷回。

### D.6 v2.2.1 修订（2026-09-14）：顶部锚点 + 角色迁移不被死 target 卡住

实测即时设计暴露两个问题：

1. **徽标钉在可关闭的页面里**：main 落在「工作台」这类副页面，用户关掉它徽标就跟着消失。修复分两层：
   - `#syncRoles` 的域开启/视口探测从**串行 await 改为 `Promise.all` 并行** —— 以前一个半死 target（`Runtime.enable` 等满 8s 超时）会把整轮角色重算卡住，main 迁移被拖到用户失去耐心；并行后最坏一轮只等一个超时周期，关页 → 重选 → 重注入在 2~3s 内完成；
   - 徽标默认位置从左下角改到**左上角**（面板向下生长）：迁移后的落点可预期，也不再与宿主应用自己的左下角状态条打架。
2. 焦点信号（`hasFocus`）参与 main 评分后，main 会跟着用户正在看的窗口走 —— 这是对的，但要配合上面的快速迁移才有意义。

### D.7 v2.2.2 修订（2026-09-22）：右下角锚点 + 徽标可收起 + 面板放大

v2.2.1 的左上角锚点解决了"页面关掉徽标消失"，但让出了右下角给宿主应用自己的常驻控件（VSCode 类 IDE、即时设计的工具面板、Apifox 的协作按钮等），覆盖了用户后续频繁按的入口；面板 320×460 也偏小，状态页列表与插件功能页都要横向滚动条，读着费劲。三件事：

1. **默认位置 → 右下角**：跟同类工具的形态对齐。定位从 `top`/`left` 切到 `bottom`/`right`，面板向上生长避免被窗口底边裁；用户拖到任意位置后用 `left`/`top` 锚定，仍受边界保护。e2e 断言同步改成校验 `dock` 矩形到右、下边距都在 100px 以内。
2. **徽标可隐藏（v2.2.2 二次修订）**：徽标右侧 `×` 按钮（hover 显形）= **彻底隐藏**，不留任何占位 —— 最初做的是"收成 14×14 小圆点"，用户实测反馈"徽章不可删除"（小圆点仍占位）+ "面板展开会挤到徽标"，遂改为：× 隐藏徽标（面板同时合上），`⌘⇧E` 随时呼回（onKey 里 collapsed 时先恢复再开面板）；**面板展开期间徽标不渲染**（面板自己就是右下角，两者不可能互相遮挡），面板收起后徽标自动回归。`window.__CDE_WIDGET__.toggleCollapsed(true|false)` 开放给诊断 / 自测。
3. **面板尺寸加大**：宽度 320→420，最大高度 460→640（仍受 `78vh` 限），字号 12→13。整体可读性明显提升；插件功能页（如 element-picker）也不用再横向挤一排。

> **后续修订（2026-12-25）**：徽标隐藏能力已移除（没有关闭按钮，徽标常驻、可拖动到任意位置，面板展开期间仍不渲染）；
> `toggleCollapsed` 诊断接口随之删除，e2e 断言同步改为「徽标常驻」。见附录 G.9。

---

# 附录 E · v3（2026-09-30）：插件工具链

插件从「无构建字符串注入」升级为 Vite + Vue3 + TS 编译管线：dev 真机 HMR + vue-devtools（5180），
prod 预构建 ESM 产物经控制面静态服务加载，dev/prod 同一 module loader 路径。
第 7 节描述的 page.js/page.html/page.vue 三形态由 `src/page.ts`（definePage）+ `src/App.vue` 取代。

落地版本注记：dev 链路的 vue-devtools 用的是 vite-plugin-vue-devtools **v7**（v7.7.10；设计稿写的 v8
需要 Vite ≥ 6，本仓库工具链固定在 Vite 5）。v7 的 `appendTo` 选项支持把 devtools 注入**非 HTML 入口**
—— 插件入口是 `src/page.ts` 模块而非 .html 页面，靠的正是这个能力。


---

# 附录 F · v2.3（2026-10-23）：main-world 运行时授权（R1.1）

v2.0 起 manifest 的 `world: "main"` + `confirmMainWorld: true` 只做了**声明式校验**
（`#validate` 算出 `mainWorldConfirmed` 字段后没有任何代码消费它），声明等于放行。
本节把它升级为真正生效的运行时门禁。

## F.1 授权模型

```
manifest（静态闸门）                     运行时授权（本节新增）
world: "main"                           plugin-grants.json
+ confirmMainWorld: true      ──要求──→  mainWorld.<pluginId>.decision
（缺一 → 校验失败不加载）                  = granted   → 进注入载荷
                                          = denied    → 不进载荷，UI 标记已拒绝
                                          = 无记录    → pending，不进载荷，触发确认询问
```

- **决定落盘**：`appSupport/plugin-grants.json`（与 plugin-state.json 同级，结构
  `{ mainWorld: { <pluginId>: { decision, at, version } } }`），跨重启保留。
  可通过控制台「插件」页或 `POST /api/grants/set`（decision=null 即撤销）更改。
- **双道闸门**：`load()` 里把决定落到插件记录（`mainWorldGranted` / `mainWorldPending`）；
  `pagePlugins()` 再按 `world==='main' → mainWorldGranted===true` 过滤一次。
  两道独立存在，改任何一处都不会单点失效。
- **确认询问**：`confirmHook` 由外层注入。Electron 外壳传 `dialog.showMessageBox`
  实现（窗口存在则 app-modal 并前置，不存在也能弹）；询问期间记入 `pendingPrompts`
  防同一插件重复弹窗；决定写入后自动 `reload()`，正在跑的会话随热重载生效。
- **无 UI 环境降级**：CLI / 测试没有 confirmHook → 插件保持 pending（排除出载荷），
  每次 load 打一条 WARN，**不写任何决定**——绝不因为「问不到人」就默认放行，
  也不默认记成永久拒绝（那会污染用户状态）。

## F.2 诚实边界

`mainWorldGranted` 目前只表示「允许进载荷」，而载荷整体（overlay + 插件运行时）仍跑在
隔离世界（`Page.createIsolatedWorld`）里——`world: "main"` 的**真正的逐插件主世界执行
路径还没有实现**（那是后续 CDP 直通 / page.main 执行语义的事，见 ROADMAP R2.3）。
本节交付的是授权与门禁基建：从现在起，任何 main-world 插件在没有用户明确授权的情况下
连载荷都进不去，等执行路径落地时安全闸门已经在位。

## F.3 实测要点

- `confirmHook` 必须进构造参数（`{ confirmHook }`）——最初只留了外部赋值口子，
  测试里传入 options 被静默忽略，门禁退化成 pending（测试立刻抓出来了）。
- `setMainWorldGrant` 只对 `world === 'main'` 的插件开放，decision 白名单
  `granted / denied / null`，其余一律抛错。
- 撤销（null）= 删除记录回到 pending，而不是记一条 `denied`——两种语义不同：
  撤销是「重新问」，拒绝是「明确说不」。



# 附录 G · v4（2026-12-15）：框架优先改造（定位收敛）

> 背景：一款同类封闭式增强工具于 2026-12 停更下线，其用户生态出现真空。本轮确立「仓库只做框架，
> 宿主专属能力由使用者以插件自担风险」的边界（见 [PLAN-v4.md](archive/PLAN-v4.md)），宿主专属插件移出
> 打包目录（D1）；UI 深浅双主题重做；两个内置插件升级为完整产品；契约冻结在
> [SPEC-v4-api.md](archive/SPEC-v4-api.md)（含 §11 变更记录——裁决细节以它为准，本附录只记「为什么」）。

## G.1 注册表序言抽离与 ES5 约束

`__CDE_UI__` 序言从 payload.js 抽到 `shared/ui-registry.js`（纯字符串、无 Node 依赖）：
浮层的 dev 预览页（dev.html）与载荷共用同一来源，不会漂移。v4 扩展
（`on/emit` 泛化、shortcuts / quickActions / theme）全部保持 **ES5、无外部引用**——
它进的是第三方应用的隔离世界，宿主 Chromium 可能很旧；A 交付时做了 ES6 token 扫描
（箭头 / let / const / class / spread / async / 反引号）零命中。

## G.2 `makeApiSource()` 可独立实例化

页面侧授权逻辑（makeApi）抽成可独立求值的源码字符串，测试用
`new Function('window','document','UNLOAD', src + '; return makeApi;')` 实例化。
这是「页面侧能力有无」能进 Node 单测的前提——不再需要起浏览器才能验证授权矩阵。

## G.3 快捷键：Mod/Meta 别名连带

mac 上 `Mod ≡ Meta`、其他平台 `Mod ≡ Ctrl`。实测发现：不做别名连带的话，
mac 上 `Mod+E` 会被「未声明的 Meta 未按下」这条**未声明检查**误杀——
声明面与未声明面必须同步放宽别名。规范化容错（⌘ / CmdOrCtrl / ⌥ / ⇧ …）与
键名超集（任意单字符）见 [SPEC 附录 §11](archive/SPEC-v4-api.md#11-变更记录)。

## G.4 toast 属 `ui.panel`（写明而非改掉）

element-picker v2 的 manifest 没声明 `ui.panel`，运行时 toast 全部静默 no-op
（代码是 `api.ui.toast?.()` 防御式调用，错误被吞掉很难发现）。裁决：**不改 API**
（把 toast 移出 ui.panel 会扩大每个插件的默认面），manifest 补声明。
教训：`?.()` 防御调用把「能力没声明」变成静默行为，插件开发文档要提醒
「用了 toast 就声明 ui.panel」。

## G.5 `ctx.cdp` 语义（F 实测反馈，写明不改）

- `attach()` 对「不在会话且 /json/list 无此 id」抛 Error 是预期：onTargets 通知与
  内部重查之间有竞态，插件按「下轮对账重试」处理（net-monitor 的做法）。
- `onTargets` 仅 target 增减回调；SPA 导航改 url/title 不触发，需插件轮询 `targets()`。
- `close()` 按连接归属分流：自建真关、复用只退订。句柄不暴露归属——插件想记日志只能猜，
  可接受（后续如加 `owned` 字段属增量）。
- Network / Fetch 域开在注入器同一条复用连接上：**同一事件禁止两个监听者重复应答**
  （首个 `continueRequest` 后其余必失败）。

## G.6 dev 模式 CSS 键互覆（E / F 同时踩到）

dev server 的 `injectCodeFunction` 是 per-config 的：`cdpPlugin({ dev: true })` 不带 id，
所有插件与 devtools 覆盖层的 CSS 都写进 `window.__cdpCss` 的同一个 `'plugin'` 键，
last-writer-wins——真实浮层里表现为「只有字母序最后的插件有样式」。构建期无此问题
（逐插件构建 id 唯一）。修法不 fork 上游：css-injected-by-js 的 dev 重写发生在
`transform(src, id)` 内、注入调用点逐模块生成，所以加一个 `enforce: 'post'` 的
`cdp-plugin-css-dev-key` transform，把调用点里烤死的键替换为按模块路径推导的插件 id。
已验证样式模块输出 `r.set("com.cdp-enhancer.element-picker"`。

## G.7 测试封闭性（沙箱 / CI 环境）

本机沙箱里跑全套验证暴露的四类环境耦合，全部加了显式注入口：

| 环境变量 / 开关 | 作用 | 默认 |
|---|---|---|
| `CDE_DEV_ORIGIN` | plugin-host 的 dev server 探活地址。否则本机碰巧跑着 plugin:dev 时「缺 dist 记入 errors」类断言被环境翻转 | `http://127.0.0.1:5180` |
| `CDE_APP_SUPPORT_DIR` | appSupport 根。e2e 用它把 state.json / plugin-data / grants 圈进临时目录 | 系统默认 |
| `CDE_PREFS_DIR` | ui-prefs.json 目录（F 引入） | 同上 |
| `CDE_E2E_NO_SANDBOX=1` | e2e 的 Chrome 靶子加 `--no-sandbox`。沙箱里 Chrome 的 GPU 进程会直接退出，表现为「端口永不就绪」——完全指不到真因 | 关 |

教训与 B.3（`ps` EPERM）同源：受限环境里每个「全局态探活」都应该有显式的注入口，
否则测试结果取决于开发机上碰巧在跑什么。

## G.8 验收记录（2026-12-15）

| 项 | 结果 |
|---|---|
| `node test/plugin-admin.mjs` | 81/81（含 v4 的 35 条新断言） |
| `node test/host-services.mjs` | 25/25 |
| 两个插件纯函数测试 | 38/38 + 20/20 |
| `CDE_E2E_NO_SANDBOX=1 node test/e2e.js` | **77/77 全绿**（含 v4 新断言：框架快捷键进注册表 / `data-cde-theme` / 首页快捷操作网格 / `.railbtn` 结构） |
| 浏览器截图 | overlay 4 张、console 12 张（6 页 × 深浅）、两个插件各 3–5 张，全部真实生成 |
| 真机 Electron 宿主（Obsidian / Trae 的 Fetch 改包、重放、覆盖重放） | **未验证**——本机沙箱无法起 Electron GUI，如实标注，属遗留 |

---

# 附录 H · 三平台支持（2026-12-16）：平台抽象层设计

> R4.1 实施。原则：**平台专属代码集中在 `src/main/platform/<name>.js`**，`index.js` 按
> `process.platform` 分发；注入引擎、控制面、插件宿主、载荷本就平台无关，一律不动。
> 诚实边界先行：本仓库的验证环境是 macOS——win32 / linux 代码路径以**纯函数单测**
> （fixture 驱动的解析器）守住，真机验收以 checklist 交付（docs/platform-checklist.md），
> UI 对平台失败显式报错，绝不静默。

## H.1 能力矩阵

| 能力 | darwin | win32 | linux |
|---|---|---|---|
| 已安装应用发现 | `/Applications` 深扫 `.app` + Info.plist | ①运行进程反推（tasklist → exe 路径 → 同目录 `resources/*.asar`）②安装目录浅扫（`%LocalAppData%\Programs`、两个 ProgramFiles，两层） | ①`/proc/<pid>/exe` readlink → 同上 ②`/usr/share/applications/*.desktop` 的 `Exec=` 解析；UI 标注「未运行的应用可能发现不全」 |
| 端口归属 / target 归属 | 同一套逻辑（UA / URL / 内核指纹 / 路径），URL 匹配按平台分隔符与百分号编码（win32 `file:///C:/...`） | 同左 | 同左 |
| 优雅退出 | osascript quit（TCC）→ SIGTERM → SIGKILL 三级 | `taskkill /pid <pid>`（发 WM_CLOSE）→ `taskkill /F /T` 两级 | SIGTERM → SIGKILL 两级（无桌面协议参与，风险提示更醒目） |
| 进程枚举 | ps → pgrep 兜底 | `tasklist /fo csv /nh`（**禁 WMI 周期轮询**：同类工具的 WmiPrvSE 持续高 CPU 事故） | ps |
| appSupport 根 | `~/Library/Application Support/cdp-enhancer` | `%APPDATA%\cdp-enhancer`（`process.env.APPDATA`） | `$XDG_CONFIG_HOME/cdp-enhancer` 或 `~/.config/cdp-enhancer` |
| e2e Chrome 路径 | `/Applications/Google Chrome.app`（现状） | ProgramFiles 候选 + `CDE_E2E_CHROME` env | google-chrome / chromium / chromium-browser 候选 + env |
| 打包 | dmg（现状） | nsis（x64；无签名有 SmartScreen 提示，分发说明写清） | AppImage + deb（Electron 沙盒：chrome-sandbox SUID 或 `--no-sandbox` 取舍写入打包说明） |

## H.2 抽象层接口（`src/main/platform/`）

```js
// index.js 按 process.platform 分发到 darwin.js / win32.js / linux.js；统一导出：
{
  id: 'darwin' | 'win32' | 'linux',
  scanInstalledApps(): Promise<App[]>,      // 现有三级分类（A/B/C）语义不变
  quitAppGraceful(app): Promise<{ ok, method }>,   // 平台第一级优雅退出（AppleScript / taskkill / SIGTERM）
  killTree(pid): Promise<void>,                    // 最后手段
  listProcesses(): Promise<Array<{ pid, command }>>,    // 失败必须可被上层感知（B.3：拒绝增强而非硬来）
  chromeCandidates(): string[],                    // e2e / 探测用
}
```

- scanner / launcher 现有 mac 逻辑**原样迁入 darwin.js**，行为零变化（测试不回退是硬约束）；
  扫描缓存键里的 `DETECT_VERSION` 随规则变化 +1（B.4 教训）。
- `spawnEnv()` 的 NODE_OPTIONS / `CODEBUDDY_*` 剔除三平台通用，不进平台层。
- `shared/prefs.js` 与 `util.appSupportDir()` 的目录解析收口到平台层（dev.mjs 里硬编码的
  `~/Library/...` 同步修掉——它是 Windows 下的真 bug）。

## H.3 Windows 特有注意

- WM_CLOSE 对 Electron 应用 = 关窗口，能否触发应用保存流程取决于应用自身 ——「以增强模式
  打开」的危险确认文案在 win32 上加强一档。
- 杀软误报面小（零内存注入，纯 CDP HTTP/WS），但 nsis 无签名有 SmartScreen 警告。
- tasklist CSV 解析注意：字段内逗号包裹于引号、非 ASCII 编码（chcp 936）——解析器按
  RFC4180 处理并做 fixture 单测。
- `wmic` 在 Win11 24H2 起被移除——不用它，只用 tasklist。

## H.4 Linux 特有注意

- Electron 应用沙盒：目标应用常以 `--no-sandbox` 或 SUID chrome-sandbox 运行，发现与
  附着不受影响；本工具自身的打包（AppImage/deb）要处理 chrome-sandbox 权限或文档写明。
- `.desktop` 的 `Exec=` 可能带参数/占位符（`%U` 等）与引号，解析只取可执行路径并验证存在。
- 部分发行版 Wayland 下 `document.hasFocus()` 信号可能不可靠 —— main 视图判定退回
  可见性 + 面积（现有逻辑已按序降级，无需改）。

## H.5 抽象层分发的同步契约（2026-12-16 e2e 抓到的回归）

`platform/index.js` 的 `fwd()` 包装器把所有方法变成返回 Promise 的异步转发。纯函数
（`pathMatchesUrl` / `spawnCwd` / `defaultPathPrepend`）经它转发后在**同步布尔 / 字符串
上下文**里使用时，Promise 恒为真值：

- `scanner.js` 的 `pathMatchesUrl(u, p) || tokens.some(...)` → `pathHit` 恒 true，
  任何应用对任何 URL 白得 3 分 → **复用端口的严格门槛（3 分）被架空**——正是 §3.2
  「同类工具把注入发进 Antigravity」的那道闸门（e2e「复用端口时门槛提高到 3 /
  非目标应用被拒绝」两条断言当场抓住）；
- `launcher.js` 的 `cwd: platform.spawnCwd()` 会把 Promise 传给 spawn（A 类增强
  必 throw）——e2e 的靶子走 B 类零重启分支没跑到 spawn，**漏网**；
- `spawnEnv` 的 PATH 前置段变成 `[object Promise]:...`（静默腐蚀环境）。

**修复与守则**：纯函数一律在 `index.js` 做同步分发（与 `appDataRoot()` 同款模式，
各平台模块保留同名实现，`test/platform.mjs` 有对账断言 + 严格 `typeof === 'boolean'`
守卫）；异步只留给真做 I/O 的方法。守则推广到所有平台抽象层：**纯函数同步分发、
I/O 异步转发，混用必加 typeof 守卫**。另一个教训：e2e 只覆盖 B 类分支，A 类的
spawn 链路（退出 → 重启）在 e2e 里没有真机级覆盖——它依赖人工验收（checklist §3）。

## G.9 浅色玻璃在深色宿主上发灰 + prefs 多写者漂移（2026-12-25 真机实测）

用户在 WorkBuddy（深色宿主）注入后切浅色，面板变成一整片 **#cccccc 脏灰**：
`--cde-glass: rgba(255,255,255,.78)` 叠在 rgb(24,24,24) 上，0.78×255 + 0.22×24 ≈ 204，
数学与 CDP 截图像素采样完全吻合。dev 预览页底是浅色，暴露不出来——**玻璃透明度必须在
最深的宿主上验收**。修复：浅色主题 glass 提到 0.92 / 0.88（深底上 ≈ #ececec，浅底上
几乎纯白，blur 保留玻璃感）；深色玻璃在深色宿主上无此问题，保持 0.78。

同轮发现 prefs 的**多写者漂移**：控制台、注入面板、主进程三方各持一份内存态，
都写 `ui-prefs.json`——面板循环主题后，控制台主题页仍显示旧选中态（用户图2）；
反向同理。当时的止损方案 = 推送 + 双向轮询；但竞态修复始终追不上写者数量增长（控制台主题页、
面板循环、徽标显隐、面板尺寸、activeTab……每一个键都是一条潜在的漂移路径），同日
用户裁决：**不再联动，主题彻底解耦**。最终方案 = prefs schema v4.1：`themeMode /
accent / blur` 拆为 `console.*` 与 `panel.*` 两套独立命名空间（loadPrefs 的
migrateLegacy 自动迁移旧文件），同步机制全部拆除（推送、采纳轮询、preload
onPrefsChanged）。解耦后跨界写入整类消失——「面板改了控制台不动 / 控制台改了面板不动」
从 bug 变成文档化的预期行为。`badge`（位置/显隐）与插件状态仍是共享键（控制台设置页
与面板首页是同一状态的合法视图），它们的远端跟随保留。

诊断方法论：注入面板的 Shadow DOM 是 closed 的，但宿主节点 `.cde-root` 在主世界 DOM、
closed shadow 可用 CDP `DOM.getDocument({pierce:true})` 穿透读属性，配
`Page.captureScreenshot` + 像素采样，可以做到**不碰用户鼠标、不重启宿主**的精确
取证与修复验证（本轮全程零打扰完成）。
