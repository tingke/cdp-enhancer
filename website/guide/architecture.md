---
title: 工程结构
---

# 工程结构

pnpm workspace 管理的 monorepo；文档站(`website/`)独立于 workspace 之外管理依赖，避免文档工具链影响应用工具链。

```
cdp-enhancer/
├── apps/
│   └── desktop/                  Electron 外壳(主进程 + 控制面 + CLI 共生)
│       ├── package.json          name=@cdp-enhancer/desktop,main=src/main/index.js
│       ├── electron-builder.yml  打包配置(路径相对本目录)
│       ├── src/
│       │   ├── shared/          常量、脱敏日志(被 main / cli 共用)
│       │   ├── main/
│       │   │   ├── scanner.js    三级目标扫描 + 端口归属校验
│       │   │   ├── launcher.js   三级降级退出 / 带参拉起 / 幂等分支
│       │   │   ├── cdp-client.js 逐 target 直连 + inactive 自动激活重试
│       │   │   ├── injector.js   清理 → 注入 → 回读校验 → loadEventFired 重挂
│       │   │   ├── payload.js    载荷组装(清理 + 幂等守卫 + 占位符替换)
│       │   │   ├── control-plane.js  HTTP 控制面(token / Origin 校验)
│       │   │   ├── session.js    多目标会话管理 + target 轮询
│       │   │   ├── plugin-host.js manifest 校验 + 能力授权 + 热重载
│       │   │   └── index.js      Electron 主进程(Tray 常驻)
│       │   ├── preload/index.cjs contextBridge
│       │   └── cli.js            CLI 入口(与外壳共用同一套引擎)
│       ├── plugins/              内置插件(随应用分发，运行时加载)
│       ├── resources/            构建期同步进来的产物(overlay.iife.js + console/)—— 不入库
│       └── scripts/sync-assets.mjs  把两个 Vite 子包的产物拷进 resources/
├── packages/
│   ├── overlay/                  @cdp-enhancer/overlay:注入浮层(Vue 3 → 单文件 IIFE)
│   ├── console/                  @cdp-enhancer/console:控制台 UI(Vue 3 + Vite)
│   ├── plugin-sdk/               @cdp-enhancer/plugin-sdk:插件 SDK(definePage / 组合式函数 / vue-shim)
│   └── plugin-toolkit/           @cdp-enhancer/plugin-toolkit:插件脚手架 / 构建 / dev CLI
├── website/                      官网与文档站(VitePress，独立安装依赖)
├── docs/
│   ├── DESIGN.md                 设计文档(架构取舍 + 踩坑实录)
│   └── PLUGIN_DEV.md             插件开发指南(与官网「插件开发」分区同步)
├── test/
│   ├── e2e.js                    端到端验证(74 项断言，Chrome 靶子)
│   ├── plugin-admin.mjs          插件管理链路断言
│   └── plugin-assets.mjs         插件静态服务断言
└── tools/scan-targets.py         独立扫描工具(Python 版)
```

## 产物从哪来

两个 Vite 子包(`overlay`、`console`)各产出到自己的 `dist/`，由 `pnpm build:assets`(`sync-assets.mjs`)统一同步进 `apps/desktop/resources/`，再被 Electron 在 dev 与打包后读取(`app.getAppPath()/resources`)。插件 `dist/page.mjs` 例外:**入库提交**,prod 从控制面静态服务加载。

## 常用命令(根目录执行)

```bash
pnpm install        # 一次装全部 workspace 依赖
pnpm build          # 构建 overlay + console + 插件，并同步产物到 resources/
pnpm app            # 启动 Electron 控制台
pnpm plugin:new     # 生成插件骨架
pnpm plugin:dev     # 插件 dev server(真机 HMR)
pnpm plugin:build   # 构建插件产物
pnpm test:plugin    # 插件管理链路断言
pnpm e2e            # 先构建插件与 overlay，再跑端到端
pnpm docs:dev       # 本地跑文档站(见 website/)
```

## 文档站(website/)为什么独立安装

文档站工具链(VitePress)与应用工具链(Vite 5 + Vue 3)版本节奏不同；混进同一个 hoisted workspace 会触发整棵 `node_modules` 重建(含 Electron 二进制重新下载)。所以 `website/` 用 `--ignore-workspace` 独立安装，互不牵连。
