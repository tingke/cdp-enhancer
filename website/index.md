---
layout: home

hero:
  name: CDP Enhancer
  text: 开放式桌面端增强工具
  tagline: 扫描本机 Chromium 内核应用 → 你选中一个 → 它以「增强模式」重新打开 → 注入一个浮层 → 功能由插件决定。零重签名、零侵入,唯一入口是 Chrome DevTools Protocol 官方调试通道。
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/getting-started
    - theme: alt
      text: 插件开发指南
      link: /plugin/develop
    - theme: alt
      text: GitHub
      link: https://github.com/your-org/cdp-enhancer

features:
  - icon: 🔍
    title: 全机扫描
    details: 识别本机全部 Electron / CEF / NW.js 应用,三级分类(A 可增强 / B 已在调试态 / C 不可用);端口归属用产品名 token、内核指纹、包路径多重信号校验,认错端口就不注入。
  - icon: 🪄
    title: 一应用一浮层
    details: 多 webContents 应用只在「最该显示」的视图渲染面板 —— 可见性 → 焦点 → 面积,纯函数判定;面板跟着激活的窗口和标签走,不会在标签条上冒出一排小浮层。
  - icon: 🧩
    title: 插件系统
    details: manifest 声明 + Vue 3 功能页,能力按声明授权(capability 决定 API 上有没有这个字段);Vite HMR 真机热更新,dev/prod 双源加载,内置 vue-devtools。
  - icon: 🔒
    title: 安全模型
    details: 控制面仅绑 127.0.0.1 + 会话随机 token + Origin 动态白名单;插件默认隔离世界;token / cookie / authorization 输出前脱敏;注入失败写诊断快照,绝不静默。
  - icon: 🛡️
    title: 可恢复
    details: 增强态落盘登记,刷新、跳转后自动重挂;宿主崩溃后重启自动对账,进程还活着就摘掉残留注入并列进「上次未正常退出」。
  - icon: 🖥️
    title: 桌面控制台
    details: Electron 外壳 + Tray 常驻,扫描 / 插件 / 日志三视图;内置插件管理器,DEV / BUILT / STALE 徽标一眼看清插件来源与新鲜度。
---
