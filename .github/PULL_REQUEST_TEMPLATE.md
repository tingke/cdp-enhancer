## 改了什么

<!-- 一句话说明，关联 Issue：Closes # -->

## 为什么

<!-- 问题背景 / 行为变化；框架设计取舍请指向 docs/DESIGN.md 或补一段说明 -->

## 验证

- [ ] `pnpm build`
- [ ] `pnpm test`（全量单测）与 `pnpm typecheck`
- [ ] `pnpm e2e`（涉及注入 / 控制面 / 会话 / 插件宿主时必跑）
- [ ] `pnpm docs:build`（改了 `website/` 或 README 时）
- [ ] 新增能力已同步测试与文档；改了判定规则已 `DETECT_VERSION` +1
- [ ] 无凭据 / 个人路径 / 内部文档残留

## 截图 / 说明

<!-- 界面改动附前后对比。破坏性变更请注明 -->
