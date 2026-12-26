# 文档索引

本目录存放项目的过程文档与设计记录；面向使用者的手册与插件开发指南在
[`website/`](../website/)（构建后发布到 [文档站](https://tingke.github.io/cdp-enhancer/)）。

| 文档 | 适合谁 | 内容 |
|---|---|---|
| [DESIGN.md](DESIGN.md) | 贡献者 / 架构评审 | 架构取舍、安全模型、注入策略与踩坑实录（附录按时间记录） |
| [ROADMAP.md](ROADMAP.md) | 贡献者 / 用户 | 已完成 / 待办条目、验收标准与落地记录 |
| [platform-checklist.md](platform-checklist.md) | Windows / Linux 发版验收 | 真机验收清单（未勾选 = 尚未验证） |
| [PLUGIN_DEV.md](PLUGIN_DEV.md) | 插件作者 | 命令速查；完整指南见 [文档站 · 插件开发](../website/plugin/index.md) |
| [archive/PLAN-v4.md](archive/PLAN-v4.md) | 历史研究 | v4「框架优先」规划（已落地） |
| [archive/SPEC-v4-api.md](archive/SPEC-v4-api.md) | 历史研究 | v4 API 契约与变更记录（已冻结） |
| [screenshots/](screenshots/) | README / 文档 | 界面截图副本 |

## 文档的单一正本

- 面向用户的指南：`website/guide/`
- 插件开发：`website/plugin/`
- 命令与根 `package.json` 的 `scripts` 以实际代码为准；改了脚本请同步 README 与 `website/`
- 设计依据与历史：`docs/DESIGN.md` 的附录 B 之后为按时间追加的记录，可能保留当时语境，以最新附录和代码为准
