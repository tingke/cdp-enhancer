# 安全政策

## 报告漏洞

请不要用公开 Issue 报告安全漏洞，优先使用 GitHub 的 **Private vulnerability reporting**（仓库 Security 标签页 → Report a vulnerability）。

请在报告中包含：影响的组件（控制面 / 注入器 / 插件宿主 / CLI）、复现步骤、影响评估。会在 72 小时内确认收到；修复前请勿公开披露细节。

## 安全模型概览

- 控制面只监听 `127.0.0.1`，带会话随机 token 与 Origin 白名单（静态 + 注入期动态登记，target 摘除即撤销）
- 插件默认隔离世界，API 按 manifest 声明的 capabilities 授予，未声明的字段不存在
- 日志输出前对 token / authorization / cookie 脱敏
- `world: "main"` 的 page.main 能力需声明双闸门，并经由用户运行时授权（决定落盘可撤销，未授权不进载荷）
- 完整设计见 [DESIGN.md](docs/DESIGN.md) 的安全模型章节；面向用户的安全模型说明见[文档站](https://tingke.github.io/cdp-enhancer/guide/security)

## 已知边界（非漏洞，设计如此）

- CDP 调试端口本身无鉴权（协议限制），端口段 9600-9699 只是缓解；交付形态建议切 `--remote-debugging-pipe`
- 本机任何进程拿到 state.json（0600）即拿到控制面 token
