---
title: 示例插件
---

# 示例插件

内置插件的源码就是最好的参考实现，全部随仓库分发，读源码建议按下面顺序。

## element-picker —— 页面插件的极简形态

路径:`apps/desktop/plugins/com.cdp-enhancer.element-picker/`

只有 `src/page.ts` + `src/App.vue`，没有 main.js —— 展示了纯页面插件的完整形态:声明 `ui.menu` 注册功能页、用 `page.dom` 在目标页面里拾取元素、组件生命周期里做清理。

**读什么**:manifest 最小声明；`definePage` + `useApi` 的标准用法。

## net-monitor —— 全栈插件的参考实现

路径:`apps/desktop/plugins/com.cdp-enhancer.net-monitor/`

页面侧 + Node 侧的完整协作:

- **main.js**:用 `getSessions()` 拿到活动会话，对每个会话的 CDP 端口扫 `/json/list`，给每个 page target 建一条**自有的** WebSocket CDP 连接开 Network 域收集请求事件(CDP 允许同一 target 多连接，域启用按连接隔离，与注入器互不干扰)；环形缓冲(默认 800 条)+ 设置(暂停 / 抓请求头)，插件卸载时连接一并关掉
- **src/App.vue**:列表布局对齐 Chrome DevTools Network 面板；详情悬浮分栏；数据通过 `useCall()` 调 main 侧 `registerRoute` 注册的路由获取
- **manifest**:`match: {}` 对所有应用生效 —— 通用工具类插件的典型选择

**读什么**:`activate(ctx)` 的完整用法(`registerRoute` / `onUnload` / `storage`);「能放 page 侧的放 page 侧，页面世界干不了的才放 main 侧」的分工。

## 跑起来看

```bash
pnpm build            # 构建插件产物(含内置插件)
pnpm app              # 启动控制台，插件页能看到已装载的内置插件
```

控制台插件列表里能看到每个插件的状态徽标:

| 徽标 | 含义 |
|---|---|
| `BUILT` | 从已构建的 `dist/page.mjs` 加载(默认形态) |
| `DEV` | `pnpm plugin:dev` 活着，切到了 dev server 实时编译 |
| `STALE` | `src/` 比 `dist/` 新 —— 重跑 `pnpm plugin:build` 即可 |

## 动手改一个

最快的上手方式:对内置插件开 dev 模式真机改 UI —— `pnpm plugin:dev` 起来后，直接改 `net-monitor/src/App.vue` 保存，目标应用里即时热更新。流程详见[开发指南](/plugin/develop)。
