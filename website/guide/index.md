---
title: 简介
---

# 简介

CDP Enhancer 是一个**开放式桌面端增强框架**（三平台：Windows 10+ / macOS 12+ / 主流 Linux 发行版；macOS 是本仓库的验证环境，Windows / Linux 真机验收清单见 [platform-checklist](https://github.com/tingke/cdp-enhancer/blob/main/docs/platform-checklist.md)）:扫描本机所有 Chromium 内核应用，你选中一个，它以「增强模式」重新打开并注入一个浮层，功能由插件决定。

零重签名(不碰 `.app` 任何字节)、零侵入(不碰进程内存)，唯一入口是 Chrome DevTools Protocol 官方调试通道。

## 它能做什么

- **扫描**:识别本机全部 Electron / CEF / NW.js 应用，三级分类(A 可增强 / B 已在调试态 / C 不可用)
- **增强**:优雅退出目标应用，带调试参数重新拉起，注入浮层与插件
- **一应用一浮层**:一个应用往往由多个 webContents 组成(标签条 / 主内容 / 弹层 BrowserView)，只在「最该显示」的那一个上渲染面板
- **持久**:刷新、跳转后自动重挂(事件驱动，不用会累积旧版本的持久注册)
- **增强徽标 + 功能面板**:右下角常驻一枚可拖动徽标(`⌘⇧E` 开合)，点开是功能面板 —— 首页(宿主状态 + 快捷操作 + 功能开关)与诊断是框架内置的，其余分页来自各插件，全部渲染在封闭的 Shadow DOM 里
- **插件**:manifest 声明 + 可选 JS 入口，能力按声明授权，目录变更自动热重载
- **可恢复**:增强态落盘登记，宿主崩溃后重启会自动摘掉残留注入并提示还原

## 工作原理一句话

目标应用重启时带上 `--remote-debugging-port`，宿主通过 CDP 官方协议向页面 target 注入一段自包含脚本(浮层 + 插件 loader)；浮层与宿主之间走本地 HTTP 控制面(仅 127.0.0.1,token 鉴权)。目标应用本身没有被修改 —— 关掉增强，它还是原样。

## 适合谁

- 想给自己常用的 Electron 应用加功能、加面板、做自动化的开发者
- 想基于一套有授权模型、有安全边界的插件宿主做二次开发的贡献者

## 边界

- 纯原生应用(微信主程序、QQ 原生部分等)没有可附着的渲染进程，无法支持
- CDP 端点只在进程启动时刻存在 —— A 类目标「以增强模式打开」必然意味着它重启一次，这是协议事实而非缺陷
- 未开 App Sandbox ⇒ 无法上架 Mac App Store

更完整的设计取舍与踩坑记录见仓库 [docs/DESIGN.md](https://github.com/tingke/cdp-enhancer/blob/main/docs/DESIGN.md)，已知限制清单见[已知限制与坑](/guide/limitations)。
