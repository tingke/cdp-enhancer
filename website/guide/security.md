---
title: 安全模型
---

# 安全模型

本工具会向第三方应用注入代码，安全边界是设计的第一优先级。多层防御如下:

| 层 | 措施 |
|---|---|
| 端口归属 | `/json/version` + `/json/list` 多重信号(产品名 token / 内核大版本指纹 / 包路径 / 标题)，端口上跑的不是目标应用就不注入 —— 历史教训:任意 Chromium 被误认后，注入被发进了同端口的另一个 AI IDE |
| 复用端口更严 | B 类目标(别人已开着的调试端口)门槛从 2 分提到 3 分，不接受「仅内核版本相同」这一条证据 |
| 控制面 | 仅绑 `127.0.0.1` + 会话随机 token + Origin 白名单(静态白名单 + 注入期按 target 动态登记页面源，摘掉即撤销) |
| 注入 | 强制 `exceptionDetails` 检查 + DOM 回读双确认，失败写诊断快照，绝不静默 |
| 插件 | 默认隔离世界；能力按声明授予；`world: "main"` 需显式声明 `confirmMainWorld: true` |
| 自我保护 | 排除本工具自身，**并排除本进程的祖先进程**(本工具跑在某个 Electron 宿主内部时，注入它等于切断自己) |
| 崩溃可恢复 | 增强态落盘；启动时对账，进程还活着就自动摘掉注入并列进「上次未正常退出」 |
| 日志 | token / authorization / cookie 输出前脱敏 |

## 几个关键细节

### 端口本身无鉴权是协议限制

CDP 调试端口(`--remote-debugging-port`)没有任何鉴权能力，这是协议设计使然。端口段固定在 9600-9699 只是缓解(缩小被其他工具撞上的面)，不根治。**交付形态建议切 `--remote-debugging-pipe`**，让调试通道走 stdio 管道、不暴露网络端口。

### Origin 白名单为什么是动态的

页面是 `https://js.design` 这类正常网页源时，静态白名单(`null` / `file://` / `app://` / 本机)放不进去，浏览器拿不到 CORS 头，浮层挂得上但面板会直接显示 Failed to fetch。所以注入哪个 target 就把它的源登记进来、target 摘掉自动撤销。**鉴权仍然只看 token**,Origin 白名单只解决浏览器侧 CORS。

### page.main 是高危能力

默认隔离世界共享 DOM，但看不到页面自身的 JS 变量。声明 `page.main` 能力的插件会在主世界执行，可读写页面自身的 JS 状态 —— 因此 manifest 需显式 `world: "main"` 且 `confirmMainWorld: true` 双重确认，**并且**要用户运行时授权：首次加载弹系统对话框，决定落盘 `plugin-grants.json`，可在控制台「插件」页撤销；未授权的插件不进注入载荷。

### 首次增强的 macOS 授权

退出目标应用走三级降级(AppleScript → SIGTERM → SIGKILL),AppleScript 首次使用会请求 macOS「自动化」授权 —— 这是系统行为，不是本工具额外收集什么。
