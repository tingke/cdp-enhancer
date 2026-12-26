/**
 * 网络监听 v2 浏览器预览脚本（不依赖宿主与控制面）：
 *  1. 造 window.__CDE_CONFIG__（makeCall 读 apiBase/token）；
 *  2. 打补丁 window.fetch，拦截 /api/plugin/com.cdp-enhancer.net-monitor/* 返回内存假数据
 *     （预置 30 条覆盖各方法 / 状态 / 类型、一条阻断一条 Mock、统计 / 规则 / 正文 / HAR）；
 *  3. 造 fakeApi（ui.feature 即挂载进 #stage），mountPage(mod.default, fakeApi)。
 * URL 参数：?theme=dark|light（默认 dark）· ?tab=rules · ?detail=1（选中一条并开抽屉）· ?wide=1（1500×920 整屏）。
 *
 * CSS 走 ?inline 自注入：plugin-toolkit 的 dev server 把全部插件的 CSS 都登记进
 * window.__cdpCss 的同一个 'plugin' 键（vue-devtools 的覆盖层样式最后写入会把
 * App.vue / tokens 的样式覆盖掉），所以预览不能依赖 mountPage 的 adoptedStyleSheets。
 */
import tokensCss from '@cdp-enhancer/ui/tokens.css?inline';
import appCss from './src/App.vue?inline';

function injectCss(id, css) {
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('style');
    el.id = id;
    document.head.appendChild(el);
  }
  el.textContent = css;
}

const qs = new URLSearchParams(location.search);
const theme = qs.get('theme') === 'light' ? 'light' : 'dark';
const PLUGIN_ID = 'com.cdp-enhancer.net-monitor';

document.documentElement.dataset.cdeTheme = theme;
document.documentElement.dataset.cdeAccent = 'violet';

/* ------------------------------ 假数据 ------------------------------ */

const T0 = Date.now() - 60_000;

/** 造 30 条记录：各方法 / 状态 / 类型，id=7 阻断、id=12 Mock */
function makeRecords() {
  const defs = [
    ['GET', 200, 'XHR', 'https://api.example.com/v1/users?page=2', 'application/json'],
    ['POST', 201, 'Fetch', 'https://api.example.com/v1/orders', 'application/json'],
    ['GET', 200, 'Fetch', 'https://cdn.example.net/data/config.json', 'application/json'],
    ['GET', 200, 'doc', 'https://app.example.io/workspace/main', 'text/html'],
    ['GET', 200, 'js', 'https://app.example.io/assets/app.9f2c.js', 'text/javascript'],
    ['GET', 200, 'css', 'https://app.example.io/assets/app.51ad.css', 'text/css'],
    ['GET', 0, 'img', 'https://tracker.ads.example.com/pixel?id=88', 'image/gif'], // 阻断
    ['PUT', 204, 'Fetch', 'https://api.example.com/v1/users/42/prefs', 'application/json'],
    ['DELETE', 403, 'XHR', 'https://api.example.com/v1/sessions/77', 'application/json'],
    ['GET', 404, 'Fetch', 'https://api.example.com/v1/items/missing', 'application/json'],
    ['PATCH', 422, 'XHR', 'https://api.example.com/v1/users/42', 'application/json'],
    ['POST', 200, 'Fetch', 'https://api.example.com/v1/graphql', 'application/json'], // Mock
    ['GET', 200, 'xhr', 'https://api.example.com/v1/notifications?unread=1', 'application/json'],
    ['GET', 500, 'Fetch', 'https://flaky.example.org/v1/report', 'text/plain'],
    ['GET', 200, 'font', 'https://app.example.io/fonts/Inter.woff2', 'font/woff2'],
    ['GET', 200, 'img', 'https://cdn.example.net/img/avatar.png', 'image/png'],
    ['GET', 301, 'doc', 'https://example.io/old-link', 'text/html'],
    ['GET', 200, 'Fetch', 'https://api.example.com/v1/search?q=网络', 'application/json'],
    ['POST', 401, 'XHR', 'https://api.example.com/v1/token', 'application/json'],
    ['GET', 200, 'media', 'https://cdn.example.net/media/intro.mp4', 'video/mp4'],
    ['GET', 200, 'Fetch', 'https://api.example.com/v1/users/42', 'application/json'],
    ['GET', 200, 'other', 'https://app.example.io/manifest.webmanifest', 'application/manifest+json'],
    ['POST', 200, 'Fetch', 'https://api.example.com/v1/upload', 'application/json'],
    ['GET', 502, 'XHR', 'https://gateway.example.com/proxy/health', 'application/json'],
    ['GET', 200, 'js', 'https://cdn.example.net/lib/lodash.min.js', 'text/javascript'],
    ['GET', 200, 'Fetch', 'https://api.example.com/v1/stream/events', 'text/event-stream'],
    ['HEAD', 200, 'Fetch', 'https://cdn.example.net/data/big.bin', 'application/octet-stream'],
    ['GET', 200, 'xhr', 'https://api.example.com/v1/billing/invoices', 'application/json'],
    ['GET', 429, 'Fetch', 'https://api.example.com/v1/rate-limited', 'application/json'],
    ['GET', 200, 'img', 'https://app.example.io/img/logo.svg', 'image/svg+xml'],
  ];
  const methods405 = { POST: '{"name":"demo","items":[1,2,3]}', PUT: '{"prefs":{"dark":true}}', PATCH: '{"email":"demo-user"}' };
  return defs.map(([method, status, type, url, mime], i) => {
    const blocked = i === 6;
    const mocked = i === 11;
    const failed = status === 0 || status >= 500;
    const ok2 = status >= 200 && status < 300;
    return {
      id: i + 1,
      targetId: 'TGTMAIN',
      appId: 'demo.app',
      app: 'Example App',
      reqId: `req-${i + 1}`,
      url,
      method,
      status: status === 0 ? null : status,
      statusText: status === 0 ? '' : status === 200 ? 'OK' : '',
      mimeType: mime,
      type: type.toUpperCase() === 'XHR' ? 'XHR' : type.toUpperCase() === 'FETCH' ? 'Fetch' : type === 'doc' ? 'Document' : type === 'js' ? 'Script' : type === 'css' ? 'Stylesheet' : type === 'img' ? 'Image' : type === 'font' ? 'Font' : type === 'media' ? 'Media' : type === 'other' ? 'Other' : type,
      startedAt: new Date(T0 + i * 1900).toISOString(),
      ts: T0 + i * 1900,
      durationMs: failed ? null : 20 + ((i * 37) % 480),
      fromCache: i === 4,
      size: 400 + i * 977,
      encodedDataLength: 380 + i * 950,
      protocol: i % 3 ? 'h2' : 'http/1.1',
      remoteAddress: '203.0.113.7',
      errorText: blocked ? 'net::ERR_BLOCKED_BY_CLIENT' : status === 0 ? 'net::ERR_FAILED' : failed ? '加载失败' : null,
      blocked,
      mocked,
      redirect: status === 301,
      requestHeaders: {
        authorization: 'Bearer eyJhbGciOi.fake',
        cookie: 'sid=demo; theme=dark',
        accept: 'application/json',
        'content-type': method === 'POST' || method === 'PUT' || method === 'PATCH' ? 'application/json' : undefined,
        'user-agent': 'ExampleApp/1.0',
      },
      responseHeaders: {
        'content-type': mime,
        'set-cookie': i % 4 === 0 ? 'trace=demo; Path=/' : undefined,
        'x-request-id': `rid-${i + 1}`,
      },
      timings: { dns: -1, connect: -1, ssl: -1, send: 1, wait: failed ? null : 12 + ((i * 31) % 300), receive: failed ? null : 4 + (i % 9) },
      initiator: i % 5 === 0 ? [{ fn: 'fetchData', url: 'https://app.example.io/assets/app.9f2c.js', line: 128 }, { fn: 'loadUsers', url: 'https://app.example.io/assets/store.js', line: 42 }] : [],
      note: blocked ? '改包规则阻断' : mocked ? 'Mock 规则命中' : null,
      postData: methods405[method] ?? null,
    };
  });
}

const records = makeRecords();
const bodySample = {
  ok: true,
  data: {
    users: [
      { id: 1, name: 'Ada', admin: false },
      { id: 2, name: 'Linus', admin: true },
    ],
    total: 2,
    next: null,
  },
};

const fakeRules = {
  enabled: true,
  list: [
    { id: 'r1', enabled: true, type: 'block', urlPattern: '*tracker.ads.example.com/*', note: '拦截统计打点' },
    { id: 'r2', enabled: true, type: 'mock', urlPattern: '*/v1/graphql', responseStatus: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: '{"data":{"mocked":true}}', note: 'Mock GraphQL' },
    { id: 'r3', enabled: false, type: 'modify-headers', urlPattern: '*.example.com/api/*', headers: { 'x-debug': '1' }, note: '内联调试头（停用）' },
  ],
};

/** 路由假实现：与 main.js 路由返回形状一致（外层由 fetch 补丁包 ok:true） */
function route(method, path, url, body) {
  const q = url.searchParams;
  if (path === '/state') {
    const stats = { total: records.length, transferred: 0, byType: {} };
    for (const r of records) {
      stats.transferred += r.encodedDataLength ?? r.size ?? 0;
      const t = r.type === 'WebSocket' ? 'ws' : (r.type || 'other').toLowerCase();
      const key = t === 'xhr' ? 'xhr' : t === 'fetch' ? 'fetch' : t === 'websocket' ? 'ws' : t === 'document' ? 'doc' : t === 'script' ? 'js' : t === 'stylesheet' ? 'css' : t === 'image' ? 'img' : t;
      stats.byType[key] = (stats.byType[key] ?? 0) + 1;
    }
    return {
      settings: { paused: false, captureHeaders: true, maxRecords: 2000, scanIntervalMs: 5000 },
      requests: [...records].reverse(),
      connections: [
        { targetId: 'TGTMAIN', appId: 'demo.app', app: 'Example App', url: 'https://app.example.io/workspace/main', title: 'Workspace', attached: true, networkUnavailable: false, fetchOn: fakeRules.enabled, error: null, attachedAt: new Date().toISOString() },
      ],
      targets: [{ appId: 'demo.app', app: 'Example App', missing: false, count: 1 }],
      stats: { total: stats.total, transferred: stats.transferred, byType: stats.byType },
      rules: fakeRules,
      paused: false,
    };
  }
  if (path === '/body') {
    const id = Number(q.get('id'));
    const r = records.find((x) => x.id === id);
    if (!r || r.blocked) return { ok: false, error: '响应体已被浏览器回收（连接期间才保留，或该资源类型不缓存）' };
    return { ok: true, binary: false, mime: r.mimeType, size: 512, truncated: false, body: JSON.stringify(bodySample, null, 2) };
  }
  if (path === '/request-body') {
    const id = Number(q.get('id'));
    const r = records.find((x) => x.id === id);
    return r?.postData
      ? { ok: true, body: JSON.stringify(JSON.parse(r.postData), null, 2), truncated: false }
      : { ok: false, error: '该请求没有请求体' };
  }
  if (path === '/search') {
    const query = (q.get('q') ?? '').toLowerCase();
    return {
      query,
      results: records
        .filter((r) => r.url.toLowerCase().includes(query))
        .slice(0, 10)
        .map((r) => ({ id: r.id, url: r.url, method: r.method, status: r.status, type: r.type, where: ['URL'], snippet: r.url.slice(0, 120) })),
      truncated: false,
    };
  }
  if (path === '/har') {
    return {
      har: {
        log: { version: '1.2', creator: { name: 'cdp-enhancer net-monitor', version: '2.0.0' }, entries: records.map((r) => ({ startedDateTime: r.startedAt, time: r.durationMs ?? 0, request: { method: r.method, url: r.url }, response: { status: r.status ?? 0 }, cache: {}, timings: { send: 1, wait: 50, receive: 10, dns: -1, connect: -1, ssl: -1 } })) },
      },
      count: records.length,
      redact: q.get('redact') !== '0',
      withContent: q.get('withContent') === '1',
    };
  }
  if (path === '/rules') return { rules: JSON.parse(JSON.stringify(fakeRules)) };
  if (path === '/replay') return { ok: true, status: 200, statusText: 'OK', durationMs: 143, headers: { 'content-type': 'application/json' }, contentType: 'application/json', bodyText: '{"ok":true,"replayed":true}', truncated: false };
  if (path === '/clear') return { ok: true };
  if (path === '/rescan') return { ok: true, connections: 1 };
  if (path === '/settings') return { ok: true, settings: { ...records, ...(body?.settings ?? {}) } };
  return { ok: true };
}

/* ------------------------------ fetch 补丁 ------------------------------ */

const realFetch = window.fetch.bind(window);
window.__CDE_CONFIG__ = { apiBase: '', token: 'dev' };

window.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const marker = `/api/plugin/${PLUGIN_ID}/`;
  const idx = url.indexOf(marker);
  if (idx < 0) return realFetch(input, init);
  const path = url.slice(idx + marker.length).split('?')[0];
  const parsed = new URL(url, location.origin);
  let body = init.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      /* 忽略 */
    }
  }
  const data = route(init.method ?? 'GET', '/' + path, parsed, body);
  // 模拟 registerRoute 外壳：{ ok: true, ...result }；错误用 { ok:false, error } 透传
  return new Response(JSON.stringify({ ok: true, ...data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

/* ------------------------------ fakeApi + 挂载 ------------------------------ */

const store = {};
const fakeApi = {
  id: PLUGIN_ID,
  caps: ['page.dom', 'ui.menu', 'shortcut', 'storage', 'cdp'],
  log: (...a) => console.log('[net-monitor]', ...a),
  onUnload: () => {},
  theme: { mode: theme, resolved: theme, accent: 'violet', onChange: () => () => {} },
  ui: {
    feature: (spec) => {
      spec.mount(document.getElementById('stage'));
      return () => {};
    },
    open: () => true,
    quickAction: (spec) => {
      console.log('quickAction 注册:', spec.id, spec.title, spec.badge ?? '');
      return () => {};
    },
    toast: (msg) => {
      console.log('toast:', msg);
      return document.body;
    },
  },
  storage: {
    get: async (k) => store[k] ?? null,
    set: async (k, v) => {
      store[k] = v;
      return { ok: true };
    },
  },
  shortcut: {
    register: (combo) => {
      console.log('shortcut 注册:', combo);
      return () => {};
    },
    unregister: () => true,
    list: () => [],
  },
};

if (qs.get('wide') === '1') {
  const stage = document.getElementById('stage');
  stage.style.width = '1500px';
  stage.style.height = '920px';
}

const { mountPage } = await import('@cdp-enhancer/plugin-sdk');
const mod = await import('./src/page.ts');
injectCss('nm-preview-tokens', tokensCss);
injectCss('nm-preview-app', appCss);
await mountPage(mod.default, fakeApi);

// App.vue 的作用域样式：?inline 对 SFC 在 dev 下拿不到纯文本，改从 style 模块 URL 取 CSS 文本
// （dev server 会把所有 CSS 登记进 window.__cdpCss['plugin'] 且被 vue-devtools 的覆盖层样式覆盖，
// 所以这里显式注入一份，保证预览样式完整）。&direct 让 vite 返回原生 CSS 而不是 JS 模块包装。
fetch('/com.cdp-enhancer.net-monitor/src/App.vue?vue&type=style&index=0&lang.css&direct')
  .then((r) => r.text())
  .then((css) => {
    if (css.includes('.nm-root[data-v-')) injectCss('nm-preview-app', css);
  })
  .catch(() => {});

/* ------------------------------ 截图编排 ------------------------------ */

// ?tab=rules → 切到改包规则页；?detail=1 → 选中一条请求并打开详情（响应页签 + 已加载正文）
setTimeout(async () => {
  if (qs.get('tab') === 'rules') {
    const btn = [...document.querySelectorAll('.nm-subtab')].find((b) => b.textContent.includes('改包规则'));
    btn?.click();
  } else if (qs.get('detail') === '1') {
    const row = document.querySelectorAll('.nm-row')[1];
    row?.click();
    await new Promise((r) => setTimeout(r, 200));
    const tab = [...document.querySelectorAll('.nm-d-tab')].find((b) => b.textContent === '响应');
    tab?.click();
    await new Promise((r) => setTimeout(r, 400));
  }
}, 800);
