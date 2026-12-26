---
title: 示例拆解
---

# 示例拆解：两个内置插件

两个内置插件随仓库分发，能力覆盖了全部新增 capability（`page.css` / `shortcut` / `ui.quickAction` +
既有 dom / menu / storage / cdp）—— 文档里的示例都可以从它们身上取全。
本页每节给架构小图、关键代码与踩坑；完整源码以仓库为准。

## 元素检查 `com.cdp-enhancer.element-picker`

路径：`apps/desktop/plugins/com.cdp-enhancer.element-picker/`（纯 page 插件，无 main.js）。

能力：`page.dom` `page.css` `ui.panel` `ui.menu` `shortcut` `storage`。

```mermaid
graph LR
  A[page.ts<br/>definePage + setup] --> B[service.ts<br/>模块级单例<br/>拾取/钉住/覆盖/重放]
  A --> C[App.vue<br/>功能页 UI]
  B --> D[selector.ts<br/>纯函数选择器引擎]
  B --> E[overlay.ts<br/>高亮层 DOM + CSS]
  B --> F[api.css.inject<br/>宿主 head]
  B --> G[api.storage<br/>overrides / replay]
```

### 选择器引擎：策略、评分与可测试性

`selector.ts` 是**纯函数、无浏览器全局依赖**（`DocLike` 由调用方注入），Node 22.18+ / 24 直接 strip-types 跑单测
（`test/selector.test.mjs`）。策略按分数排序：

| 策略 | 分数 | 例 |
|---|---|---|
| `#id` | 100 | `#save-draft` |
| `data-testid / data-test / data-id` | 90 | `button[data-testid="submit"]` |
| 其他稳定 `data-*` | 80 | 排除 `data-v-*` / `data-react` 一类框架痕迹 |
| `aria-label` / `name` / `placeholder` | 70 / 68 / 66 | |
| 文本（仅 a/button） | 60 | Playwright 语义 `button:text-is("发布")` |
| 结构路径 | 44 / 40 | 遇到带稳定属性的祖先即锚定截断 |

两个关键实现决策：

```ts
// 文件：…/element-picker/src/selector.ts（节选）
/** 5 位以上「字母数字混合」后缀（css-1abc2d 的 1abc2d）视为生成类名 */
export function isGeneratedClass(cls: string): boolean {
  if (!cls) return true;
  if (GENERATED_PREFIX.test(cls)) return true;         // css|sc|jsx|emotion|chakra|Mui|_\w|Styled
  const m = cls.match(/([A-Za-z0-9]{5,})$/);
  const tail = m ? m[1] : '';
  return tail.length >= 5 && /[A-Za-z]/.test(tail) && /[0-9]/.test(tail);
}

/** 最短唯一：按分数取第一个 unique 的候选；全不唯一时取分数最高者 */
export function bestCandidate(css: Candidate[]): Candidate | null {
  return css.find((c) => c.unique) ?? css[0] ?? null;
}
```

唯一性由**注入的 doc** 判定：每个候选用真实 `querySelectorAll().length` 实时算 `matches`，
UI 显示「匹配 N 个」。文本候选采用 Playwright `:text-is()` 语义（CSS 无法按文本查询），只作展示与
「复制 JS」，**不入覆盖存储** —— 因为它根本不能直接喂给 `querySelector`。

### 受控属性编辑与覆盖重放

改计算样式 = 写 `element.style`（`!important`）+ 记一条 `{ selector, prop, value, disabled }` 覆盖；
重放循环是双保险：

```ts
// 文件：…/element-picker/src/service.ts（节选）
private startReplayLoop() {
  // 5s 轮询：覆盖「导航 / 刷新后重挂」的场景
  this.replayTimer = setInterval(() => this.applyReplay(), 5000);
  // SPA 导航的节点增删 → 800ms 节流重放；只监 childList，
  // 自己 setProperty 写的是 attribute，不会自触发造成死循环
  this.observer = new MutationObserver(() => { /* 800ms 防抖 applyReplay */ });
  this.observer.observe(document.documentElement, { childList: true, subtree: true });
}
```

这是与 DevTools 的本质区别：DevTools 改完刷新就没，这里按「选择器 + 属性」存进插件 storage
（按应用分键，写入 250ms 防抖），开启「重放覆盖」后导航 / 刷新自动重新应用。

### 高亮层的样式生命周期

高亮层走 `api.css.inject(OVERLAY_CSS, { id: 'overlay' })`（重注入 / 卸载时整批清理），
DOM 只有一个容器；盒模型四色（content 蓝 / padding 绿 / border 黄 / margin 橙）是 DevTools 同款语义色，
写在宿主页面的 CSS 里拿不到 `--cde-*` 令牌，深浅切换用容器 `data-ep-theme` 属性 + `api.theme.onChange` 驱动。

### 踩坑（实测）

- **快捷键重注册先注销**：HMR 重挂时 `registerShortcut` 先 `unregister(PICK_COMBO)` 再 `register` ——
  注册表按 combo 占用，不先注销会撞「快捷键已占用」。冲突时降级 warn + toast，不打断功能页挂载。
- **quickAction 同 id 替换**：`refreshQuickAction` 每次先调旧注销函数再注册（注册表按
  `pluginId.id` 替换同 id 记录）；badge 随拾取状态更新（`picking ? 'ON' : undefined`）。
- **Shadow DOM 内别用 `document.getElementById`**：面板自己的节点在封闭 shadow 里，全局查询摸不到；
  反过来，拾取事件要用 `composedPath()` 排除来自面板的点击，否则点面板会「钉住」面板元素。
- **服务生命周期长于功能页**：用户可以只用快捷键拾取而从不打开面板页 —— 所以拾取/重放放在模块级
  单例 service（`setup` 里初始化），而不是组件的 `onMounted`。

## 网络监听 `com.cdp-enhancer.net-monitor`

路径：`apps/desktop/plugins/com.cdp-enhancer.net-monitor/`（全栈插件）。

能力：`page.dom` `ui.menu` `shortcut` `storage` `cdp`（main 侧）。

```mermaid
graph LR
  subgraph Node 主进程 main.js
    A[syncAll 对账<br/>5s + onTargets] --> B[ctx.cdp appId 句柄]
    B --> C[attach per target<br/>Network.enable 8s]
    C --> D[事件流 → 环形缓冲 2000]
    C --> E[Fetch.enable<br/>规则: block/headers/mock]
    F[registerRoute<br/>state/body/har/rules/replay]
    D --> F
  end
  G[App.vue 功能页<br/>窗口化表格 + 详情] -- useCall /state --> F
```

### 连接层：ctx.cdp 而不是自建 WebSocket

v2 删掉了自建 MiniCdp：`ctx.cdp(appId)` 复用注入器的连接与 `cdpSend` 重试层（tab inactive 自动激活）。
对账循环 + 增减回调双通道，target 消失即退订；`__closed__` 事件只标断连，等下轮重挂。
目标限制（Trae 的 `Network.enable` 超时）按[target 级隔离 + 60s 退避](/plugin/cdp#规则二目标限制要隔离不要拖垮其他-target)处理，
绝不拖垮其他 target。完整叙述见[CDP 插件指南](/plugin/cdp)。

### Fetch 改包与应答兜底

每个 `requestPaused` **必须应答**，任何分支失败兜底 `continueRequest`（否则页面请求永远挂起）；
规则总开关关闭即 `Fetch.disable`，无需刷新；插件卸载时 `onUnload` 里也要 disable（「不清掉会卡死页面」——
main.js 原注释）。三种规则（阻断 `failRequest` / 改请求头 `continueRequest{headers}` / Mock
`fulfillRequest`，body 是 base64）的完整代码见 [CDP 页](/plugin/cdp#规则一每个-requestpaused-必须应答)。

### HAR 脱敏

HAR 1.2 构造（`harEntry` / `buildHar`）与脱敏（`REDACT_HEADERS` 五个敏感头值替换 `<redacted>`）
都在纯函数区、`redact` 默认开，验收标准「导出文件里无 Authorization 字段值」。代码见 [CDP 页](/plugin/cdp#har-导出与脱敏)。

### 窗口化渲染（Shadow DOM 里的大表）

```ts
// 文件：…/net-monitor/src/App.vue（节选）
const ROW_H = 28;                                    // 固定行高是窗口化的前提
const winStart = computed(() => Math.max(0, Math.floor(scrollTop.value / ROW_H) - 10));
const winEnd   = computed(() => Math.min(rows.value, Math.floor((scrollTop.value + viewportH.value) / ROW_H) + 11));
const winRows  = computed(() =>
  rows.value.slice(winStart.value, winEnd.value).map((r, i) => ({ r, top: (winStart.value + i) * ROW_H })));
```

上下各多渲染 10 行缓冲，`scrollTop` 由容器 scroll 事件驱动、`viewportH` 用 ResizeObserver 跟随
面板缩放 —— 2000 条记录只渲染可视窗口，Shadow DOM 里不需要虚拟列表依赖。

### 踩坑（实测）

- **`Number(null) === 0`**：status / size 这类可空数值，判空必须在 `Number()` 之前 ——
  否则「进行中」的请求（status 为 null）会排到列表最前（`sortRecords` / `formatSize` 的注释原文）。
- **通配匹配按 host/path 分段锚定**：`matchUrlPattern('*.example.com/*', 'https://evil.com/.example.com/x')`
  必须是 false —— 带 scheme 的 pattern 按 scheme/host/path 分段各自锚定通配，不带 scheme 但含 `/` 的
  pattern 也按 host/path 拆（`main.js` 纯函数区，`test/lib.test.mjs` 有专门用例）。
- **控制面自流量是纯噪音**：面板对 `/state` 的轮询会被 Network 域抓到，按 `ctx.controlPlane?.port`
  识别并丢弃，否则列表被自己的刷新请求刷屏。
- **`requestPaused` 可能抢在 `requestWillBeSent` 之前**：暂存规则动作（pendingRules），正式记录建立时补登记
  阻断 / Mock 标记。

## 跑起来看

```bash
pnpm build            # 构建插件产物（含内置插件）
pnpm app              # 启动控制台，插件页能看到已装载的内置插件
```

## 动手改一个

最快的上手方式：对内置插件开 dev 模式真机改 UI —— `pnpm plugin:dev` 起来后直接改
`net-monitor/src/App.vue` 保存，目标应用里即时热更新。流程详见[开发指南](/plugin/develop#调试手段)。
