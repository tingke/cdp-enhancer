# 贡献指南

欢迎 Issue 与 PR。提交前请先读 [README](README.md) 与 [DESIGN.md](docs/DESIGN.md)（设计依据与已知坑都在里面，很多「看起来是 bug」的行为是协议层面的硬约束）。

## 开发环境

- macOS（当前唯一支持平台：退出/拉起依赖 AppleScript）
- Node ≥ 22（CLI / e2e 依赖 Node 内置的 WebSocket）、pnpm ≥ 10

```bash
pnpm install          # 一次装全部 workspace 依赖
pnpm build            # overlay + console + 插件构建 + 资产同步
pnpm test:plugin      # 插件宿主断言
pnpm e2e              # 端到端（用临时 profile 的 Chrome 当靶子，用完即杀）
```

> Electron 二进制可能需要手动安装（国内网络尤其如此），步骤见 README「首次运行需要先装 Electron 二进制」。
> e2e 需要 GUI 会话；无头/受限环境里加 `--no-sandbox --disable-gpu` 仅限调试。

## 提交约定

- 提交信息用 conventional commits 前缀（`feat:` / `fix:` / `docs:` / `refactor:` / `chore:`），正文中文即可
- 一个 PR 只做一件事；改了判定规则记得同步 `DETECT_VERSION`（见 DESIGN.md 的扫描缓存一节）
- 新增能力必须同步 e2e 断言与文档

## 插件贡献

内置插件放在 `apps/desktop/plugins/<id>/`，用 `pnpm plugin:new` 生成骨架。注意 `.gitignore` 对插件目录采用**白名单制**：新增内置插件需要同步在 `.gitignore` 加一行 `!apps/desktop/plugins/<id>/`。插件能力（capabilities）按需声明，不要顺手多要。

## 行为准则

参与本项目即同意遵守 [行为准则](CODE_OF_CONDUCT.md)。
