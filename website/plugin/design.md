---
title: 插件 UI 设计规范
---

# 插件 UI 设计规范

> 目标只有一个：**第三方插件在深浅两种主题下都像框架原生的**。做法也只有一个：不发明自己的视觉，
> 全部用框架的 `--cde-*` 令牌（源码 `packages/ui/src/tokens.css`，深浅双套，面板 Shadow DOM 根上定义）。
> 内置的两个插件是本规范的实现样本，两个插件的功能页 `<style scoped>` 里硬编码 hex 数量为 **0**。

## 令牌全表

根元素约定：`data-cde-theme="dark|light"` + `data-cde-accent="<id>"`（浮层会替你设好，插件页直接用变量）。

### 基底与表面

| 令牌 | 深色（默认） | 浅色 | 用途 |
|---|---|---|---|
| `--cde-bg` | `#0c0f1d` | `#f4f5fb` | 页面底 |
| `--cde-bg-2` | `#131729` | `#ebeef7` | 次级底 |
| `--cde-surface` | `rgba(255,255,255,.06)` | `rgba(255,255,255,.72)` | 卡片 |
| `--cde-surface-2` | `rgba(255,255,255,.1)` | `rgba(255,255,255,.92)` | 输入框 / hover 面 |
| `--cde-surface-3` | `rgba(255,255,255,.14)` | `#ffffff` | 弹层 / 高一级表面 |
| `--cde-border` | `rgba(255,255,255,.1)` | `rgba(15,20,40,.1)` | 常规描边 |
| `--cde-border-2` | `rgba(255,255,255,.18)` | `rgba(15,20,40,.18)` | 强调描边 |
| `--cde-glass` / `--cde-glass-2` | `rgba(14,17,32,.78)` / `rgba(20,24,44,.72)` | `rgba(255,255,255,.78)` / `rgba(255,255,255,.7)` | 玻璃底 |
| `--cde-shadow` / `--cde-shadow-sm` | 大/小投影（深色更重） | 浅色更轻 | 弹层 / 抽屉 |

### 文本与状态色

| 令牌 | 深色 | 浅色 |
|---|---|---|
| `--cde-text` | `#eef0f8` | `#141828` |
| `--cde-text-2` | `#a3a8bf` | `#5a6078` |
| `--cde-text-3` | `#6b7089` | `#8a90a8` |
| `--cde-ok`（+`-rgb`） | `#34d399`（52 211 153） | `#059669`（5 150 105） |
| `--cde-warn`（+`-rgb`） | `#fbbf24`（251 191 36） | `#d97706`（217 119 6） |
| `--cde-err`（+`-rgb`） | `#fb7185`（251 113 133） | `#e11d48`（225 29 72） |
| `--cde-info`（+`-rgb`） | `#60a5fa`（96 165 250） | `#2563eb`（37 99 235） |

### 强调色（用户可换，六选）

| `data-cde-accent` | 名称 | `--cde-accent` → `--cde-accent-2` |
|---|---|---|
| `violet`（默认） | 紫罗兰 | `#7c3aed` → `#6366f1` |
| `blue` | 海蓝 | `#2563eb` → `#0891b2` |
| `emerald` | 翡翠 | `#059669` → `#0d9488` |
| `rose` | 玫瑰 | `#e11d48` → `#db2777` |
| `amber` | 琥珀 | `#d97706` → `#ea580c` |
| `mono` | 石墨 | `#64748b` → `#475569` |

派生变量：`--cde-accent-rgb`（空格分隔，配 `rgba(var(--cde-accent-rgb) / .18)` 这种透明度写法）、
`--cde-accent-text`（深色下自动提亮的文字/图标色，如 violet 深色为 `#a78bfa`）、
`--cde-accent-border`（强调描边）、`--cde-accent-soft`（`rgba(var(--cde-accent-rgb) / .14)`，强调底色）。
**主按钮 / 链接 / 选中态永远用这一组，不要直接用 `--cde-accent` 当文字色** —— 浅色强调色当文字对比不够。

### 字体、字号与动效

| 令牌 | 值 |
|---|---|
| `--cde-font` | 系统栈（SF Pro / PingFang SC），**不加载 Web 字体**（注入第三方应用要过 CSP，控制台要离线可用） |
| `--cde-mono` | `ui-monospace, SFMono-Regular, Menlo, …` |
| `--cde-fs-xs / -sm / (默认) / -md / -lg` | `11 / 12 / 13 / 14 / 16px`；最小字号 11px |
| `--cde-radius / -2 / -3` | `12 / 8 / 6px` |
| `--cde-blur` | `18px`（深）/ `20px`（浅）；用户可在控制台调 |
| `--cde-motion` / `--cde-ease` | `180ms` / `cubic-bezier(.2,.8,.2,1)`；`prefers-reduced-motion: reduce` 时 `--cde-motion` 归 `0ms` |

## 图标

图标来自 `@cdp-enhancer/ui`（Lucide 风格内联 SVG，`currentColor` 描边、无依赖、随主题变色）：

```vue
<!-- 文件：apps/desktop/plugins/com.cdp-enhancer.net-monitor/src/App.vue（用法示例） -->
<script setup lang="ts">
import { Icon } from '@cdp-enhancer/ui/vue';
</script>
<template>
  <button class="nm-btn"><Icon name="pause" :size="11" />暂停</button>
</template>
```

- `<Icon name="…" :size="16" :stroke="2" />`（`@cdp-enhancer/ui/vue`）；字符串形态用 `iconSvg(name)`（`@cdp-enhancer/ui`）。
- 全部图标名以 `ICON_NAMES` 为准（`packages/ui/src/icons.js`，58 枚）。常用：`home` `search` `activity` `network` `mouse-pointer` `settings` `puzzle` `zap` `terminal` `copy` `trash` `check` `refresh` `x` `play` `pause` `filter` `download` `eye` `sun` `moon` `alert` `info` `list` `grid` `sliders` `clock` `tag`。
- `manifest.feature.icon` 与 `quickAction.icon` 都走 `resolveIcon()`：内置图标名 → SVG；`<svg` 开头的字符串 → 原样内联；**其他字符串原样当文本显示**（兼容旧插件，所以 emoji 也能用但不推荐）。

## 组件配方

以下配方全部摘自两个内置插件，抄它们的 class 结构即可。

**按钮 / 芯片**（element-picker `App.vue` 的 `.ep-btn` / `.ep-kbd`）：强调底 + 强调描边 + 强调文字三件套，
hover 用 `filter: brightness(1.12)` 而不是换色：

```css
/* 文件：…/element-picker/src/App.vue（节选） */
.ep-btn {
  padding: 5px 12px; border-radius: var(--cde-radius-3);
  border: 1px solid var(--cde-accent-border);
  background: var(--cde-accent-soft); color: var(--cde-accent-text);
  font-size: var(--cde-fs-xs); font-weight: 600;
  transition: filter var(--cde-motion) var(--cde-ease);
}
.ep-btn.is-on {  /* 危险/激活态用 -rgb 透明度组合 */
  background: rgba(var(--cde-err-rgb) / 0.16);
  border-color: rgba(var(--cde-err-rgb) / 0.45);
  color: var(--cde-err);
}
.ep-kbd { padding: 2px 6px; border: 1px solid var(--cde-border); background: var(--cde-surface);
          font-family: var(--cde-mono); font-size: var(--cde-fs-xs); color: var(--cde-text-2); }
```

**卡片**：`--cde-surface` 底 + `--cde-border` 描边 + `--cde-radius-2` 圆角 + `--cde-fs-xs` 的次要行
（element-picker 的 `.ep-card`；面板首页的宿主卡、快捷操作网格同款）。

**开关**：checkbox + 自绘胶囊，选中态 `background: var(--cde-accent)`、未选中 `var(--cde-surface-2)`，
宽高 ≥ 28×16（net-monitor 的 HAR 选项、面板首页功能开关同款）。原生 checkbox 不改外观会突兀，至少调 `accent-color`。

**表格**：行高固定（net-monitor 用 28px）+ hover 行 `var(--cde-surface)` + 等宽字体列（URL / 数值）+
状态列按 `--cde-ok/info/warn/err` 语义着色；表头吸顶。**列宽用 `min-width: 0` + ellipsis**，
面板宽度 360–520px 变化时不能横向撑破。

**空态**：一行说明 + 一个行动按钮，`--cde-text-3` 弱化展示，图标用 `inbox` / `puzzle`
（面板首页「还没装插件 → 开发文档」是标准样本）。

**错误**：文案用 `--cde-err`，容器 `rgba(var(--cde-err-rgb) / .12)` 底 + `/.4` 描边；
错误必须给下一步动作（「重试」「打开诊断」），不要只报错码。

**徽标 / 芯片（badge）**：小圆角胶囊，语义色 `rgba(var(--cde-*-rgb) / .16)` 底；
net-monitor 的「阻断 / Mock」、控制台的能力风险芯片（低/中/高 → ok/warn/err）同款。

**详情抽屉**：`@container` 查询控制窄屏时落到下方（net-monitor 的 `.nm-stage`），
宽屏右分栏、窄屏上下堆叠，别写死断点。

## 可访问性

- **对比 ≥ 4.5:1**：正文与背景。玻璃底必须带 alpha，浅色玻璃上用深字 —— 两套主题都要过，别只调一套。
- **触达面积**：可点元素 ≥ 24×24（图标按钮算上 padding）。
- **动效**：统一 `var(--cde-motion) var(--cde-ease)`；`prefers-reduced-motion` 下令牌自动归零，
  自己写的 `transition` 引用令牌即可免费获得降级。
- **可选中可复制**：net-monitor 的详情区显式覆盖了浮层全局的 `user-select: none` —— 展示 URL、JSON、
  选择器的地方允许选中是硬要求。

## 深浅主题注意事项

1. **插件功能页里不写死 hex**。两个内置插件的功能页样式 hex 数量是 0，颜色一律 `var(--cde-*)`；
   需要透明度组合用 `rgba(var(--cde-*-rgb) / .16)`，别拿 `color-mix` 赌旧内核。
2. **`api.css.inject` 的样式是例外**：它进宿主 `<head>`，Shadow DOM 外拿不到 `--cde-*`。
   要跟随主题就在容器上放自己的属性（`data-ep-theme`），由 `api.theme.onChange` 驱动切两套值 ——
   这是元素检查 `overlay.ts` 的做法（高亮四色是 DevTools 语义色，写死是合理的）。
3. **`api.ui.panel` / `api.ui.toast` 不用管主题**：宿主按 `api.theme.resolved` 每次调用时选深浅配色。
4. **别猜 resolved**：要读主题用 `api.theme.resolved` / `api.theme.onChange(cb)`（所有插件可读，无需 capability），
   不要自己 `matchMedia` —— 用户钉死的模式可能与系统不同。

## 插件页尺寸

| 形态 | 尺寸 |
|---|---|
| 面板默认 | 420×600 |
| 拖角缩放范围 | 360–520 × 440–760 |
| 头部 `⛶` 整屏 | 跟随宿主窗口（net-monitor 预览用 1500×920 验证大视野布局） |

设计约束：任何状态在 360px 宽下不能出现横向滚动条；需要大视野的页（表格、瀑布）把「整屏」作为主要形态设计，
面板形态只保证可用。
