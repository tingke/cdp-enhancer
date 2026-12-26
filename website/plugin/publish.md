---
title: 发布与安装
---

# 发布与安装

本轮只支持**本地目录安装**（无插件市场 / 远端安装）。一个「插件」就是一个带 `manifest.json` 的目录，
宿主扫描两个位置：

| 位置 | 谁往里放 | 特点 |
|---|---|---|
| `apps/desktop/plugins/`（仓库内） | 框架内置插件 | 随应用分发；控制台标「内置」，删除走回收站可恢复 |
| `~/Library/Application Support/cdp-enhancer/plugins/`（运行时目录） | 你自己 / 第三方作者 | 控制台标「用户」，可启停、可移入回收站 |

两个目录的加载逻辑完全一致（`plugin-host.js` 的 `dirs`）；同名 id 冲突时**先扫描的内置目录获胜，后者忽略并记入错误**。

## 安装步骤

控制台「插件」页 →「安装插件…」：选一个含 `manifest.json` 的目录，宿主把它**复制**进用户插件目录（源目录不动，
同 id 旧版先移入回收站）。命令行方式等价于：

```bash
# 方式一：git clone（便于跟进作者更新）
git clone <作者仓库> ~/Library/Application\ Support/cdp-enhancer/plugins/com.example.awesome

# 方式二：拷贝目录（发布物就是插件目录本身，含 dist/page.mjs）
cp -R ~/Downloads/com.example.awesome ~/Library/Application\ Support/cdp-enhancer/plugins/
```

装完即生效：目录 watch 触发热重载；没在跑的宿主下次启动时扫描。控制台「插件」页能看到它，
状态徽标：

| 徽标 | 含义 |
|---|---|
| `DEV` | `pnpm plugin:dev` 活着，从 5180 实时编译加载 |
| `BUILT` | 从已构建的 `dist/page.mjs` 加载（正常形态） |
| `STALE` | `src/` 比 `dist/` 新 —— 产物过期，重跑 `pnpm plugin:build` |

::: warning 别给用户发只有 src 的目录
宿主 fail-fast：dev server 不在场且没有 `dist/page.mjs` 时直接装载失败。发布前跑一次
`pnpm plugin:build`，把 `dist/`（`page.mjs` + `.build-info.json`）一起发。
:::

## 版本与兼容

| 字段 | 宿主行为 |
|---|---|
| `version` | 语义化版本；展示用。main-world 授权记录里会落版本号（用户授权针对的是这个版本） |
| `apiVersion` | **必须为 `1`**，否则装载失败（宿主唯一硬校验的版本字段） |
| `requires.minAppVersion` | **声明性字段**：宿主当前不比对宿主版本，靠作者如实填写、用户自查。用了 v4 才有的能力（`page.css` / `shortcut` / `ctx.cdp`）就别写低于 `0.1.0` 以下的旧宿主能跑的版本 |

卸载 = 控制台「删除」→ 移入 `appSupport/plugins-trash/<id>-<时间戳>/`（不物理抹除，拷回目录即恢复）。
停用 ≠ 卸载：停用的插件照样列在控制台，只是不进注入载荷、不启动 main 侧，状态落 `plugin-state.json` 跨重启保留。

## 权限清单（发布时要向用户交代的事）

`requires.capabilities` 是插件的权限清单，控制台会按风险着色成芯片展示。发插件时在 README 里贴同款表格：

| capability | 控制台文案 | 风险 |
|---|---|---|
| `page.dom` | 读写页面 DOM | 中 |
| `page.css` | 注入页面样式 | 中 |
| `page.main` | 主世界执行 | 高（需授权） |
| `ui.panel` | 独立浮层 / 提示 | 低 |
| `ui.menu` | 功能面板页 / 快捷操作 | 低 |
| `shortcut` | 注册快捷键 | 低 |
| `storage` | 插件私有存储 | 低 |
| `net` | 网络请求 | 中 |
| `cdp` | 驱动宿主 CDP | 高 |
| `fs` | 访问文件系统 | 高（已登记，尚未有 API 字段与之对应，暂勿依赖） |

按**最小需要**声明：多声一个，控制台就多吓用户一分。

### main-world 的双闸门

`world: "main"` 的插件要过两道门才进注入载荷：

```
manifest 静态闸门                    运行时授权（真门禁）
world: "main"                        plugin-grants.json
+ confirmMainWorld: true   ──要求──→  mainWorld.<pluginId>.decision
（缺一 → 校验失败）                    granted → 进载荷
                                      denied  → 不进载荷
                                      无记录  → pending，弹窗询问
```

- 决定由用户在系统对话框里给出（Electron 外壳 `dialog.showMessageBox`），落盘 `appSupport/plugin-grants.json`，控制台可随时改 / 撤销（撤销 = 回到待授权，不是记成拒绝）。
- CLI / 测试这类无 UI 环境保持 pending：不进载荷、不写决定 —— 绝不因为「问不到人」默认放行。
- 你发 main-world 插件时，**必须在插件说明里解释为什么需要主世界**，否则用户没有理由点头。

`cdp` capability 虽然不走弹窗，但它让 main 侧代码驱动宿主 CDP（Network / Fetch 等域），风险同级 ——
同样要说明用途（抓包？改包？），并且遵循[CDP 插件的硬规则](/plugin/cdp#规则一每个-requestpaused-必须应答)。

## 合规自检清单

发布前逐条过：

- [ ] 不读取、不转发账号凭据（cookie / token / 密码类字段）；HAR 或日志导出默认脱敏（`Authorization` / `Cookie` / `Set-Cookie` 等替换为 `<redacted>`）
- [ ] 不逆向、不依赖宿主私有协议或私有文件格式
- [ ] 不自动化敏感操作（支付、发送消息、签到刷积分一类）。技术上做得到的，也不该替用户悄悄做
- [ ] 数据不出本机：不发外部网络请求（除非功能就是干这个的，且在说明里写明发去哪）
- [ ] 不用 `page.css` 覆盖页面做伪装（隐藏水印 / 换品牌标识一类）
- [ ] `match` 如实声明作用范围，别把「只给某个应用用」的插件撒向所有目标
- [ ] 卸载干净：`onUnload` 里关连接、停定时器、摘注入样式

## 宿主专属插件：不随仓库分发，风险自担

依赖某个特定宿主的私有 UI 结构、私有协议或账号体系的插件（多账号切换、跨账号会话迁移、自动签到 /
积分一类），**本仓库不内置、不背书、不提供实现指引**：

- 这类插件依赖宿主的私有实现，任何一次宿主更新都可能让它失效甚至产生副作用；
- 多数宿主的服务条款禁止自动化与多账号，后果（包括封号）由使用者自行承担；
- 仓库历史里曾有此类插件，已按此原则移出（见 `docs/archive/PLAN-v4.md` §3）。

如果你坚持要做：插件机制（manifest + `main.js` + 能力授权）是完整可用的，技术门槛不在框架侧；
但请把它当作**你自己的使用工具**分发给自己的私库，不要投放到公共渠道，也不要期望框架为它的行为兜底。
