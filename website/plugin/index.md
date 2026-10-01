---
title: 插件系统概览
---

# 插件系统概览

CDP Enhancer 的宿主只负责把浮层送进目标应用；**功能全部来自插件**。插件是「一个目录 + 一份 manifest 声明 + 可选两段代码」:

- **manifest.json**(必需)—— 声明 id、能力、匹配的应用、功能面板元信息与入口
- **src/page.ts + src/App.vue**(可选)—— 功能页 UI,Vue 3 组件，跑在目标应用的隔离世界、渲染在浮层的封闭 Shadow DOM
- **main.js**(可选)—— 跑在宿主 Node 进程，适合 CDP 直连、代理外部 API、定时任务

## 核心理念:能力即授权

宿主按 manifest 里 `requires.capabilities` **授予 API 对象**，没声明的 capability 对应字段根本不存在 —— 不是「调了报错」，而是「这个方法就不在你的 api 上」:

| capability | 提供 |
|---|---|
| `page.dom` | `api.dom.query / queryAll / create / style` |
| `ui.panel` | 独立浮层:`api.ui.panel({title,top,left}) → {el,close}`、`api.ui.toast(msg,ms)` |
| `ui.menu` | 功能面板分页签:`api.ui.feature({id,title,icon,order,mount,unmount})`、`api.ui.open(id?)` |
| `storage` | `api.storage.get/set`(宿主侧 JSON 文件) |
| `net` | `api.net.fetch` |
| `page.main` | 主世界执行，可读写页面自身 JS 变量(高风险，双重确认) |

所有插件都有 `api.log(...)` 与 `api.onUnload(fn)`。完整字段说明见 [manifest 参考](/plugin/manifest) 与 [SDK 参考](/plugin/sdk)。

## 功能面板:插件功能的统一入口

左上角增强徽标(`⌘⇧E` 开合)点开是功能面板:**「状态」页是框架内置的**，其余分页签来自各插件。声明 `ui.menu` 能力后，`src/page.ts` 导出 `definePage({ component: App })` 即自动注册功能页，分页签元信息取 manifest 的 `feature` 字段(分页签 id 带插件前缀命名空间，跨插件不会撞车)。

组件被激活时由 SDK 挂进浮层的**封闭 Shadow DOM** —— 插件 UI 天然与页面样式隔离，不用写 `all:initial` 那套防御性 CSS；分页签只在被激活时才挂载，切走即 unmount，页面重注入时整个注册表一次丢弃。

## 三种典型形态

| 形态 | 组成 | 适合 |
|---|---|---|
| 纯声明式 | 只有 manifest.json | 不需要代码，只是把某个内置行为挂到特定应用上 |
| 页面插件 | manifest + src/ | UI 面板、DOM 增强、跟页面交互的功能 |
| 全栈插件 | manifest + src/ + main.js | 需要绕 CORS、CDP 直连、定时的功能(如网络监听) |

## 下一步

- [开发指南](/plugin/develop) —— 三条命令的完整闭环，从骨架到入库
- [示例插件](/plugin/examples) —— 内置插件的源码导读
