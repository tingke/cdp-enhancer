# Changelog

本文件记录面向用户的重要变更；格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.2] - 2026-12-28

### Changed（性能：稳态开销大幅下降，交互减步骤）

- **控制台改为事件推送**：主进程在状态变化时（300ms 防抖合并）一次性推送
  状态/日志/插件/偏好镜像，取代控制台每 1.5s 全量拉取 + 每 6s 插件目录扫描；
  挂机一天约省 ~5.7 万次 IPC 与 ~1.4 万次目录遍历。兜底轮询降为 15s
- **目标轮询自适应降频**：连续 8 轮无变化自动降速（2s → 6s），任何变化立即回快节奏；
  全部会话摘除后调度心跳整体停掉（空闲零轮询）；target 数 >4 时视口探测轮转抽样
  （每轮 1/3，大应用单轮成本恒定）
- **插件扫描目录签名缓存**：manifest 与构建信息未变时复用校验记录，
  load() 稳态不再递归遍历 src 树
- **浮层偏好改宿主推送**：控制台/其他端改偏好时宿主直接 evaluate 推给页面，
  页面兜底轮询 3s → 10s（每小时对控制面的请求 1200 → 360 次）
- **托盘快捷菜单**：快速增强最近应用、一键打开面板/还原活动会话，
  高频动作不再需要打开控制台

### Fixed（可靠性）

- **match 语义修复（「插件配置 match 貌似没有使用到」）**：
  - 面板「功能开关」此前返回宿主全量插件列表，任何应用的面板里都能看到不匹配插件的
    开关（切了也没有功能页出现）——现在 `/api/plugins` 支持 `?targetId/?appId=`，
    按当前会话的 match 声明过滤，启停响应同源
  - `match: { bundleId: '' }` 空值、未知键此前会静默变成「永不注入」；
    现在校验层直接拒绝装载，错误显示在控制台插件页
  - 调用方无法判定目标 app 时（测试/未来路径）放行而不是静默吞掉带 match 的插件
  - 控制台插件页展示「注入范围」芯片；文档补齐 match 语义（page 侧约束、main 侧宿主级）
- CdpConnection.send 的超时定时器在响应到达/连接关闭时即清，不再常驻
- 浮层偏好轮询与插件列表轮询在销毁时停掉：修复每次重注入泄漏一对定时器的问题
- 轮询防雪崩闸门：目标半死时同步链不再无限堆叠
- 修复 `#probeDev` 引用未定义 `DEV_ORIGIN`：本机跑 plugin:dev 时插件扫描必失败
- `cde:plugins` IPC 增加兜错：扫描失败返回上次列表 + 错误，不再裸抛
- 未捕获异常/拒绝落盘 `crash-log.ndjson` 并保留进程：崩溃现场不再无声消失
- 宿主自监控：60s 心跳记录 CPU 占用（>20% 单核告警）与事件循环卡顿（>500ms 告警）

## [0.1.1] - 2026-12-28

### Added

- 三平台安装包自动构建与发布：推送 `v*` tag 触发 Release workflow，
  校验后矩阵构建 macOS（arm64 / x64 dmg+zip）、Windows（NSIS）、Linux（AppImage / deb），
  产物自动附到 GitHub Release

[0.1.2]: https://github.com/tingke/cdp-enhancer/releases/tag/v0.1.2
[0.1.1]: https://github.com/tingke/cdp-enhancer/releases/tag/v0.1.1

## [0.1.0] - 2026-12-26

首个公开预发布版本。核心链路（扫描 → 增强 → 注入 → 插件 → 还原）已闭环，插件 API 仍可能演进。

### Added

- **扫描与增强**：识别 Electron / CEF / NW.js 应用并三级分类；端口归属多重信号校验；
  优雅退出并带调试参数重新拉起；刷新 / 跳转后自动重挂；增强态落盘与崩溃对账
- **控制面**：仅监听 `127.0.0.1` 的 HTTP API + 会话随机 token + Origin 白名单；CLI 与桌面外壳共用同一引擎
- **桌面控制台**：Electron + Tray 常驻，应用 / 插件 / 主题 / 设置 / 日志六视图，深浅双主题 + 强调色
- **注入浮层**：封闭 Shadow DOM 的功能面板（首页 / 诊断 / 插件功能页 + 快捷操作），一应用一浮层
- **插件系统**：manifest 声明 + capability 按需授权；Vue 3 / TypeScript 功能页；Vite HMR 真机热更新；
  dev / prod 双源加载；运行时授权（`page.main`）；热重载与插件管理
- **内置插件**：元素检查（选择器 / 盒模型高亮 / 样式编辑 / 覆盖持久化）与网络监听
  （抓包 / 搜索 / HAR 导出 / 重放 / Fetch 改包规则）
- **平台抽象层**：macOS / Windows / Linux 三平台实现与纯函数单测；真机验收清单
- **文档与工程化**：VitePress 文档站（GitHub Pages）、设计文档、路线图、CI（单测 / e2e / 文档构建）、
  Issue / PR 模板、行为准则与安全政策
- **可分发应用**：`electron-builder` 打包配置与自定义应用图标（icns / ico / png）；macOS arm64 zip 随 GitHub Release 发布
  （ad-hoc 签名）；修复打包态内置插件被误报 stale 的问题
- **自动发布**：`release.yml` 在 `v*` tag 时校验并矩阵构建 macOS（arm64 / x64）、Windows（NSIS）、Linux（AppImage / deb），
  产物汇总发布到 GitHub Release

### Known limitations

- macOS 为当前验证环境；Windows / Linux 真机验收尚未完成
- 目前只发布 macOS arm64 包（ad-hoc 签名，未公证）；Windows / Linux 安装包与正式签名 / 公证待做
- `fs` capability 已登记但尚无 API 字段
- CDP 调试端口本身无鉴权（协议限制）

[0.1.0]: https://github.com/tingke/cdp-enhancer/releases/tag/v0.1.0
