---
title: 插件系统概览
---

# 插件系统概览

CDP Enhancer 的宿主只负责把浮层送进目标应用；**功能全部来自插件**。插件是「一个目录 + 一份 manifest 声明 + 可选两段代码」：

```
apps/desktop/plugins/<plugin-id>/          ← 或运行时目录 appSupport/plugins/<plugin-id>/
├── manifest.json     必需，声明式：id / capabilities / match / feature / entry
├── src/page.ts       可选，功能页入口：definePage({ component: App })
├── src/App.vue       可选，功能页 UI：<script setup lang="ts"> + scoped style
├── main.js           可选，跑在宿主 Node 进程（CDP 句柄 / 自定义路由 / 定时任务）
├── preview.html/js   可选，浏览器里无宿主预览（fakeApi）
└── dist/page.mjs     pnpm plugin:build 的产物（入库提交，prod 从这里加载）
```

三种典型形态：**纯声明式**（只有 manifest，低风险档）、**页面插件**（manifest + src/）、
**全栈插件**（再加 main.js，如网络监听）。

## 能做什么

- 在任何被增强的应用里**注册功能页**（浮层面板的分页签，封闭 Shadow DOM）与**快捷操作**（面板首页网格）
- **读写页面 DOM**、**注入页面样式**（高亮、主题化、布局可视化）
- **注册快捷键**（宿主文档有焦点时生效）、**toast / 独立浮层**
- **插件私有存储**（宿主侧 JSON 落盘）、**自定义控制面路由**（页面 ↔ Node 安全通道）
- **驱动宿主 CDP**（main 侧框架句柄）：开 Network / Fetch 域做抓包、改包、HAR —— 见[CDP 插件指南](/plugin/cdp)

两个内置插件就是这套能力的完整示范：[元素检查](/plugin/examples#元素检查-com-cdp-enhancer-element-picker)与[网络监听](/plugin/examples#网络监听-com-cdp-enhancer-net-monitor)。

## 不该做什么

- **宿主专属自动化**（依赖特定应用的私有协议 / UI 结构 / 账号体系：多账号、会话迁移、签到积分一类）
  不进仓库、不随应用分发 —— 使用者以插件自行实现、[风险自担](/plugin/publish#宿主专属插件不随仓库分发风险自担)
- 不碰账号凭据（cookie / token / 密码），导出类功能默认脱敏
- 不用 `page.css` 覆盖页面做伪装；不替用户悄悄做敏感操作
- 不依赖 `fs` capability：它已登记在案但还没有 API 字段与之对应

完整自检清单见[发布与安装](/plugin/publish#合规自检清单)。

## 能力总表

宿主按 manifest 里 `requires.capabilities` **授予 API 对象**，没声明的 capability 对应字段根本不存在
—— 不是「调了报错」，而是「这个方法就不在你的 api 上」（风险分级 = 控制台芯片配色）：

| capability | 提供 | 风险 |
|---|---|---|
| `page.dom` | `api.dom.query / queryAll / create / style` | 中 |
| `page.css` | `api.css.inject / list`（往宿主 `<head>` 注 `<style data-cde-plugin-css>`） | 中 |
| `page.main` | 主世界执行，可读写页面自身 JS 变量 | 高（需授权） |
| `ui.panel` | `api.ui.panel(...) → {el, close}`、`api.ui.toast(msg, ms)` | 低 |
| `ui.menu` | `api.ui.feature / open / quickAction`（功能页 + 面板首页快捷操作） | 低 |
| `shortcut` | `api.shortcut.register / unregister / list` | 低 |
| `storage` | `api.storage.get / set` | 低 |
| `net` | `api.net.fetch` | 中 |
| `cdp` | main 侧 `ctx.cdp(appId)`（页面侧声明它不产生任何 API 字段） | 高 |
| `fs` | （已登记，尚无对应 API） | 高 |

所有插件都有 `api.log(...)`、`api.onUnload(fn)` 与 `api.theme`（主题只读视图，无需 capability）。
逐字段签名见 [SDK 参考](/plugin/sdk)，能力与授权模型见 [manifest 参考](/plugin/manifest)。

## 功能面板：插件功能的统一入口

右下角增强徽标（`⌘⇧E` 开合）点开是功能面板：左侧导航轨（首页 / 各插件功能 / 诊断），
**首页与诊断是框架内置的**，其余分页签来自各插件。声明 `ui.menu` 后，`src/page.ts` 导出
`definePage({ component: App })` 即自动注册功能页；`api.ui.quickAction(...)` 把一键动作送上首页网格。

组件被激活时由 SDK 挂进浮层的**封闭 Shadow DOM** —— 插件 UI 天然与页面样式隔离，不用写
`all:initial` 那套防御性 CSS；分页签只在被激活时才挂载，切走即 unmount，页面重注入时整个注册表一次丢弃。

## 下一步

- [10 分钟上手](/plugin/getting-started) —— 照做能跑通的最小插件
- [开发指南](/plugin/develop) —— 生命周期、隔离世界、调试方法
- [示例拆解](/plugin/examples) —— 内置插件源码导读与踩坑
