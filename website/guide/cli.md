---
title: CLI 与控制面
---

# CLI 与控制面

CLI(`apps/desktop/src/cli.js`)与 Electron 外壳共用同一套引擎:扫描、launcher、注入器、控制面。

## CLI 命令

| 命令 | 作用 |
|---|---|
| `scan [--json] [--noCache]` | 扫描本机 Chromium 内核应用(macOS `.app` / Windows 安装目录 / Linux `.desktop`)，输出三级分类；`--json` 供脚本消费 |
| `scan:v` | 同上，附带判定证据(端口归属校验的打分明细) |
| `probe -- <port>` | 端口归属校验:这个端口上跑的是谁 |
| `enhance -- <appId\|名称\|路径> [--force]` | 单目标增强闭环(扫描 → 退出 → 带参拉起 → 注入) |
| `serve [--port 47311]` | 启动控制面常驻(无 GUI) |
| `status` | 列出当前处于调试态的应用 |
| `host -- <子命令>` | 指挥**正在运行**的宿主:`status` / `apps` / `plugins` / `logs` / `enhance` / `inject` / `restore` / `stop` |

> 宿主没在跑时，`host` 子命令会直接报错提示先执行桌面 App 或 `serve`。

## 控制面 API

```
GET  /api/health                     探活(无需 token)
GET  /api/apps                       扫描结果
GET  /api/plugins                    已加载插件(不含插件目录路径)
GET  /api/plugin-assets/:id/*        插件构建产物(公开静态资产，免 token)
POST /api/plugins/setEnabled         启用 / 停用插件 { id, enabled }
POST /api/plugins/reload             重扫插件并重注入
GET  /api/ui-prefs                   读取 UI 偏好(主题 / 徽标 / 面板 / 快捷键…)
PUT  /api/ui-prefs                   保存 UI 偏好 { patch }(深合并)
GET  /api/grants                     main-world 授权决定
POST /api/grants/set                 设置 / 撤销 main-world 授权
GET  /api/status                     宿主、全部会话、崩溃遗留(orphans)
GET  /api/logs?tail=N                日志尾部(已脱敏)
POST /api/enhance   { appId }        增强
POST /api/restore   { appId }        还原
POST /api/inject    { appId, targetId? }  重新注入
POST /api/eval      { appId, targetId?, expression }
POST /api/emit      浮层/插件 → 宿主事件
POST /api/plugin/storage             插件私有存储
POST /api/shutdown                   请求宿主优雅退出(会先还原)
```

所有请求(除 health)需带 `x-cde-token` 头；例外是 `GET /api/plugin-assets/*`(插件构建产物公开、无秘钥，免 token)。控制面只监听 `127.0.0.1`。

## 宿主发现:state.json

宿主启动时会把**端口与令牌写进 appSupport 目录下的 `state.json`(0600)**——按平台:macOS `~/Library/Application Support/cdp-enhancer/`、Windows `%APPDATA%\cdp-enhancer\`、Linux `$XDG_CONFIG_HOME/cdp-enhancer/`(缺省 `~/.config/cdp-enhancer/`)。CLI 的 `host` 子命令靠它找到并连上正在跑的宿主。令牌本来就在注入载荷里、存在于页面 JS 世界，落盘不额外扩大暴露面。安全模型的完整说明见[安全模型](/guide/security)。
