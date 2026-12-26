# 贡献指南

欢迎 Issue 与 PR。提交前请先读 [README](README.md) 与 [DESIGN.md](docs/DESIGN.md)（设计依据与已知坑都在里面，很多「看起来是 bug」的行为是协议层面的硬约束）。

## 开发环境

- macOS 12+ / Windows 10+ / 主流 Linux 发行版（glibc ≥ 2.28）；macOS 是当前验证环境，
  Windows / Linux 真机验收见 [docs/platform-checklist.md](docs/platform-checklist.md)
- Node ≥ 22（推荐 24：内置插件单测直接运行 `.ts`，依赖 Node 22.18+ 的 type stripping；CLI / e2e 用内置 WebSocket）
- pnpm 10.18（`packageManager` 已锁定）

```bash
pnpm install          # 一次装全部 workspace 依赖
pnpm build            # overlay + console + 插件构建 + 资产同步
pnpm test             # 全部单测（宿主 / 控制面 / 平台层 / 静态服务 / 内置插件）
pnpm typecheck        # 插件 SDK 类型检查
pnpm e2e              # 端到端（先 build，再用临时 profile 的 Chrome 当靶子，用完即杀）
pnpm docs:build       # 文档站构建校验（改了 website/ 或 README 时）
```

CI 会跑同样的检查：Node 24（macOS + Linux）、最低 Node 22.18、headless Chrome e2e、文档站构建。
提交 PR 前跑一遍 `pnpm build && pnpm test && pnpm e2e` 最稳妥。

> Electron 二进制可能需要手动安装（国内网络尤其如此），步骤见 README「首次运行需要先装 Electron 二进制」。
> e2e 需要图形会话或 headless Chrome。受限环境可用 `CDE_E2E_NO_SANDBOX=1` 降级沙盒参数、
> 用 `CDE_E2E_CHROME=/绝对路径/chrome` 指定浏览器；这些仅限调试 / CI，不要写进分发配置。

## 提交约定

- 提交信息用 conventional commits 前缀（`feat:` / `fix:` / `docs:` / `refactor:` / `chore:`），正文中文即可
- 一个 PR 只做一件事；改了判定规则记得同步 `DETECT_VERSION`（见 [DESIGN.md](docs/DESIGN.md) 的扫描缓存一节）
- 不要提交个人路径、凭据、内部文档或本地验证截图；界面 / 行为变更请附证据说明
- 新增能力必须同步测试与文档；内置插件对应单测在 `apps/desktop/plugins/<id>/test/`
- PR 前请对照 `.github/PULL_REQUEST_TEMPLATE.md` 的检查清单

## 插件贡献

内置插件放在 `apps/desktop/plugins/<id>/`，用 `pnpm plugin:new` 生成骨架。注意 `.gitignore` 对插件目录采用**白名单制**：新增内置插件需要同步在 `.gitignore` 加一行 `!apps/desktop/plugins/<id>/`。插件能力（capabilities）按需声明，不要顺手多要。

## 行为准则

参与本项目即同意遵守 [行为准则](CODE_OF_CONDUCT.md)。
