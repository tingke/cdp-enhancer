# 插件开发 · 跳转页

> 本文件已瘦身：插件开发文档的**唯一正本是 VitePress 文档站**（`website/plugin/`，本地 `pnpm docs:dev` 预览），
> 本文只保留跳转与本地命令速查，避免两份漂移。

## 文档站各页

| 页 | 内容 |
|---|---|
| [概览](../website/plugin/index.md) | 插件能做什么 / 不该做什么、能力总表（capability × 风险）、目录结构 |
| [10 分钟上手](../website/plugin/getting-started.md) | `plugin:new` → `plugin:dev` → `plugin:build` 全流程，做一个「迷你高亮器」；dev HMR 与常见报错 |
| [开发指南](../website/plugin/develop.md) | 生命周期、隔离世界、封闭 Shadow DOM、page 与 main 分工、调试方法（dev server / vue-devtools / preview.html） |
| [manifest 参考](../website/plugin/manifest.md) | 全部字段、capability 清单、`feature.icon` 三种取值、match / scope 语义、主世界双闸门 |
| [SDK 参考](../website/plugin/sdk.md) | `PageApi` 全字段签名、组合式函数（useApi / useCall / useStorage / useInterval / useShortcut / useCss）、main 侧 `activate(ctx)` 与 `ctx.cdp` |
| [网络与 CDP 插件](../website/plugin/cdp.md) | `ctx.cdp` 开 Network / Fetch 域、requestPaused 应答兜底、目标限制退避、HAR 脱敏 |
| [UI 设计规范](../website/plugin/design.md) | `--cde-*` 令牌全表、强调色、图标、组件配方、可访问性、深浅主题注意事项、插件页尺寸 |
| [示例拆解](../website/plugin/examples.md) | 元素检查 v2 与网络监听 v2：架构图、关键代码、踩坑实录 |
| [发布与安装](../website/plugin/publish.md) | 本地目录安装、版本与兼容、权限清单与授权、合规自检清单、宿主专属插件风险声明 |
v4 契约与决策记录见 [`docs/archive/SPEC-v4-api.md`](archive/SPEC-v4-api.md)（§11 变更记录）；规划见 [`docs/archive/PLAN-v4.md`](archive/PLAN-v4.md) §7。

## 本地命令速查

```bash
# —— 插件 ——
pnpm plugin:new -- com.example.my-plugin 我的插件   # 生成 TS + SFC 骨架（apps/desktop/plugins/<id>/）
pnpm plugin:dev                                    # dev server（127.0.0.1:5180）：真机 HMR + vue-devtools
pnpm plugin:build                                  # 逐插件构建 dist/page.mjs（产物入库提交）
pnpm plugin:build com.example.my-plugin            # 只构建一个插件（不带 --，第一个非 - 开头参数即插件 id）

# —— 测试（需要 Node ≥ 22；内置插件 .ts 单测需要 22.18+，推荐 24）——
pnpm test               # 全量单测：插件宿主 + 控制面 + 平台层 + 插件静态服务 + 内置插件纯函数
pnpm test:plugins       # 只跑内置插件纯函数单测（selector / 网络监听）
pnpm test:plugin        # 插件宿主断言（manifest 校验 / 能力授权 / 快捷键 / css / 生命周期）
pnpm test:host          # prefs / 控制面路由 / ctx.cdp 句柄断言
pnpm test:unit          # 宿主三套：plugin-admin + host-services + platform
pnpm typecheck          # 插件 SDK 类型检查

# —— 全量 ——
pnpm e2e                # 先 build 再跑端到端（Chrome 靶子）
pnpm docs:dev           # 文档站本地预览；pnpm docs:build 构建校验死链
```
