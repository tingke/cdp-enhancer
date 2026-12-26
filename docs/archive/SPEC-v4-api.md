# v4 API 契约（冻结）

> **归档说明**：本文写于 2026-12-15，记录 v4 实施当时的规划 / 契约与协作过程，文中的分工、代理角色、
> 行号与「当前」状态都是当时语境；现状以 [ROADMAP](../ROADMAP.md)、[DESIGN](../DESIGN.md) 与代码为准。

> 2026-12-15。本文是 `PLAN-v4.md` 的实施契约：Round 1 三个子代理并行开发，**都以本文为准，不得自行改契约**；发现契约问题在汇报里提出，由主代理裁决。
> 实现与本文不一致时，以本文为准修实现；本文变更需主代理更新并写明「变更记录」。

## 0. 分工与文件所有权（禁止越界编辑）

| 代号 | 职责 | 可编辑 | 禁止编辑 |
|---|---|---|---|
| **A · plugin-api** | F1 / F2 / F3 的宿主侧（载荷序言注册表 + 页面侧授权）+ SDK + 断言 | `apps/desktop/src/main/payload.js`；`apps/desktop/src/main/plugin-host.js` 中 **仅** `buildPageRuntime` 函数；`packages/plugin-sdk/src/*`；`test/plugin-admin.mjs` | plugin-host.js 其余部分、constants.js、overlay、console、index.js、control-plane.js、package.json |
| **B · overlay** | 注入浮层重做（§4） | `packages/overlay/**`（含 package.json 的 scripts、vite 配置、新增 dev.html） | 其他一切 |
| **C · host-services** | F4 / F7 / F8 / F9 + IPC（§5–§7） | `apps/desktop/src/main/control-plane.js`、`index.js`、`session.js`、`cdp-client.js`、`apps/desktop/src/preload/index.cjs`、`apps/desktop/src/shared/constants.js`（仅新增，不改已有导出）、新建 `apps/desktop/src/shared/prefs.js`、`plugin-host.js` 中 **仅** `#mainContext` 与 `getSessionsHook` 附近、新建 `test/host-services.mjs`、根 `package.json` 的 scripts | plugin-host.js 其余部分、payload.js、overlay、console、plugin-sdk、plugin-admin.mjs |

`packages/ui/**`、`docs/**` 由主代理维护。所有人对 `plugin-host.js` 只用 `edit` 做定点替换，**禁止整文件重写**。

## 1. `@cdp-enhancer/ui`（已就位，主代理维护）

- `@cdp-enhancer/ui`：`ICON_NAMES`、`iconSvg(name, { size, stroke, className })`、`resolveIcon(icon, opts)`、`isIconName(name)`
- `@cdp-enhancer/ui/vue`：`Icon` 组件（props: `name` `size` `stroke`）
- `@cdp-enhancer/ui/themes`：`THEME_MODES`、`ACCENTS`、`resolveTheme(mode, systemDark)`、`nextThemeMode(mode)`、`systemPrefersDark()`、`onSystemThemeChange(cb)`、`applyThemeAttrs(el, { mode, accent, systemDark })`、`normalizeThemeMode`、`normalizeAccent`
- `@cdp-enhancer/ui/tokens.css`：深浅令牌（控制台在 main.js 里 `import '@cdp-enhancer/ui/tokens.css'`）
- `@cdp-enhancer/ui/tokens`：`TOKENS_CSS` 字符串（浮层用，依赖 Vite `?inline`；**不要**从包根再导出）
- 令牌约定：根元素设 `data-cde-theme="dark|light"` 与 `data-cde-accent="<id>"`。可用令牌见 `tokens.css`：`--cde-bg / --cde-bg-2 / --cde-surface / --cde-surface-2 / --cde-surface-3 / --cde-border / --cde-border-2 / --cde-text / --cde-text-2 / --cde-text-3 / --cde-accent / --cde-accent-2 / --cde-accent-rgb / --cde-accent-text / --cde-accent-soft / --cde-accent-border / --cde-ok(-rgb) / --cde-warn(-rgb) / --cde-err(-rgb) / --cde-info(-rgb) / --cde-glass / --cde-glass-2 / --cde-shadow / --cde-shadow-sm / --cde-blur / --cde-radius(-2/-3) / --cde-font / --cde-mono / --cde-fs-xs/sm/(13)/md/lg / --cde-motion / --cde-ease`
- 图标名全集见 `packages/ui/src/icons.js`（常用：`home search layers activity network mouse-pointer settings puzzle bell zap terminal palette copy trash plus minus check refresh rotate-ccw x maximize minimize chevron-down/right/left external shield lock wifi wifi-off box alert info sun moon monitor layout app-window code eye play pause download upload file folder power list grid sliders keyboard git-branch scroll-text filter clock tag arrow-right inbox`）

## 2. 载荷序言注册表 `window.__CDE_UI__`（A 实现，B / 插件消费）

生命周期 = 本次注入（`nuke()` / `cleanupExpression()` 整体丢弃）。形状：

```js
window.__CDE_UI__ = {
  // —— 既有（保持不变）——
  features: FeatureRec[],                 // sorted
  register(spec): unregister,             // 功能页
  subscribe(cb): unsub,                   // = on('features', cb)（保留兼容）
  open(id): boolean,
  openHandler: null,

  // —— v4 新增 ——
  on(kind, cb): unsub,                    // kind ∈ 'features' | 'shortcuts' | 'quickActions' | 'theme'；订阅时立即回调一次快照
  emit(kind),
  shortcuts: ShortcutRec[],               // { combo, pluginId, pluginName, title, handler }
  registerShortcut(rec): unregister,      // rec = { combo, pluginId?, pluginName?, title?, handler(e) }
                                          // 组合键已占用 → throw Error('快捷键已占用: ' + combo)
  unregisterShortcut(combo): boolean,
  dispatchKey(e): boolean,                // 命中第一条匹配的记录：preventDefault + stopPropagation + handler(e)，返回 true
  normalizeCombo(str): string,            // 见 §3
  quickActions: QuickActionRec[],         // sorted（order, id）
  registerQuickAction(rec): unregister,   // rec = { id, pluginId, pluginName, title, icon, run, badge?, order? }；最终 id = pluginId + '.' + id，同 id 替换
  theme: { mode, resolved, accent },      // 只读视图；由浮层通过 setTheme 写入
  setTheme({ mode?, accent? }): void,     // 更新 theme 并 emit('theme')
}
```

`ShortcutRec.handler` 与 `QuickActionRec.run` 是函数，只能隔离世界内调用（宿主页面拿不到，`__CDE_UI__` 在隔离世界里）。

### 2.1 组合键规范化（§3）

- 输入容错：`Mod` / `CmdOrCtrl` / `Command` / `Cmd` / `⌘` → `Mod`；`Alt` / `Option` / `⌥` → `Alt`；`Shift` / `⇧` → `Shift`；`Ctrl` / `Control` / `⌃` → `Ctrl`；`Meta` → `Meta`。
- 规范顺序 `Mod, Ctrl, Alt, Shift`，再接键名：单字符大写（字母）；命名键 `Enter Escape Space Tab Backspace Delete Insert Home End PageUp PageDown ArrowUp ArrowDown ArrowLeft ArrowRight F1…F24`；标点按字面（`/ - = [ ] ; ' \ , . ~`）。例：`'⌘⇧E'` → `'Mod+Shift+E'`。
- 匹配 `matchCombo(combo, e, { isMac })`：所有声明的修饰键必须按下，**且**未声明的（`Mod/Ctrl/Alt/Shift/Meta` 中）必须未按下；`Mod` 在 mac 上 = `e.metaKey`，其他平台 = `e.ctrlKey`；键名匹配大小写不敏感，`Space` ↔ `e.key === ' '`，`Escape` ↔ `Escape|Esc`。
- 平台判定：`/mac/i.test(navigator.platform ?? navigator.userAgentData?.platform ?? '')`，每次 dispatch 时计算。

### 2.2 样式清理

`cleanupExpression()` 与 `buildPayload()` 里的 `nuke()` 都要追加：移除 `document.querySelectorAll('[data-cde-plugin-css]')` 的全部节点。

## 3. 页面侧能力 `api`（A 实现，`buildPageRuntime` 里的 `makeApi(p)`）

```ts
// 既有：api.id / api.caps / api.log(...) / api.onUnload(fn)
//       api.dom.{query,queryAll,create,style}        ← cap 'page.dom'
//       api.ui.feature(spec) / api.ui.open(id)        ← cap 'ui.menu'
//       api.ui.panel(opts) / api.ui.toast(msg, ms)    ← cap 'ui.panel'
//       api.storage.get(key) / set(key, value)        ← cap 'storage'
//       api.net.fetch(url, init)                      ← cap 'net'

// v4 新增
api.theme: { readonly mode: 'auto'|'dark'|'light'; readonly resolved: 'dark'|'light'; readonly accent: string; onChange(cb): () => void }
//                                                   ← 无需 capability，所有 page 插件可读
api.shortcut: {                                   // ← cap 'shortcut'
  register(combo, handler: (e: KeyboardEvent) => void): () => void;   // 冲突 throw
  unregister(combo): boolean;
  list(): Array<{ combo, pluginId, pluginName, title }>;
}
api.css: {                                        // ← cap 'page.css'
  inject(cssText: string, opts?: { id?: string }): { id: string; update(cssText): void; remove(): void };
  //  创建 <style data-cde-plugin-css="<pluginId>::<id>"> 挂到 document.head（为空则 documentElement）；
  //  默认 id 'main'；同 id 再 inject = 替换内容；remove 也通过 onUnload 自动登记
  list(): Array<{ id, pluginId }>;
}
api.ui.quickAction(spec: { id, title, icon?, run, badge?, order? }): () => void   // ← cap 'ui.menu'
```

- `makeApi` 的源码抽成可独立求值的形式（导出 `makeApiSource()` 返回字符串，`buildPageRuntime` 复用），供测试用 `new Function('window','document','UNLOAD', makeApiSource() + '; return makeApi;')` 实例化。
- manifest 的 `requires.capabilities` 新增合法值：`shortcut`、`page.css`、`cdp`（已在 `shared/constants.js` 的 `CAPABILITIES` 登记；`cdp` 只对 main 侧有意义，page 侧声明它不产生任何 api 字段）。

## 4. 浮层（B 实现）

### 4.1 结构
- Shadow DOM 内 `.root`（`main.js` 建树不变：host `.cde-root` + closed shadow + `<style>` + `.root`）。`.root` 上设 `data-cde-theme` / `data-cde-accent`。
- 面板：左侧 52px 导航轨（首页 / 各插件功能 / 底部：诊断、主题循环、关闭）+ 右侧内容。默认 420×600；右下角拖拽缩放（360–520 × 440–760）；头部 `⛶` 整屏模式保留。
- 徽标：右下角常驻 + 可拖 + `×` 隐藏 + `⌘⇧E` 呼回（保留现有交互与 `window.__CDE_WIDGET__` 的诊断接口：`version/destroy/shadow/receive/refresh/reinject/togglePanel/toggleCollapsed/features`）。
- 首页：① 宿主卡（`state.appId` 友好名、连接状态、注入版本）② 快捷操作网格（来自 `UI.on('quickActions')`，点击 `run()`）③ 已启用功能列表 + 开关（`GET /api/plugins` 取 `enabled`，开关 → `POST /api/plugins/setEnabled`）④ 无插件空态。
- 诊断：现有状态页内容原样搬入。
- 插件页：`definePage` 组件挂载逻辑不变（`paneEl` + `mount/unmount`）。

### 4.2 快捷键（F1）
- `main.js` 同步阶段（建树后、`createApp` 前）：若 `window.__CDE_UI__` 存在，`registerShortcut({ combo: <prefs.shortcuts.toggle 或 'Mod+Shift+E'>, pluginId: '__framework__', title: '开合面板', handler: toggleFromShortcut })`；并安装 `window.addEventListener('keydown', (e) => UI.dispatchKey(e), true)`。
- 若 `__CDE_UI__` 不存在（异常路径）→ 退回现有硬编码 `onKey` 行为，保证不退化。
- prefs 里 `shortcuts.toggle` 变化时：注销旧组合、注册新组合；新组合被占用 → `api` 层面会 throw → 捕获后 toast「快捷键 X 已被占用」并保留旧组合。
- `⌘⇧E` 行为不变：徽标隐藏时先恢复再开面板。

### 4.3 主题（D3）
- `bridge.js`：`state.prefs`（默认值见 §5）；`loadPrefs()` 拉一次；`savePrefs(patch)` 合并 + 300ms 防抖 `PUT /api/ui-prefs`。
- 解析：`applyThemeAttrs(rootEl, { mode: prefs.panel.themeMode, accent: prefs.panel.accent })`（v4.1 起面板主题在 `panel.*` 命名空间，与控制台独立）；`auto` 时订阅 `onSystemThemeChange` 重算；每次写入前先 `UI.setTheme({ mode, accent })` 让插件可读（`UI.theme.resolved` 跟随）。
- 主题循环按钮：`nextThemeMode`，立即生效并持久化。

### 4.4 持久化键（与 §5 一致）
徽标位置 / 隐藏态 / 面板尺寸 / 当前页 / 主题 / 快捷键。写入时机：拖拽结束、缩放结束、切页、开合、主题切换。

### 4.5 开发页与截图
- 新增 `packages/overlay/dev.html` + script `dev:page`（`vite --port 5184`，以 dev.html 为入口）：页面内先造 `window.__CDE_CONFIG__`（apiBase 指向不存在的端口即可，显示为未连接）和 `window.__CDE_UI__` 的假注册表（预置 2 个功能页 + 2 个快捷操作 + 1 条快捷键），再加载浮层 bundle，用于浏览器预览与截图。
- 交付时附：深 / 浅两张面板首页截图、一张插件页截图（路径写进汇报）。截图工具可用则用，不可用则如实说明。

## 5. 偏好（F4，C 实现）

文件：`appSupport/ui-prefs.json`（0600）。模块 `apps/desktop/src/shared/prefs.js`：

```js
export const PREFS_DEFAULTS = {
  // v4.1：主题与注入面板解耦——console.* / panel.* 各自持有 themeMode / accent / blur，
  // 互不读写（多写者同步的竞态见 DESIGN 附录 G.9，2026-12-25 用户裁决：不再联动）。
  console: {
    lastTab: 'home',
    themeMode: 'auto',        // 'auto' | 'dark' | 'light'
    accent: 'violet',
    blur: 18,                 // 0..30（控制台玻璃）
  },
  panel: {
    width: 420, height: 600, activeTab: null,
    themeMode: 'auto', accent: 'violet', blur: 18, collapsed: false,
  },
  badge: { pos: 'br', left: null, top: null, right: 16, bottom: 16, hidden: false },
  shortcuts: { toggle: 'Mod+Shift+E' },
  notifications: true,
  openAtLogin: false,
};
export function loadPrefs(): Prefs;             // 与默认值深合并；文件损坏回默认
export function savePrefs(patch): Prefs;        // 深合并（对象键合并、数组替换）→ 原子写 → 返回合并后完整值
export function watchPrefs(cb): () => void;     // 可选：供主进程在保存后同步 nativeTheme / 登录项
```

控制面路由（token 鉴权）：
- `GET  /api/ui-prefs` → `{ ok, prefs }`
- `PUT  /api/ui-prefs`，body `{ patch }` → `{ ok, prefs }`（PUT 与 PATCH 都接受）
- `GET  /api/plugins` → `{ ok, plugins: pluginHost.list() 去掉 dir 字段, errors }`
- `POST /api/plugins/setEnabled`，body `{ id, enabled }` → `{ ok, id, enabled, plugins }`（同上形状）

Electron 侧：`savePrefs` 后若 `console.themeMode` 变化 → `nativeTheme.themeSource = console.themeMode`（auto → 'system'，nativeTheme 只属控制台）；`openAtLogin` 变化 → `app.setLoginItemSettings({ openAtLogin })`。

## 6. IPC（preload `window.cde`，C 实现；console 消费）

```js
// 既有（不变）：status scan enhance restore reinject plugins pluginSetEnabled pluginRemove pluginGrant logs revealPlugin confirmDanger confirm
cde.prefsGet(): Promise<Prefs>
cde.prefsSet(patch): Promise<Prefs>
cde.setLoginItem(enabled): Promise<{ ok, enabled }>          // 读回 app.getLoginItemSettings().openAtLogin
cde.getLoginItem(): Promise<{ enabled }>
cde.appIcon(path): Promise<string | null>                     // app.getFileIcon → dataURL；按 path 缓存
cde.logsExport(text): Promise<{ ok, file } | { ok: false, canceled: true }>
cde.revealPath(kind: 'appSupport' | 'logs'): Promise<boolean> // 只允许这两个 kind
cde.openExternal(url): Promise<boolean>                       // 只放行 https: 与 http://127.0.0.1:* / http://localhost:*
cde.setTheme(mode): void                                      // nativeTheme.themeSource = 'system'|'dark'|'light'
cde.themeSource(): 'system' | 'dark' | 'light'
cde.notify(title, body): void                                 // new Notification；受 prefs.notifications 控制
```

## 7. 窗口（F8，C 实现）

`createWindow`：默认 1040×680，最小 860×560；macOS `vibrancy: 'under-window'`、`backgroundColor` 用带 alpha 的 `'#00000000'`（控制台 CSS 自己画半透明底）；`titleBarStyle: 'hiddenInset'` 不变；启动时按 prefs 设 `nativeTheme.themeSource` 与登录项；`CDE_SHOT` 截图逻辑保留。

## 8. main 侧 `ctx.cdp`（F9，C 实现）

manifest `requires.capabilities` 含 `cdp` 时，`#mainContext` 暴露 `ctx.cdp`；否则该字段不存在。

```js
ctx.cdp(appId): CdpAppHandle | null
CdpAppHandle = {
  appId, port,
  targets(): Array<{ id, url, title, type }>,         // session.targets 快照（type 'page'）
  attach(targetId): Promise<CdpTargetHandle>,          // target 在 session 里 → 复用其 rec.conn；否则按 /json/list 的 webSocketDebuggerUrl 新建连接
  onTargets(cb): () => void,                           // 可选：attach/detach 时回调新快照
}
CdpTargetHandle = {
  targetId,
  send(method, params?, timeoutMs?): Promise<result>,  // 走 CdpConnection.send（含 inactive 自动激活重试）
  on(method, cb): () => void,                          // cb(params)；特殊事件 '__closed__'
  close(): void,                                       // 自建连接 → 真关；复用连接 → 只退订本句柄的监听
}
```

实现落点：`SessionManager#getCdpHandle(appId)` 返回句柄；`pluginHost.getCdpHook = (appId) => sessions.getCdpHandle(appId)`；`ctx.cdp = (appId) => this.getCdpHook?.(appId) ?? null`。`index.js` 与 `cli.js` 启动处都要设置 `getCdpHook`（与 `getSessionsHook` 并排）。

## 9. 能力芯片文案（console 与文档共用）

| capability | 文案 | 风险 |
|---|---|---|
| `page.dom` | 读写页面 DOM | 中 |
| `page.main` | 主世界执行 | 高（需授权） |
| `page.css` | 注入页面样式 | 中 |
| `ui.panel` | 独立浮层 / 提示 | 低 |
| `ui.menu` | 功能面板页 / 快捷操作 | 低 |
| `shortcut` | 注册快捷键 | 低 |
| `storage` | 插件私有存储 | 低 |
| `net` | 网络请求 | 中 |
| `cdp` | 驱动宿主 CDP | 高 |
| `fs` | 访问文件系统 | 高 |

## 10. 测试与验证（各自负责）

- A：`test/plugin-admin.mjs` 追加 —— ① `shortcut` / `page.css` 声明与否决定 `api.shortcut` / `api.css` 是否存在 ② `normalizeCombo` 用例 ≥ 8（含 `⌘⇧E`、`ctrl+shift+p`、`Mod+K`）③ `registerShortcut` 冲突抛错、`dispatchKey` 命中 / 不命中 ④ `registerQuickAction` 同 id 替换与排序 ⑤ `api.css.inject/update/remove` 与 `[data-cde-plugin-css]` 清理表达式 ⑥ `api.theme` 对所有插件可读。跑：`node test/plugin-admin.mjs`（Node 24：`PATH=~/.config/nvm/versions/node/v24.18.0/bin:$PATH`）+ `pnpm --filter @cdp-enhancer/plugin-sdk typecheck`。
- B：`pnpm build:overlay` 通过；`dev:page` 起得来；截图。
- C：新建 `test/host-services.mjs`（临时目录，不起 Electron）—— ① `loadPrefs/savePrefs` 深合并与损坏回默认 ② 控制面 `GET/PUT /api/ui-prefs`、`POST /api/plugins/setEnabled`（token 鉴权、未带 token 401）③ `cdp` cap 有无决定 `ctx.cdp` 是否存在 ④ `getCdpHandle('不存在')` 返回 null。根 `package.json` 加 `"test:host": "node test/host-services.mjs"`、`"test:unit": "node test/plugin-admin.mjs && node test/host-services.mjs"`。

## 11. 变更记录

| 日期 | 内容 | 裁决 |
|---|---|---|
| 2026-12-15 | 初版冻结 | 主代理 |
| 2026-12-25 | **v4.1 schema：主题与面板解耦（用户裁决：不再联动）**：`themeMode / accent / blur` 从顶层共享键拆为 `console.{themeMode,accent,blur,lastTab}` 与 `panel.{...themeMode,accent,blur,collapsed}` 两套独立命名空间；旧文件由 `loadPrefs` 的 `migrateLegacy` 自动播种迁移（旧值同时播种到两侧后删除顶层键）。同时移除同步机制（`cde:prefsChanged` 推送、控制台 prefs 采纳轮询、`preload.onPrefsChanged`）——解耦后无跨界写入，竞态类问题（漂移/回滚/覆盖）整类消失。`badge` / `plugins` 状态仍为共享键（控制台设置页与面板首页是同一状态的合法远端视图）。主进程 `nativeTheme` 只跟随 `console.themeMode` | 主代理 |
| 2026-12-15 | **A · plugin-api 交付后的裁决**（已核查，81/81 + typecheck 通过）：① 契约 §2 自相矛盾处（`setTheme` 签名 vs 「resolved 由浮层写入」注释）以 **`setTheme({ mode?, accent?, resolved? })`** 为准：注册表不从 mode 推导 resolved，浮层算完后显式传入 ② `api.shortcut.list()` 为**全量**快照（剥 handler）；`api.css.list()` 仅本插件 ③ `normalizeCombo` 接受任意单字符键名（契约标点白名单的超集），非法输入（空 / 纯修饰键 / 双键名 / F25+ / 非字符串）抛 `无效的快捷键: <str>` ④ mac 上 Mod≡Meta、其他平台 Mod≡Ctrl，**声明面与未声明面一致放宽别名**（否则 mac 上 `Mod+E` 会被「未声明的 Meta 未按下」误杀） |
| 2026-12-15 | **B · overlay 交付后的裁决**（已核查，build 通过 + 截图目检通过）：① `prefs.blur` 由浮层跟随：blur ≠ 默认 18 时浮层在 `.dock` 上内联 `--cde-blur` 覆盖，控制台设置页滑杆即时反映到面板 —— 采纳 ② `registerShortcut` 的 toast 直接透传注册表 `e.message`（区分「已占用」与「无效组合」）—— 采纳 ③ 徽标角标只计功能页数（不含快捷操作数）—— 接受 ④ **e2e 已由主代理同步更新**：`.tab` 文本断言 → `.railbtn` title 断言，内置页「状态」→「首页 / 诊断」，新增 3 条 v4 断言（框架快捷键进注册表 / `data-cde-theme` 属性 / 首页快捷操作网格）；`?panel=open`、`?tab=`、`__CDE_PREFS_OVERRIDE__` 为 dev.html 截图辅助参数，不进契约 |
| 2026-12-15 | **Round 2 收口裁决**（E · element-picker / F · net-monitor 交付后）：① **toast 属 `ui.panel`**（既有实现，此次写明）：`api.ui.toast` 在 `ui.panel` 分支下授予；element-picker manifest 已补 `ui.panel` ② **`ctx.cdp` 语义写明（API 不改）**：`attach()` 对「不在会话且 /json/list 无此 id」的 target 抛 Error 属预期（插件按「下轮对账重试」处理）；`onTargets` 仅增减回调，SPA 改 url/title 需插件轮询 `targets()`；`close()` 语义按连接归属分流（自建真关 / 复用退订）；**禁止两个监听者在同一连接上重复应答同一 `Fetch.requestPaused`**（首个 `continueRequest` 后其余必失败）③ **plugin-toolkit dev CSS 键修正（主代理修）**：dev server 的注入函数共用 `'plugin'` 键导致多插件样式互覆，新增 `cdp-plugin-css-dev-key` transform（enforce post）按模块路径把键改写为插件 id，非插件路径（devtools 覆盖层）保持原键；已验证样式模块输出 `r.set("com.cdp-enhancer.element-picker"` ④ 测试封闭性：`CDE_DEV_ORIGIN` 环境变量（默认 5180）隔离本机 dev server 状态 ⑤ 文本选择器候选采用 Playwright `:text-is()` 语义（CSS 无法按文本查询），只作展示与「复制 JS」，不入覆盖存储 | 主代理 |① 控制面 CORS `Access-Control-Allow-Methods` 加 `PUT,PATCH`（原契约漏写，否则浮层 `PUT /api/ui-prefs` 预检必挂）② IPC 最终签名：`setTheme(mode)` 返回 `Promise<'system'\|'dark'\|'light'>` 并回写 `prefs.themeMode`（system→auto）；`notify(title, body)` 返回 `Promise<boolean>`（通知关闭时 false）；`logsExport` 多一种 `{ ok:false, error }` ③ `GET /api/plugins` 的 `errors` 由控制面自持（`control.pluginErrors`，初始 load 与 reload 时刷新）④ `POST /api/plugins/setEnabled` 校验 `enabled` 必须为布尔，否则 500 ⑤ `attach(targetId)` 对「不在会话且 /json/list 也无此 id」抛 Error ⑥ `onTargets` 仅在 target 增减时回调，元数据变化不触发 ⑦ `revealPath('logs')` 暂与 appSupport 同址（尚无文件日志） | 主代理 |
