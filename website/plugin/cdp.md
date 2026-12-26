---
title: 网络与 CDP 类插件
---

# 网络与 CDP 类插件

main 侧插件声明 `cdp` capability 后，`activate(ctx)` 的 ctx 上会多出 `ctx.cdp(appId)` —— 框架的 **live CDP 句柄**（契约 `docs/archive/SPEC-v4-api.md` §8）。它复用注入器同一条连接与重试层，插件**不要**自建 WebSocket：自建连接会与注入器各开一条抢域，超时与断连语义也要自己兜。

本章是写网络类插件（抓包 / 改包 / HAR）的完整配方，全部取自内置插件[网络监听](/plugin/examples#网络监听-com-cdp-enhancer-net-monitor)的 `main.js`。

## 句柄形状

```js
// manifest.requires.capabilities 含 "cdp" 时 ctx 上才有 cdp 字段；未声明时该字段不存在
const handle = ctx.cdp(appId);          // 无此会话 → null
handle.appId; handle.port;
handle.targets();                       // [{ id, url, title, type }]，session.targets 快照
await handle.attach(targetId);          // → CdpTargetHandle
const off = handle.onTargets(cb);       // target 增减时回调；返回退订函数
```

`attach` 的语义（§11 已裁决，API 不改）：

| 情形 | 行为 |
|---|---|
| target 在会话里 | 复用注入器那条连接，`close()` 只退订本句柄的监听 |
| target 不在会话、`/json/list` 有 | 按其 `webSocketDebuggerUrl` 新建连接（owner 归会话记账），`close()` 真关 |
| 两边都没有 | `attach()` **抛 Error 属预期** —— 插件按「下轮对账重试」处理，别当成致命错误 |

`CdpTargetHandle`：

```js
th.send(method, params?, timeoutMs?)   // 走框架重试层：tab inactive 自动激活重试一次
th.on(method, cb)                      // cb(params)；特殊事件 '__closed__'（连接关闭）
th.close()                             // 语义按连接归属分流（见上表）
```

## 完整示例：开 Network / Fetch 域

来自 `apps/desktop/plugins/com.cdp-enhancer.net-monitor/main.js` 的 `attachTarget()`（节选）：

```js
// 文件：apps/desktop/plugins/com.cdp-enhancer.net-monitor/main.js（节选）
async function attachTarget(app, target) {
  const rec = app.targets.get(target.id);
  if (rec?.attached) return;

  let th;
  try {
    th = await app.handle.attach(target.id);
  } catch (e) {
    ctx.log(`attach 失败: ${e.message}`);   // 预期失败：下轮对账重试
    return;
  }

  rec.unsubs.push(th.on('__closed__', () => { rec.attached = false; }));

  // Network 域：收集请求事件
  rec.unsubs.push(
    th.on('Network.requestWillBeSent', onRequestWillBeSent),
    th.on('Network.responseReceived', onResponseReceived),
    th.on('Network.loadingFinished', onLoadingFinished),
    th.on('Network.loadingFailed', onLoadingFailed),
    th.on('Fetch.requestPaused', (p) => answerPaused(rec, p)),
  );

  // 8s 超时开域：隐藏辅助 view 会让域命令一直不返回，别用默认长超时卡住
  try {
    await th.send('Network.enable', { maxPostDataSize: 0 }, 8000);
  } catch (e) {
    markUnavailable(app, rec, e);           // 见下节「目标限制」
    return;
  }
  rec.attached = true;
  if (rulesActive()) await enableFetch(rec);   // Fetch.enable({ patterns: [{ urlPattern: '*' }] })，幂等
}
```

对账循环：`setInterval(syncAll, 5000)` + `handle.onTargets(() => scheduleSync())`。
`syncAll` 里对 `handle.targets()` 快照做差集：新 target `attachTarget`、消失的 `detachTarget`、
退避到期的失败 target 重试。**不要只靠 `onTargets`** —— 契约 §11 写明它只在 target 增减时回调，
SPA 改 url / title 不触发，元数据变化要靠轮询 `targets()`。

## 规则一：每个 requestPaused 必须应答

`Fetch.enable` 之后页面所有请求都会 `requestPaused` 挂起等指令。**任何分支漏应答，页面请求就永远挂着**。
net-monitor 的做法：正常路径应答 + `catch` 兜底 `continueRequest`：

```js
// 文件：apps/desktop/plugins/com.cdp-enhancer.net-monitor/main.js（节选）
async function answerPaused(rec, p) {
  const respond = async (method, params) => {
    try { await rec.th.send(method, params, 5000); return true; } catch { return false; }
  };
  const rule = matchRule(p.request?.url);
  try {
    if (rule?.type === 'block') {
      if (await respond('Fetch.failRequest', { requestId: p.requestId, errorText: 'BlockedByClient' })) return;
    } else if (rule?.type === 'modify-headers') {
      const headers = { ...p.request.headers, ...rule.headers };
      if (await respond('Fetch.continueRequest', { requestId: p.requestId, headers })) return;
    } else if (rule?.type === 'mock') {
      if (
        await respond('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: rule.responseStatus ?? 200,
          responseHeaders: Object.entries(rule.responseHeaders ?? {}).map(([name, value]) => ({ name, value: String(value) })),
          body: Buffer.from(rule.responseBody ?? '', 'utf8').toString('base64'),   // fulfill 的 body 是 base64
        })
      )
        return;
    } else {
      if (await respond('Fetch.continueRequest', { requestId: p.requestId })) return;
    }
  } catch { /* 落到兜底 */ }
  await rec.th.send('Fetch.continueRequest', { requestId: p.requestId }, 5000).catch(() => {});
}
```

::: warning 单监听者原则
同一连接上**禁止两个监听者应答同一个 `Fetch.requestPaused`** —— 首个 `continueRequest` 之后其余必失败。
你的插件与 net-monitor 同装时，这条是靠「每条连接只挂一个 requestPaused 处理器」保证的；框架句柄按 target
复用注入器连接，所以规则域的启用/禁用要成对（`Fetch.enable` / `Fetch.disable`），插件卸载时**必须**
`Fetch.disable`（不清掉会卡死页面，net-monitor 的 `onUnload` 里有这条注释）。
:::

规则总开关关闭即 `Fetch.disable`，无需刷新页面 —— 这也是把「改包」做成默认关、按应用分的理由（PLAN §10 风险表）。

## 规则二：目标限制要隔离，不要拖垮其他 target

实测 Trae 一类宿主会对第三方连接的 `Network.enable` **超时**（已知限制 ROADMAP R5.1）。
net-monitor 的处理：单 target 失败 → 标记 `networkUnavailable` → 该 target 从对账里摘出并 **60s 退避重试**，
其余 target 照常工作：

```js
// 文件：apps/desktop/plugins/com.cdp-enhancer.net-monitor/main.js（节选）
const REATTACH_BACKOFF_MS = 60_000;

// Network.enable catch 分支：
rec.networkUnavailable = true;
rec.error = e.message;
rec.retryAt = Date.now() + REATTACH_BACKOFF_MS;
for (const un of rec.unsubs) un();      // 先退订
rec.th?.close();
app.targets.delete(rec.targetId);
app.deadTargets.set(rec.targetId, rec); // 挪进「墓碑」表，UI 显示「目标限制」

// syncAll 里：退避到期 → 从墓碑表复活重试
for (const [tid, dead] of app.deadTargets ?? []) {
  if (Date.now() >= dead.retryAt) {
    app.deadTargets.delete(tid);
    attachTarget(app, { id: tid, url: dead.url, title: dead.title });
  }
}
```

反模式（不要做）：把超时当致命错误 → 停掉整个插件或让 syncAll 抛异常 —— 注入器与其他 target
的监控都会被你拖死。单 target 的问题永远只影响单 target。

## HAR 导出与脱敏

HAR 1.2 的字段构造在 `main.js` 纯函数区（`harEntry` / `buildHar`，可独立单测）。
重点是脱敏默认开 —— 与框架日志脱敏同源：

```js
// 文件：apps/desktop/plugins/com.cdp-enhancer.net-monitor/main.js（纯函数区）
export const REDACT_HEADERS = ['authorization', 'cookie', 'set-cookie', 'proxy-authorization', 'x-api-key'];

export function redactHeaderMap(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    out[k] = REDACT_HEADERS.includes(String(k).toLowerCase()) ? '<redacted>' : v;
  }
  return out;
}

export function buildHar(records, { withContent = false, redact = true } = {}) {
  return {
    log: {
      version: '1.2',
      creator: { name: 'cdp-enhancer net-monitor', version: '2.0.0' },
      entries: (records ?? []).map((r) => harEntry(r, { withContent, redact })),
    },
  };
}
```

控制面路由 `GET /har` 里 `redact` 默认开（`url.searchParams.get('redact') !== '0'` 才关），
验收标准是「脱敏开关开时导出文件里无 Authorization 字段值」（PLAN §6.2）。

## 其他硬规则（net-monitor 实测沉淀）

- **环形缓冲**：记录用数组当队列，`lruTrim(list, max)` 超限从头裁剪（默认 2000 条）；裁掉时要连带清 pending 索引与响应体缓存，否则内存缓慢泄漏。
- **控制面自流量过滤**：面板对控制面的轮询会被 Network 域抓到，按 `ctx.controlPlane?.port` 识别 `127.0.0.1:<port>` 并丢弃。
- **`Number(null) === 0`**：status / size 这类可空数值，判空必须在 `Number()` 之前 —— 否则「进行中」的请求会排到最前（`sortRecords` 的注释原文）。
- **重定向**：`requestWillBeSent` 带 `redirectResponse` 时同一 `requestId` 复用，前一段落表、新段继续。
- **pending 泄漏兜底**：pending map 超 2000 条时清理 5 分钟前的旧项（有些请求永远等不到 finish）。

## 页面侧怎么拿数据

main 侧 `registerRoute` 暴露数据，页面侧 `useCall()` 调用（自动带 token 与插件前缀）：

```ts
// 文件：apps/desktop/plugins/com.cdp-enhancer.net-monitor/src/App.vue（节选）
const call = useCall();
const state = ref(null);
const pull = async () => (state.value = await call('/state'));  // GET /api/plugin/<id>/state
useInterval(pull, 1000);
```

分工原则见[开发指南](/plugin/develop#page-与-main-怎么分工)：收集逻辑全在 main（Node 进程，页面切走不影响），
功能页只渲染与轮询。
