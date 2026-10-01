---
title: 快速开始
---

# 快速开始

## 前置要求

- **macOS**(Apple Silicon 或 Intel)—— 扫描、AppleScript 退出、`.app` 判定都依赖 macOS
- Node.js ≥ 20 与 pnpm
- 一批 Chromium 内核应用(Electron / CEF / NW.js 均可)

## 安装与构建

```bash
git clone https://github.com/your-org/cdp-enhancer.git
cd cdp-enhancer
pnpm install        # 一次装全部 workspace 依赖
pnpm build          # 构建浮层 IIFE 与控制台,并同步产物到 apps/desktop/resources
```

## 首次运行需要先装 Electron 二进制

`npm i electron` 只装包、不一定会把二进制拉下来。国内网络建议走镜像,且**架构要对**:

```bash
V=44.3.0; A=arm64          # Intel 机器改成 x64
curl -L -o /tmp/e.zip "https://npmmirror.com/mirrors/electron/$V/electron-v$V-darwin-$A.zip"
mkdir -p node_modules/electron/dist
unzip -oq /tmp/e.zip -d node_modules/electron/dist/
```

然后写 `node_modules/electron/path.txt`:

::: warning 必须用代码写,不要用 echo
`echo` 会带上换行符,electron 的路径解析不做 trim,会把 `Electron.app/Contents/MacOS/Electron\n` 当成不存在 → 触发它重新下载二进制(表现为卡死)。

```bash
node -e "require('fs').writeFileSync('node_modules/electron/path.txt','Electron.app/Contents/MacOS/Electron')"
```
:::

## 启动

```bash
# 方式一:桌面 App(Electron 控制台,Tray 常驻)
pnpm app

# 方式二:CLI(与外壳共用同一套引擎)
node apps/desktop/src/cli.js scan                    # 看看有哪些应用可增强
node apps/desktop/src/cli.js enhance -- Obsidian     # 以增强模式打开(Ctrl+C 退出并清理)
node apps/desktop/src/cli.js serve                   # 常驻控制面,通过 HTTP API 操作

# 宿主已在跑时,让 CLI 去指挥它(读 state.json 里的端口与令牌)
node apps/desktop/src/cli.js host -- status
node apps/desktop/src/cli.js host -- enhance md.obsidian
node apps/desktop/src/cli.js host -- logs --tail 40
node apps/desktop/src/cli.js host -- stop            # 让宿主优雅退出并还原全部增强
```

::: warning 重启有数据风险
「增强模式」意味着目标应用会退出并重新拉起(CDP 端点只在进程启动时刻存在)。退出走三级降级(AppleScript → SIGTERM → SIGKILL),首次会请求 macOS「自动化」授权。**编辑器类应用请先保存。**
:::

## 验证安装

```bash
pnpm e2e
```

用临时 profile 的 Chrome 当靶子(用完即杀,不碰你正在跑的应用),覆盖 66 项断言:端口归属校验(含严格门槛)、视图角色判定与 origin 解析、页面源白名单、附着、注入、Shadow DOM 封闭性、隔离世界、上行通道、刷新/跳转重挂、幂等性、插件执行与存储、增强态落盘与崩溃对账等。

::: tip 无头/受限环境
需要登录 macOS 桌面会话才能跑 GUI;无头/受限环境里 Electron 的 GPU 子进程可能起不来,加 `--no-sandbox --disable-gpu` 可以绕过(仅调试用,不要写进分发配置)。
:::
