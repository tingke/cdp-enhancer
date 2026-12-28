# Changelog

本文件记录面向用户的重要变更；格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.1.1] - 2026-12-28

### Added

- 三平台安装包自动构建与发布：推送 `v*` tag 触发 Release workflow，
  校验后矩阵构建 macOS（arm64 / x64 dmg+zip）、Windows（NSIS）、Linux（AppImage / deb），
  产物自动附到 GitHub Release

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
