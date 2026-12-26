---
title: 10 分钟上手
---

# 10 分钟上手：做一个「迷你高亮器」

> 前置：框架已经能跑（`pnpm build` + `pnpm app`，见[快速开始](/guide/getting-started)）。本文带你从零生成一个插件：悬停高亮页面元素、点击复制 CSS 选择器 —— 也就是[元素检查](/plugin/examples)的雏形，核心代码不到 80 行。

## 三条命令的全貌

```bash
pnpm plugin:new -- com.example.mini-highlight 迷你高亮   # 生成骨架
pnpm plugin:dev                                          # dev server：真机 HMR + vue-devtools
pnpm plugin:build                                        # 构建产物 dist/page.mjs（提交仓库）
```

`plugin:build` 支持只构建一个插件（注意不带 `--`）：`pnpm plugin:build com.example.mini-highlight`（`packages/plugin-toolkit/src/cli.mjs` 取第一个非 `-` 开头参数当插件 id）。

## 第 1 步：生成骨架

```bash
pnpm plugin:new -- com.example.mini-highlight 迷你高亮
```

生成 `apps/desktop/plugins/com.example.mini-highlight/`，含 `manifest.json`、`src/page.ts`、`src/App.vue`（一个可点的 demo 按钮）。id 必须匹配 `/^[a-z0-9][a-z0-9.-]*$/i`（`packages/plugin-toolkit/src/scaffold.mjs`）。

## 第 2 步：声明 manifest

打开 `manifest.json` 改成：

```json
{
  "id": "com.example.mini-highlight",
  "name": "迷你高亮",
  "version": "0.1.0",
  "description": "悬停描边页面元素，点击复制 CSS 选择器",
  "apiVersion": 1,
  "requires": {
    "minAppVersion": "0.1.0",
    "capabilities": ["page.dom", "page.css", "ui.panel", "ui.menu"]
  },
  "match": {},
  "world": "isolated",
  "scope": "main",
  "feature": { "id": "main", "title": "迷你高亮", "icon": "eye", "order": 100 },
  "entry": { "page": "src/page.ts" }
}
```

关键字段：

- `capabilities`：**能力即授权** —— 没声明的 API 字段根本不存在。本插件要用 DOM 事件（`page.dom`）、往宿主页面注入高亮样式（`page.css`）、toast 提示（`ui.panel`）、注册功能页（`ui.menu`）。
- `feature.icon` 填了内置图标名 `eye`；不在图标表里的字符串会原样显示（见 [design 页](/plugin/design#图标)）。

## 第 3 步：核心代码

`src/page.ts` 保持骨架原样（`definePage({ component: App })` + HMR 钩子）。把 `src/App.vue` 整个换成：

```vue
<!-- 文件：apps/desktop/plugins/com.example.mini-highlight/src/App.vue -->
<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useApi } from '@cdp-enhancer/plugin-sdk';

const api = useApi().api;
const last = ref('');

/** 最短结构路径：带 id 直接收口，否则 body > tag:nth-of-type(n) 逐级上溯 */
function selectorOf(el: Element): string {
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node !== document.body) {
    if (node.id) { parts.unshift(`#${node.id}`); return parts.join(' > '); }
    let seg = node.tagName.toLowerCase();
    const p = node.parentElement;
    const same = p ? Array.from(p.children).filter((c) => c.tagName === node!.tagName) : [];
    if (same.length > 1) seg += `:nth-of-type(${same.indexOf(node) + 1})`;
    parts.unshift(seg);
    node = p;
  }
  parts.unshift('body');
  return parts.join(' > ');
}

const hover = (e: Event) => {
  const el = e.target as Element | null;
  if (!el || el.nodeType !== 1) return;
  document.querySelectorAll('.cde-mini-hover').forEach((n) => n.classList.remove('cde-mini-hover'));
  el.classList.add('cde-mini-hover');
};
const click = (e: Event) => {
  const el = e.target as Element | null;
  if (!el || el.nodeType !== 1) return;
  e.preventDefault();
  e.stopPropagation();
  const sel = selectorOf(el);
  last.value = sel;
  navigator.clipboard?.writeText(sel).catch(() => {});
  api.ui?.toast?.(`已复制：${sel}`, 1800);
};

onMounted(() => {
  document.addEventListener('mouseover', hover, true);
  document.addEventListener('click', click, true);
  // 注意：这段样式注入宿主 <head>，拿不到浮层 Shadow DOM 里的 --cde-* 令牌，颜色写死是可以的
  api.css?.inject('.cde-mini-hover{outline:2px solid rgba(124,58,237,.9)!important;outline-offset:1px;}');
});
onUnmounted(() => {
  document.removeEventListener('mouseover', hover, true);
  document.removeEventListener('click', click, true);
  document.querySelectorAll('.cde-mini-hover').forEach((n) => n.classList.remove('cde-mini-hover'));
});
</script>

<template>
  <div class="mh-root">
    <p class="mh-hint">在宿主页面里移动鼠标高亮元素，点击复制选择器。</p>
    <code v-if="last" class="mh-last">{{ last }}</code>
  </div>
</template>

<style scoped>
.mh-root { padding: 4px 2px; color: var(--cde-text); font-size: var(--cde-fs-sm); }
.mh-hint { margin: 0 0 8px; color: var(--cde-text-2); }
.mh-last { display: block; padding: 6px 8px; border-radius: var(--cde-radius-3); background: var(--cde-surface); font-family: var(--cde-mono); font-size: var(--cde-fs-xs); word-break: break-all; }
</style>
```

两个刻意的教学点：

- **功能页样式用 `var(--cde-*)`，注入宿主页面的样式写死颜色**。插件面板渲染在浮层的封闭 Shadow DOM 里，`--cde-*` 令牌定义在那里；`api.css.inject` 写进宿主 `<head>` 的 `<style>` 看不到这些变量（元素检查的 `overlay.ts` 注释里写明了这个事实）。
- 监听器在 `onUnmounted` 摘除，高亮 class 顺手清掉 —— 功能页切走即卸载，不留下「幽灵高亮」。

## 第 4 步：真机跑起来

```bash
pnpm plugin:dev    # dev server：127.0.0.1:5180
pnpm app           # 另开一个终端：启动控制台
```

在控制台里对任意应用「以增强模式打开」，功能面板会出现「迷你高亮」分页签。

- **HMR**：dev server 活着时宿主探活 `5180/__cdp-plugin-dev` 命中，插件模块全部切到 dev 源 —— 改 `src/**` 保存即生效，无需重注入。关掉 dev server 后自动回落到 `dist/page.mjs`。
- **vue-devtools**：dev server 内置（vite-plugin-vue-devtools v7 的 `appendTo` 能把 devtools 注进非 HTML 入口），组件树与状态直接在 devtools 面板里查。
- **无宿主预览**：不起 Electron 也能调 UI —— 参考内置插件的 `preview.js`（fakeApi + `mountPage`），浏览器打开 `http://127.0.0.1:5180/<插件id>/preview.html`。做法见[开发指南](/plugin/develop#浏览器里预览-previewhtml)。

满意后收尾：

```bash
pnpm plugin:build com.example.mini-highlight
```

产物是 `dist/page.mjs` + `dist/.build-info.json`，**入库提交**（prod 从控制面静态服务加载，不走构建机）。

## 常见报错

| 症状 | 原因与解法 |
|---|---|
| 装载错误：`缺少构建产物 dist/page.mjs` | dev server 没活着且没有产物。跑 `pnpm plugin:build`，或让 `pnpm plugin:dev` 保持运行（plugin-host.js 的 fail-fast 校验） |
| dev server 起不来：5180 被占用 | 上一个 `pnpm plugin:dev` 没退干净，先 `lsof -ti :5180` 找到 pid 再 kill 后重开。宿主探活的地址可用环境变量 `CDE_DEV_ORIGIN` 覆盖（默认 `http://127.0.0.1:5180`），测试隔离本机状态时有用 |
| 功能页出来但**样式全丢** | 你在往宿主页面 `api.css.inject` 的样式里写了 `var(--cde-*)` —— 令牌只存在于浮层 Shadow DOM。功能页自己的 `<style scoped>` 不受影响（SDK 会把它合入 Shadow DOM 的 adoptedStyleSheets） |
| 页面里悬停 / 点击没反应 | ① 功能页被切走了 —— 监听器随组件 `onUnmounted` 摘除，这是设计行为；② 面板浮层自己的点击被特意忽略（参考元素检查的 `fromOverlay()`：`composedPath()` 里有 `.cde-root` 就不拾取），你的 `click` 也要加同类判断，否则点面板会选中面板元素；③ 声明 `page.dom` 是给控制台的芯片看的（「此插件读写页面 DOM」），事件监听本身不依赖它，但别漏报 |
| toast 不出现 | `api.ui.toast` 需要 `ui.panel` capability —— 未声明时字段不存在，调用是 `?.` 静默跳过 |
| 改了没生效 | 看控制台插件列表的状态徽标：`DEV`（走 dev 源）/ `BUILT`（走产物）/ `STALE`（src 比 dist 新）—— STALE 就重跑 `plugin:build` |

## 下一步

- [开发指南](/plugin/develop)：生命周期、隔离世界、Shadow DOM、page 与 main 分工的完整说明
- [SDK 参考](/plugin/sdk)：`PageApi` 全字段与组合式函数
- [示例插件](/plugin/examples)：把本文的雏形升级成产品级（稳定选择器、覆盖重放）要做对哪些事
