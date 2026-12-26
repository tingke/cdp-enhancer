# cdp-enhancer 功能规划（Roadmap）

> 2026-10-22 建立。配套 `docs/DESIGN.md`（设计与实测记录）使用：本文件管「做什么、验收什么」，
> DESIGN.md 管「为什么这么做、踩过什么坑」。改行为前先读 DESIGN 对应附录。

## 0. 使用方式

- 状态图例：`[ ]` 待办 · `[~]` 进行中 · `[x]` 完成（完成时在文末「落地记录」补日期与提交号）
- 分期顺序：**R1 → R2 → R3 → R4**，R5 为遗留修复可随时插队
- 每完成一项：打勾 → 跑验证三件套（`pnpm run build` → `node test/plugin-admin.mjs` → `node test/e2e.js`）→ 在 DESIGN.md 补对应附录 → 落地记录补一行
- 条目内「改动面」列出的文件是起点不是范围，实施时以实际代码为准
- 工作量量级只做相对比较（小 / 中 / 大），不估时——慢慢做，做一件收一件

## 1. 现状基线（2026-10-22）

已闭环：P0 通道（扫描→增强→注入→重挂→还原）、P1 控制面（token + 双向通信 + 失败可见性）、
P2 插件系统（manifest + capability + 热重载）、P3 Electron 外壳 + 控制台 + Tray、
插件工具链 v3（Vite/Vue3/TS 编译、dev HMR + vue-devtools、dev/prod 双源加载）。

当前能力面：

| 层 | 已具备 |
|---|---|
| page 侧 capability | `page.dom` / `ui.panel` / `ui.menu` / `storage` / `net` / `page.main`（仅声明式校验） |
| main 侧插件上下文 | `getSessions()`（序列化状态）/ `registerRoute()` / `storage` / `log` / `onUnload` |
| 控制面端点 | health / status / apps / sessions / plugins / logs / enhance / restore / inject / eval / ping / emit / plugin/storage / plugins/reload / shutdown / plugin-assets/* |
| 浮层 | 徽标 + 功能面板（封闭 Shadow DOM）、右下角锚点、`⌘⇧E` 开合、偏好纯内存态 |
| 内置插件 | element-picker、net-monitor（trae-checkin、workbuddy-checkin 为宿主专属插件，2026-12-15 起移出仓库与打包目录，由使用者自行以本地插件形式安装，风险自担） |

---

## 2. R1 · 安全与底座（先还安全债）

### R1.1 `page.main` 运行时授权 UI

- **状态**：[x]
- **目标**：高风险 capability 从「manifest 声明即生效」改为「用户显式授权后生效」，授权决定可撤销
- **现状**：`world: "main"` + `confirmMainWorld: true` 仅在 plugin-host 做声明式校验，无运行时确认（README 能力表与 DESIGN 7.2/7.3 均已标注这是已知缺口）
- **改动面**：`apps/desktop/src/main/plugin-host.js`（加载 main-world 插件前触发确认）、`packages/console/src/App.vue`（授权管理 UI：已授权/已拒绝列表、撤销）、授权决定落盘 `appSupport/plugin-grants.json`
- **验收**：① main-world 插件首次加载时宿主弹出确认（控制台窗口前置 + 系统通知提醒）② 用户拒绝 → 插件不加载，状态在控制台可见 ③ 授权可撤销，撤销后下次加载重新询问 ④ CLI 无窗口模式有明确降级策略（建议默认拒绝 + WARN 日志，实施时定）⑤ `test/plugin-admin.mjs` 补对应断言
- **依赖**：无。授权落盘机制建议与 R1.2 的 fs 授权共用一套

### R1.2 `fs` capability + 路径沙箱

- **状态**：[ ]
- **目标**：插件可读写宿主侧文件，但被限制在「自己的 dataDir + 用户显式授权的目录」内
- **现状**：DESIGN 7.2 设计了 `fs`（标注高权限需用户确认）从未实现；当前 page 侧授权段只有 dom/ui/storage/net（plugin-host.js 约 507–592 行）
- **改动面**：plugin-host.js 授权段新增 `api.fs`（readFile/writeFile/selectDir 之类，授权目录经 `dialog.showOpenDialog` 选择并持久化）；`packages/plugin-sdk/src/types.ts` 加 `FsApi`；plugin-toolkit 脚手架能力清单；`website/plugin/sdk.md` + `manifest.md` 文档同步
- **验收**：① 未声明 capability 则字段不存在（与现有语义一致）② 越界访问拒绝：`..` 穿越、符号链接逃逸、绝对路径拼接逃逸，全部归一化后判定 ③ 路径判定为纯函数，单测覆盖 ④ 未授权目录的读写返回明确错误而非静默失败
- **依赖**：R1.1 的授权决定落盘机制（可并行设计）

### R1.3 main 侧 live CDP 句柄透传

- **状态**：[x]（2026-12-15，v4 F9：`SessionManager#getCdpHandle` + `ctx.cdp`，net-monitor 已迁移并删除自建 MiniCdp；语义边界见 SPEC §11 与 DESIGN 附录 G.5）
- **目标**：main 插件直接拿到会话的 CDP 连接，而不是自己拿端口重建 WebSocket
- **现状**：`getSessions()` 只返回序列化状态（含 port），拿不到 live conn；net-monitor 因此自建 MiniCdp WebSocket 连会话 CDP 端口开 Network 域（见 DESIGN 附录 G.5 的改造记录）
- **改动面**：plugin-host.js（`getSessionsHook` 旁增加 `getCdp(appId)` → 返回 `{ send(method, params), onClose }` 之类）、`session.js` / `cdp-client.js`（暴露 live conn 或受控 send 包装）、net-monitor 改造（删自建连接代码）
- **验收**：① main 插件可直接 send CDP 命令，断连有事件通知 ② net-monitor 改用框架句柄后功能零回退 ③ 顺手在统一链路上复现/排查 Trae 的 `Network.enable` 超时（与 R5.1 联动）
- **依赖**：无

---

## 3. R2 · 框架能力扩展（自用增益最大）

### R2.1 `notify` 系统通知

- **状态**：[ ]
- **目标**：插件能发 macOS 系统通知（签到结果、监控告警类刚需）
- **现状**：无此能力，index.js 未 import Notification
- **改动面**：plugin-host.js 新增 `api.notify({title, body, onClick})`（page 侧经控制面路由到主进程 `new Notification`；main 侧 ctx 直接可用）
- **验收**：① 页面插件调用即发通知 ② 点击通知聚焦宿主窗口 ③ 通知可在设置中整体关闭（与 R3.2 设置页联动，未做设置页前先用 appSupport 配置项）
- **依赖**：无

### R2.2 `schedule` 定时调度

- **状态**：[ ]
- **目标**：框架级定时任务：注册、持久化、宿主重启恢复
- **现状**：trae-checkin 在 main.js 私搭 `setInterval`，宿主重启即丢
- **改动面**：plugin-host.js main 侧 ctx 增加 `schedule({ id, every | cron, handler })` + pause/resume/remove；任务表持久化到 `appSupport/plugin-data/<id>.json`；宿主启动时恢复
- **验收**：① 定时任务跨宿主重启存活 ② 支持暂停/恢复/移除 ③ trae-checkin 迁库到框架调度，删私有 setInterval ④ 任务执行异常不拖垮宿主（try/catch + 日志）
- **依赖**：无。与 R2.1 组合即成「签到 + 结果通知」完整链路

### R2.3 CDP 域直通（eval / screenshot / input）

- **状态**：[ ]
- **目标**：插件声明 `cdp` capability 后可直接驱动目标页面：执行表达式、截图、模拟输入
- **现状**：`/api/eval` 已存在但只面向 CLI；截图只有调试用的 `CDE_SHOT`
- **改动面**：plugin-host.js 新 capability → `api.cdp.send(method, params)` / `api.cdp.screenshot()` / `api.cdp.input(type, params)`，经控制面路由到 session；复用 cdp-client 的 `cdpSend` 重试层（tab inactive 自动激活，见 DESIGN 5.5）
- **验收**：① 未声明 capability 则字段不存在 ② `Input.*` 在 inactive 窗口自动激活重试（复用现有机制，不各写各的）③ e2e 补一条：声明 capability 的插件能截图成功 ④ 高危方法（如 `Page.navigate`）有调用频率保护或明确不暴露，实施时定清单
- **依赖**：R1.3（同一句柄通路）

### R2.4 快捷键注册框架

- **状态**：[x]（2026-12-15，v4 F1：`shortcut` capability + 载荷注册表 `registerShortcut/dispatchKey`，框架 `⌘⇧E` 走同一注册表；组合键规范化与冲突语义见 SPEC §2.1 / §11）
- **目标**：插件可注册/注销快捷键，`⌘⇧E` 从硬编码变为框架自身用法
- **现状**：开合快捷键硬编码在 overlay 的 onKey
- **改动面**：overlay keydown 路由 + plugin-host 授权 `api.shortcut.register(combo, fn)`；决策点：作用域是「仅面板打开时生效」还是宿主 globalShortcut（建议前者先行，冲突面小）
- **验收**：① 插件可注册/注销，注销后快捷键立即失效 ② 组合键冲突时有明确提示 ③ 面板快捷键不穿透到被注入页面
- **依赖**：无

### R2.5 插件间事件总线

- **状态**：[ ]
- **目标**：插件之间能收发事件（如签到完成 → 通知插件弹 toast）
- **现状**：无跨插件通道，插件互相不可见
- **改动面**：overlay 载荷序言建 `window.__CDE_EVENTS__`（emit/on，事件名带 `pluginId.` 命名空间），与 `__CDE_UI__` 同一生命周期（nuke/cleanup 时整体删除）
- **验收**：① 跨插件收发正常 ② 无监听者不报错 ③ 重注入后注册表一次丢弃，无幽灵订阅 ④ 事件不持久化、不过宿主（纯页面侧）
- **依赖**：无

### R2.6 `Fetch` 网络改包

- **状态**：[ ]
- **目标**：net-monitor 从只读升级为可拦截/改包/重放
- **现状**：仅 Network 域只读采集
- **改动面**：injector 或独立模块 `Fetch.enable`；request/response 拦截 + header 改写 + 重放；新 capability `net.intercept`（高风险）
- **验收**：① 拦截规则按 URL 匹配，可暂停 ② 断连/重注入后自动恢复（跟随注入器生命周期）③ 作为高风险 capability 走 R1.1 授权 ④ 对 CSP 严格的目标先验证 bypass 后可用性
- **依赖**：R1.1（授权）、R1.3（句柄）

---

## 4. R3 · 产品化与分发

### R3.1 打包 + 公证 + 登录项

- **状态**：[ ]
- **目标**：`pnpm dist` 产出可公证分发包；支持开机启动
- **现状**：`apps/desktop/electron-builder.yml` 已有（dmg / arm64+x64 / identity: null ad-hoc / hardenedRuntime: false）；根 package.json 无 dist 脚本；公证未配置；`setLoginItemSettings` 未接（index.js 无引用）
- **改动面**：`apps/desktop/package.json` 加 dist 脚本；electron-builder.yml 补 `afterSign`（notarytool）+ 分发签名 identity；index.js 登录项开关 + Tray 菜单项；README 分发章节
- **验收**：① `pnpm dist` 出包 ② 公证通过（外部前置：Apple 开发者账号）③ 登录项开关生效且与 Tray 状态一致 ④ README「快速开始」补分发形态说明
- **依赖**：外部前置（开发者账号）。打包本身不依赖其他条目

### R3.2 设置页与偏好持久化

- **状态**：[x]（2026-12-15，v4 F4：`ui-prefs.json` 深合并持久化 + 控制台「主题 / 设置」页 + 面板偏好恢复；通知开关与登录项已并入设置页）
- **目标**：用户偏好跨重启保留：徽标位置、收起状态、面板尺寸、开机启动、通知开关
- **现状**：overlay 偏好纯内存态（bridge.state，无 localStorage）；控制台只有 apps/plugins/logs 三页
- **改动面**：overlay 偏好写宿主（经控制面，framework 自用存储通道，勿占用插件 storage）；console 加「设置」页；面板设置即时生效
- **验收**：① 重启宿主后徽标位置/收起态/面板尺寸保持 ② 设置页改动即时生效无需重注入 ③ R3.1 登录项、R2.1 通知开关并入设置页
- **依赖**：无（设置页可与 R3.1 并行，登录项开关并入时对齐）

### R3.3 诊断面板

- **状态**：[ ]
- **目标**：注入失败不再「写了快照没人看」：控制台可浏览、可导出
- **现状**：注入失败写诊断快照到磁盘（DESIGN 5.2），无查看 UI
- **改动面**：console 加「诊断」页：快照列表 + 内容查看 + 一键导出（zip）+ 各会话注入健康状态汇总
- **验收**：① 快照可浏览可导出 ② 导出内容经脱敏（复用 shared/log.js 脱敏规则，token/cookie 不出包）③ 健康状态与 /api/status 一致
- **依赖**：无

### R3.4 插件安装源 / 市场

- **状态**：[ ]
- **目标**：从本地目录加载扩展到「安装 / 更新 / 卸载」闭环
- **现状**：本地目录 watch + 回收站式删除（`plugins-trash/<id>-<时间戳>/`）
- **改动面**：manifest 增加 source/version 元数据校验；安装 API（git URL / tarball 拉取进 plugins 目录，删除走既有回收站路径）；远端 manifest 比对做更新检查；安装前展示 capability 清单
- **验收**：① 安装/卸载/更新闭环，卸载仍走回收站不物理抹除 ② 安装前 manifest 校验失败给出明确原因 ③ capability 展示与 R1.1 授权 UI 联动（装的时候就知道这插件要什么权限）④ 更新检查不自动静默更新，需用户确认
- **依赖**：R1.1（授权展示）

---

## 5. R4 · 平台与兼容

### R4.1 Windows / Linux 支持

- **状态**：[ ]
- **目标**：扫描/增强/还原三链路跨平台
- **现状**：scanner（.app bundle 探测）、launcher（AppleScript 退出）、进程枚举（pgrep/ps）全为 macOS 专属
- **改动面**：scanner.js（注册表/PE 探测替 .app 判定）、launcher.js（AppleScript → taskkill / WM_CLOSE 三级降级）、util 进程枚举通用化；平台分支隔离（`CDE_PLATFORM` 或 process.platform switch）
- **验收**：① 三平台各自完成 扫描→增强→还原 ② 平台专属代码集中在可指名的模块里，不散落 ③ 无法验证的平台在 UI 明确标注（沿用现有 C 类「不可用 + 原因」形态）
- **依赖**：大工程。建议实施前先补一节 DESIGN 附录做平台差异设计，再动代码

### R4.2 `--remote-debugging-pipe` 交付形态

- **状态**：[ ]
- **目标**：根治 CDP 端口无鉴权的协议级暴露（README 已知限制自标「建议切」）
- **现状**：固定 9600-9699 端口段，只缓解不根治
- **改动面**：launcher 带 pipe 参数 + cdp-client 支持 pipe 传输；**先写设计附录再动代码**——pipe 要求目标进程 stdio 归宿主持有，仅 A 类（我们 spawn 的）可行，B 类（复用用户已有调试态）物理上不可用，必须设计降级路径
- **验收**：① A 类目标 pipe 附着成功 ② B 类明确降级端口模式并提示用户 ③ DESIGN 附录记录 pipe 的适用边界
- **依赖**：设计先行。与 R1.3 句柄通路有协同

### R4.3 iframe / OOPIF target 注入

- **状态**：[ ]
- **目标**：页面内 iframe（跨进程 OOPIF）可被注入
- **现状**：`Page.frameNavigated` 有订阅，注入只到 top-level page target
- **改动面**：injector target 枚举补 OOPIF 判定；角色判定策略（iframe 内注入与否、注入了算不算 main 的竞争者）；建议 opt-in flag 先行
- **验收**：① opt-in 开启后 iframe 内可注入且浮层位置正确（不被 iframe 边界裁）② 关闭时行为与现在完全一致 ③ 不破坏现有主视图判定（e2e 现有断言全绿）
- **依赖**：无

### R4.4 CEF 壳 + 内嵌 CEF 验证

- **状态**：[ ]
- **目标**：补齐 DESIGN 8.2 表里「未验证」的两类目标
- **现状**：原生壳 + 内嵌 CEF（如微信小程序容器 WeChatAppEx）标注未验证需单独探
- **改动面**：实测项，可能不动代码；结论回写 DESIGN 8.2
- **验收**：每类目标给出「可支持 / 不可支持 + 原因」的明确结论
- **依赖**：无

---

## 6. R5 · 遗留修复（随时插队）

### R5.1 net-monitor × Trae `Network.enable` 超时

- **状态**：[ ]
- **目标**：定位 2026-09-22 挂起的超时问题：Trae target 疑似限制第三方 CDP 连接开 Network 域
- **排查面**：连 Trae 会话端口手动开 Network 复现 → 试 `Fetch.enable` 替代 → 查 Trae 版本是否有相关 flag → 确认是目标限制还是我方域开启时序问题
- **验收**：修复，或明确结论（目标侧限制 + 替代方案）写进 DESIGN 附录
- **依赖**：R1.3 完成后可在统一句柄上复测，建议排在 R1.3 之后

### R5.2 e2e flaky 加固

- **状态**：[ ]
- **目标**：消除「临时 Chrome 靶子偶发没抓到 target / 端口不可达」的偶发失败（历史上偶发，重跑前先看日志确认是否环境问题）
- **改动面**：`test/e2e.js` 靶子启动等待与端口就绪探测
- **验收**：连续跑 10 次全绿
- **依赖**：无

### R5.3 纯函数单测层

- **状态**：[ ]
- **目标**：给核心纯函数补 node:test 单测，降低 e2e 依赖
- **改动面**：`pickMainView` / `isBlankView` / `originOfUrl` / 端口归属打分 / 路径归一化（R1.2 产出）
- **验收**：上述函数单测覆盖，`pnpm test:unit` 一条命令可跑（平台层 / 宿主服务已并入）
- **依赖**：R1.2 的路径归一化函数（可先测已有的）

---

## 7. 长尾备选（不进分期，想起来随时做）

- i18n（浮层/控制台/文档站）
- 徽标右键菜单（快速开关插件、Jump to feature）
- 插件多了之后的功能面板搜索
- 可选开关的使用遥测
- 官网文档站补 roadmap / 更新日志页

## 8. 落地记录

| 日期 | 条目 | 提交 | 备注 |
|---|---|---|---|
| 2026-10-22 | 本文档建立 | — | 基于当轮功能盘点（五类扩展方向） |
| 2026-10-23 | R1.1 `page.main` 运行时授权 UI | — | plugin-grants.json 落盘 + confirmHook 注入式询问 + 控制台授权管理 + /api/grants*；plugin-admin 46 项全绿，e2e 74 项全绿；设计记录见 DESIGN.md 附录 F |
| 2026-12-15 | v4 规划定稿（框架优先） | — | 见 [`PLAN-v4.md`](archive/PLAN-v4.md) 与契约 [`SPEC-v4-api.md`](archive/SPEC-v4-api.md)。v4 把 R1.3（CDP 句柄）、R2.4（快捷键）、R3.2（偏好持久化）并入一轮实施，并新增 `page.css` / `ui.quickAction` 能力与两个招牌插件升级（元素检查 v2、网络监听 v2）；宿主专属插件已移出打包目录（D1） |
| 2026-12-15 | **v4 实施（R1.3 / R2.4 / R3.2 + F1 F2 F3 F5–F9 完成）** | — | 框架：`shortcut` / `page.css` / `ui.quickAction` / `api.theme` 四项页面侧能力 + 载荷注册表扩展（ES5，`shared/ui-registry.js` 单一来源）+ `makeApiSource()` 可测试化；宿主：prefs 持久化（`/api/ui-prefs`）、`POST /api/plugins/setEnabled`、11 个新 IPC、vibrancy 窗口、`SessionManager#getCdpHandle`（R1.3）；UI：overlay 导航轨重做 + console 六页重做，深浅双主题（D3），`@cdp-enhancer/ui` 令牌包；插件：元素检查 v2（选择器引擎 / 样式编辑 / 覆盖持久化）+ 网络监听 v2（ctx.cdp / HAR / 重放 / Fetch 改包）。验证：plugin-admin 81、host-services 25、插件纯函数 58、**e2e 77/77**（`CDE_E2E_NO_SANDBOX=1`）；真机 Electron 路径未验证（沙箱无 GUI），见 DESIGN 附录 G.8。R1.3 / R2.4 / R3.2 就此打勾 |
| 2026-12-16 | **R4.1 三平台支持（macOS / Windows / Linux）** | — | 平台抽象层 `src/main/platform/{index,darwin,win32,linux,detect}.js`（DESIGN 附录 H：darwin 逻辑逐字迁入零变化；win32 tasklist CSV / 安装目录浅扫 / taskkill 退出链、禁 WMI；linux /proc + .desktop 双通道发现 / SIGTERM 两级）；scanner / launcher / util / prefs 收口到平台层，对外签名不变；`DETECT_VERSION` 4→5；`shared/prefs.js` 与 dev.mjs 的硬编码 mac 路径修复（win/linux 真 bug）；e2e Chrome 路径平台化（`CDE_E2E_CHROME`）+ direct-run guard；electron-builder 三平台 target（mac dmg / win nsis / linux AppImage+deb）；`docs/platform-checklist.md` 真机验收契约（64 项未勾选）。验证：platform 56、全量单测绿、**e2e 77/77**（darwin 不回退）。诚实边界：**win/linux 代码路径只有纯函数单测 + 语法检查覆盖，真机行为是文档声明非已完成声明**，发版前必须按 checklist 逐项过；期间 e2e 抓到并修复「fwd 包装器 Promise 恒真值 → 端口归属严格门槛失效」的安全回归（附录 H.5）。R4.1 标记完成（以 checklist 通过为发版前置） |
