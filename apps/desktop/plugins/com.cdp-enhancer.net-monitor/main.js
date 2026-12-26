/**
 * 网络监听 v2 —— Node 主进程侧。
 *
 * 职责：
 *  - 通过框架 CDP 句柄 `ctx.cdp(appId)`（SPEC-v4-api §8 / PLAN F9）附着到每个
 *    page target，开 `Network.enable` 收集请求事件；`Fetch.enable` 实现改包规则。
 *    与注入器共用同一条 CdpConnection（复用连接 close 只退订），不再自建 WebSocket。
 *  - 事件流：requestWillBeSent → responseReceived → dataReceived →
 *    loadingFinished / loadingFailed；重定向用 redirectResponse 把前一段落表。
 *  - 改包规则：Fetch.requestPaused 按规则阻断 / 改请求头 / Mock 响应；
 *    每个 requestPaused 必须应答（兜底 continueRequest），否则页面会卡死。
 *  - 环形缓冲（默认 2000 条，LRU 淘汰）+ 控制面路由（列表 / 详情 / 搜索 / HAR / 重放 / 规则）。
 *
 * 已知目标限制（ROADMAP R5.1）：Trae 一类宿主会对第三方开 Network 域超时 ——
 * 单个 target 失败标记 networkUnavailable（60s 退避重试），绝不拖垮其他 target。
 */

const PLUGIN_ID = 'com.cdp-enhancer.net-monitor';

const DEFAULT_SETTINGS = {
  paused: false, // 暂停后不再记录新请求（连接保持，恢复即继续）
  captureHeaders: true, // 记录请求/响应头
  maxRecords: 2000, // 环形缓冲上限（LRU 淘汰）
  scanIntervalMs: 5000, // 会话 / target 对账周期
};

const RULE_TYPES = ['block', 'modify-headers', 'mock'];

/* ============================ 纯函数区（可独立测试） ============================ */
/* activate(ctx) 之外只放纯函数：import 本模块绝不触碰 ctx / WebSocket / 定时器。 */

const MAX_URL_LEN = 600;
const MAX_HEADER_COUNT = 40;
const MAX_HEADER_VALUE = 400;

/** 长文本截断（超长 URL 加省略号） */
export function clipUrl(u, max = MAX_URL_LEN) {
  const s = String(u ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 头对象截断：超过 40 个头记 `__truncated__`，单个值超 400 字符截断 */
export function clipHeaders(h) {
  if (!h || typeof h !== 'object') return {};
  const out = {};
  let i = 0;
  for (const [k, v] of Object.entries(h)) {
    if (i++ >= MAX_HEADER_COUNT) {
      out.__truncated__ = true;
      break;
    }
    const val = String(v ?? '');
    out[k] = val.length > MAX_HEADER_VALUE ? `${val.slice(0, MAX_HEADER_VALUE)}…` : val;
  }
  return out;
}

/** URL 取域名（解析失败返回空串） */
export function domainOf(url) {
  try {
    return new URL(String(url ?? '')).hostname || '';
  } catch {
    return '';
  }
}

const TYPE_ALIASES = {
  document: 'doc',
  stylesheet: 'css',
  image: 'img',
  websocket: 'ws',
  xhr: 'xhr',
  fetch: 'fetch',
  script: 'js',
  font: 'font',
  media: 'media',
  eventsource: 'other',
  manifest: 'other',
  other: 'other',
};

/** 资源类型归一：CDP type 优先，缺失时按 MIME 推断（xhr/fetch/ws/doc/css/js/img/font/media/other） */
export function typeOf(r) {
  const raw = String(r?.type ?? '').toLowerCase().trim();
  if (raw && TYPE_ALIASES[raw]) return TYPE_ALIASES[raw];
  if (raw === 'img') return 'img';
  const mime = String(r?.mimeType ?? '').toLowerCase().split(';')[0];
  if (mime.includes('event-stream')) return 'other';
  if (mime.includes('json')) return 'fetch';
  if (mime.includes('html')) return 'doc';
  if (mime.includes('css')) return 'css';
  if (mime.includes('javascript') || mime.includes('ecmascript')) return 'js';
  if (mime.startsWith('image/')) return 'img';
  if (mime.includes('font')) return 'font';
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'media';
  if (mime.includes('x-www-form-urlencoded')) return 'xhr';
  if (raw) return TYPE_ALIASES[raw] ?? 'other';
  return 'other';
}

/** 字节数人性化：B / KB / MB / GB；空值给 '—'（注意 Number(null)===0，需先判空） */
export function formatSize(n) {
  if (n == null || n === '') return '—';
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/**
 * URL 通配匹配：`*` 匹配任意字符（含 `/`），大小写不敏感。
 * 带 scheme 的 pattern（如 `*.example.com/*`）按 scheme/host/path 分段锚定匹配，
 * 避免把 `evil.com/.example.com/x` 这类「路径里恰好含域名」的 URL 误判成命中；
 * 不带 scheme 的 pattern 对整个 URL 做子串通配。`*` 与 `<all_urls>` 匹配一切。
 */
export function matchUrlPattern(pattern, url) {
  const p = String(pattern ?? '').trim();
  const u = String(url ?? '');
  if (!p) return false;
  if (p === '*' || p === '<all_urls>') return true;
  const wc = (seg, s) => {
    try {
      return new RegExp(`^${seg.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(s);
    } catch {
      return false;
    }
  };
  const pi = p.indexOf('://');
  if (pi < 0) {
    // 无 scheme：含 `/` 时按 host / path 分段（host 仍锚定，防路径误命中）；否则整体子串通配
    const slash = p.indexOf('/');
    if (slash < 0) return wc(p, u);
    const pHost = p.slice(0, slash);
    const pPath = p.slice(slash);
    const ui = u.indexOf('://');
    const uRest = ui < 0 ? u : u.slice(ui + 3);
    const uSlash = uRest.indexOf('/');
    const uHost = uSlash < 0 ? uRest : uRest.slice(0, uSlash);
    const uPath = uSlash < 0 ? '/' : uRest.slice(uSlash);
    return wc(pHost, uHost) && wc(pPath, uPath);
  }
  const scheme = p.slice(0, pi);
  const rest = p.slice(pi + 3);
  const slash = rest.indexOf('/');
  const pHost = slash < 0 ? rest : rest.slice(0, slash);
  const pPath = slash < 0 ? '/*' : rest.slice(slash);
  const ui = u.indexOf('://');
  if (ui < 0) return false;
  const uScheme = u.slice(0, ui);
  const uRest = u.slice(ui + 3);
  const uSlash = uRest.indexOf('/');
  const uHost = uSlash < 0 ? uRest : uRest.slice(0, uSlash);
  const uPath = uSlash < 0 ? '/' : uRest.slice(uSlash);
  if (scheme !== '*' && scheme.toLowerCase() !== uScheme.toLowerCase()) return false;
  return wc(pHost, uHost) && wc(pPath, uPath);
}

/** 需要脱敏的敏感头（保留键名，值替换为 <redacted>；与框架日志脱敏同源） */
export const REDACT_HEADERS = ['authorization', 'cookie', 'set-cookie', 'proxy-authorization', 'x-api-key'];

export function redactHeaderMap(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    out[k] = REDACT_HEADERS.includes(String(k).toLowerCase()) ? '<redacted>' : v;
  }
  return out;
}

/** 逐跳头：宿主重放时不应转发（host / content-length 由 fetch 自行生成） */
export const HOP_BY_HOP = [
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
];

/** 重放头归一：数组 {name,value} / 对象 / null → 普通对象（剥离逐跳头） */
export function normalizeReplayHeaders(h) {
  const out = {};
  const entries = Array.isArray(h)
    ? h.map((x) => [x?.name ?? x?.key ?? '', x?.value ?? ''])
    : Object.entries(h ?? {});
  for (const [k, v] of entries) {
    const key = String(k).trim();
    if (!key) continue;
    if (HOP_BY_HOP.includes(key.toLowerCase())) continue;
    out[key] = String(v ?? '');
  }
  return out;
}

/** initiator 摘要：最多 5 帧调用栈（函数名 + URL:行） */
export function summarizeInitiator(initiator, frames = 5) {
  const stack = initiator?.stack?.callFrames;
  if (!Array.isArray(stack) || !stack.length) {
    if (initiator?.url) return [{ fn: initiator.type || 'parser', url: initiator.url, line: initiator.lineNumber ?? null }];
    return [];
  }
  return stack.slice(0, frames).map((f) => ({
    fn: f.functionName || '(anonymous)',
    url: f.url || '',
    line: Number.isFinite(f.lineNumber) ? f.lineNumber + 1 : null,
  }));
}

/**
 * LRU 淘汰：数组当队列用（push 新、shift 旧），超上限从头裁剪。
 * 返回被淘汰的记录（调用方可顺带清理 pending 索引）。
 */
export function lruTrim(list, max) {
  const cap = Math.max(1, Number(max) || 2000);
  const evicted = [];
  while (list.length > cap) evicted.push(list.shift());
  return evicted;
}

/**
 * 结构化筛选：{ kw, method, statusClass, type, domain }。
 * kw 支持 method:/status: 前缀（与 v1 兼容），否则按 URL 子串（大小写不敏感）。
 */
export function filterRecords(records, f = {}) {
  const kw = String(f.kw ?? '').trim();
  const method = String(f.method ?? '').trim().toUpperCase();
  const statusClass = String(f.statusClass ?? '').trim();
  const type = String(f.type ?? '').trim();
  const domain = String(f.domain ?? '').trim();
  return records.filter((r) => {
    if (method && (r.method || 'GET').toUpperCase() !== method) return false;
    if (type && typeOf(r) !== type) return false;
    if (domain && domainOf(r.url) !== domain) return false;
    if (statusClass) {
      const c = Number(statusClass);
      if (!Number.isFinite(c) || c < 2 || c > 5) return true;
      const s = Number(r.status);
      if (!Number.isFinite(s) || Math.floor(s / 100) !== c) return false;
    }
    if (kw) {
      const m = kw.match(/^(method|status):(\S*)$/i);
      if (m) {
        const v = m[2].toLowerCase();
        if (m[1].toLowerCase() === 'method') return (r.method || '').toLowerCase().includes(v);
        return String(r.status ?? '').includes(v);
      }
      if (!String(r.url ?? '').toLowerCase().includes(kw.toLowerCase())) return false;
    }
    return true;
  });
}

const SORT_KEYS = ['startedAt', 'method', 'status', 'type', 'domain', 'size', 'durationMs'];

/** 列排序：返回新数组；空值（进行中 / 未完成）排到末尾 */
export function sortRecords(records, key = 'startedAt', dir = 'desc') {
  const k = SORT_KEYS.includes(key) ? key : 'startedAt';
  const mul = dir === 'asc' ? 1 : -1;
  const val = (r) => {
    switch (k) {
      case 'startedAt':
        return Number(r.ts ?? 0);
      case 'status':
        // 注意 Number(null)===0：null/'' 必须显式判空，否则「进行中」会排到最前
        return r.status == null || r.status === '' ? null : Number.isFinite(Number(r.status)) ? Number(r.status) : null;
      case 'domain':
        return domainOf(r.url) || '';
      case 'size':
        return Number.isFinite(Number(r.encodedDataLength)) ? Number(r.encodedDataLength) : Number(r.size ?? 0);
      case 'durationMs':
        return Number.isFinite(Number(r.durationMs)) ? Number(r.durationMs) : null;
      case 'type':
        return typeOf(r);
      case 'method':
        return String(r.method ?? '');
      default:
        return '';
    }
  };
  return [...records].sort((a, b) => {
    const va = val(a);
    const vb = val(b);
    const aNull = va === null || va === undefined || va === '';
    const bNull = vb === null || vb === undefined || vb === '';
    if (aNull && bNull) return 0;
    if (aNull) return 1; // 空值恒排末尾，与方向无关
    if (bNull) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * mul;
    return String(va).localeCompare(String(vb)) * mul;
  });
}

/** /state 精简字段（头保留——详情直接用； postData / initiator 不下发行） */
export function trimRecord(r) {
  return {
    id: r.id,
    targetId: r.targetId,
    appId: r.appId,
    app: r.app,
    reqId: r.reqId,
    url: r.url,
    method: r.method,
    status: r.status,
    statusText: r.statusText,
    mimeType: r.mimeType,
    type: r.type,
    startedAt: r.startedAt,
    ts: r.ts,
    durationMs: r.durationMs,
    fromCache: r.fromCache,
    size: r.size,
    encodedDataLength: r.encodedDataLength,
    protocol: r.protocol,
    remoteAddress: r.remoteAddress,
    errorText: r.errorText,
    blocked: r.blocked,
    mocked: r.mocked,
    redirect: r.redirect || null,
    requestHeaders: r.requestHeaders ?? {},
    responseHeaders: r.responseHeaders ?? {},
    timings: r.timings ?? null,
    initiator: r.initiator ?? [],
    wsFrames: r.wsFrames,
    note: r.note ?? null,
  };
}

/* --------------------------------- HAR 1.2 --------------------------------- */

function harHeaders(headers, redact) {
  const src = redact ? redactHeaderMap(headers) : headers ?? {};
  return Object.entries(src)
    .filter(([k]) => k !== '__truncated__')
    .map(([name, value]) => ({ name, value: String(value ?? '') }));
}

function harQueryString(url) {
  try {
    return [...new URL(String(url ?? '')).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function harCookies(headerValue) {
  const raw = String(headerValue ?? '').trim();
  if (!raw) return [];
  return raw
    .split(';')
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const i = c.indexOf('=');
      return i < 0 ? { name: c, value: '' } : { name: c.slice(0, i), value: c.slice(i + 1) };
    });
}

function harContent(r, withContent) {
  if (!withContent || !r.content) {
    return { size: Number(r.encodedDataLength ?? r.size ?? 0), mimeType: r.mimeType || '' };
  }
  if (r.content.failed) return { size: -1, mimeType: r.mimeType || '' };
  return { size: r.content.size, mimeType: r.content.mime || r.mimeType || '', text: r.content.text };
}

/** 单条记录 → HAR entry（字段齐全：startedDateTime/time/request/response/cache/timings） */
export function harEntry(r, { withContent = false, redact = true } = {}) {
  const reqHeaders = harHeaders(r.requestHeaders, redact);
  const resHeaders = harHeaders(r.responseHeaders, redact);
  const t = r.timings ?? {};
  const num = (x) => (Number.isFinite(Number(x)) ? Math.max(0, Number(x)) : 0);
  const entry = {
    startedDateTime: r.startedAt ?? new Date(0).toISOString(),
    time: num(r.durationMs),
    request: {
      method: r.method || 'GET',
      url: r.url ?? '',
      httpVersion: r.protocol ? `HTTP/${String(r.protocol).replace(/^http\//i, '')}` : 'unknown',
      headers: reqHeaders,
      queryString: harQueryString(r.url),
      cookies: harCookies((r.requestHeaders ?? {}).cookie),
      headersSize: reqHeaders.length ? -1 : 0,
      bodySize: r.postData ? Buffer.byteLength(String(r.postData)) : 0,
    },
    response: {
      status: Number.isFinite(Number(r.status)) ? Number(r.status) : 0,
      statusText: r.statusText || '',
      httpVersion: r.protocol ? `HTTP/${String(r.protocol).replace(/^http\//i, '')}` : 'unknown',
      headers: resHeaders,
      cookies: harCookies((r.responseHeaders ?? {})['set-cookie']),
      content: harContent(r, withContent),
      redirectURL: '',
      headersSize: resHeaders.length ? -1 : 0,
      bodySize: Number(r.encodedDataLength ?? r.size ?? -1),
    },
    cache: {},
    timings: {
      send: num(t.send),
      wait: num(t.wait),
      receive: num(t.receive),
      dns: -1,
      connect: -1,
      ssl: -1,
    },
    _resourceType: typeOf(r),
  };
  if (r.postData) {
    entry.request.postData = {
      mimeType: (r.requestHeaders ?? {})['content-type'] || 'text/plain',
      text: String(r.postData),
    };
  }
  return entry;
}

/**
 * 构造 HAR 1.2 文档。
 * withContent=true 时使用记录上预取的 r.content（由路由层负责拉取）；
 * redact=true 时对请求 / 响应头做脱敏（默认开）。
 */
export function buildHar(records, { withContent = false, redact = true } = {}) {
  return {
    log: {
      version: '1.2',
      creator: { name: 'cdp-enhancer net-monitor', version: '2.0.0' },
      entries: (records ?? []).map((r) => harEntry(r, { withContent, redact })),
    },
  };
}

/* --------------------------------- 激活 --------------------------------- */

const TEXTUAL_RE = /(text\/|json|xml|javascript|ecmascript|svg|x-www-form-urlencoded|graphql|event-stream)/i;
const MAX_BODY_CHARS = 100_000; // 展示上限（字符），超过截断
const HAR_BODY_LIMIT = 1024 * 1024; // HAR 单条正文上限（字节）
const HAR_CONTENT_MAX_ENTRIES = 200; // HAR 拉正文的条数上限（新 → 旧）
const NETWORK_ENABLE_TIMEOUT = 8000;
const REATTACH_BACKOFF_MS = 60_000; // networkUnavailable 后的退避重试间隔
const REPLAY_BODY_CHARS = 20_000; // 宿主重放返回体的展示上限
const MAX_POSTDATA_CHARS = 100_000;

export function activate(ctx) {
  ctx.log('网络监听 v2 已启动（框架 CDP 句柄）');
  const PREFIX = `/api/plugin/${PLUGIN_ID}`;

  const loadSettings = () => {
    const s = ctx.storage.get('settings') ?? {};
    return { ...DEFAULT_SETTINGS, ...s };
  };

  const loadRules = () => {
    const r = ctx.storage.get('rules') ?? {};
    return {
      enabled: r.enabled === true,
      list: Array.isArray(r.list)
        ? r.list
            .filter((x) => x && RULE_TYPES.includes(x.type) && typeof x.urlPattern === 'string')
            .map((x, i) => ({
              id: String(x.id ?? `r${i}`),
              enabled: x.enabled !== false,
              type: x.type,
              urlPattern: String(x.urlPattern),
              headers: x.headers && typeof x.headers === 'object' ? x.headers : undefined,
              responseStatus: Number.isFinite(Number(x.responseStatus)) ? Number(x.responseStatus) : undefined,
              responseHeaders:
                x.responseHeaders && typeof x.responseHeaders === 'object' ? x.responseHeaders : undefined,
              responseBody: typeof x.responseBody === 'string' ? x.responseBody : undefined,
              note: typeof x.note === 'string' ? x.note : undefined,
            }))
        : [],
    };
  };

  /* ------------------------------ 运行时状态 ------------------------------ */

  /** appId → { appId, name, port, handle, unsubTargets, targets: Map<targetId, rec>, missing } */
  const apps = new Map();
  /** 记录缓冲（新在后，LRU 从头淘汰） */
  const records = [];
  /** `${targetId}:${requestId}` → record */
  const pendingByReq = new Map();
  /** requestPaused 先于 requestWillBeSent 到达时暂存的规则动作 */
  const pendingRules = new Map();
  /** 记录 id → { text, mime, size, failed }（/body、/har、/search 共用） */
  const bodyCache = new Map();
  let seq = 0;
  let syncTimer = null;
  let syncQueued = false;

  const settings = loadSettings();

  /**
   * 控制面自流量识别：面板对控制面的轮询会被 Network 域抓到 —— 纯噪音，不记录。
   */
  const SELF_PORT = ctx.controlPlane?.port ?? null;
  const isSelfTraffic = (url) => {
    if (!SELF_PORT) return false;
    try {
      const u = new URL(String(url ?? ''));
      return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port === String(SELF_PORT);
    } catch {
      return false;
    }
  };

  const pushRecord = (r) => {
    records.push(r);
    for (const evicted of lruTrim(records, loadSettings().maxRecords)) {
      pendingByReq.delete(`${evicted.targetId}:${evicted.reqId}`);
      bodyCache.delete(evicted.id);
    }
  };

  /* --------------------------- 事件处理（单 target） --------------------------- */

  function makeHandlers(targetId, appId, appName) {
    const mapKey = (requestId) => `${targetId}:${requestId}`;

    const onRequestWillBeSent = (p) => {
      try {
        const s = loadSettings();
        if (s.paused) return;
        if (isSelfTraffic(p.request?.url)) return;
        // 重定向：同一 requestId 复用 —— 前一段落表（快照），新段继续用该 pending
        const prev = pendingByReq.get(mapKey(p.requestId));
        if (prev && p.redirectResponse) {
          prev.status = p.redirectResponse.status ?? prev.status;
          prev.statusText = p.redirectResponse.statusText || prev.statusText;
          prev.mimeType = p.redirectResponse.mimeType || prev.mimeType;
          if (s.captureHeaders && p.redirectResponse.headers) {
            prev.responseHeaders = clipHeaders(p.redirectResponse.headers);
          }
          prev.done = true;
          prev.durationMs = Math.max(0, Date.now() - prev.ts);
          prev.redirect = true;
          pendingByReq.delete(mapKey(p.requestId));
        }
        const initiator = summarizeInitiator(p.initiator);
        const r = {
          id: ++seq,
          reqId: p.requestId,
          targetId,
          appId,
          app: appName,
          ts: Date.now(),
          startedAt: p.wallTime ? new Date(p.wallTime * 1000).toISOString() : new Date().toISOString(),
          url: clipUrl(p.request?.url),
          method: p.request?.method || 'GET',
          status: null,
          statusText: '',
          mimeType: '',
          type: p.type || '',
          durationMs: null,
          requestHeaders: s.captureHeaders ? clipHeaders(p.request?.headers) : {},
          responseHeaders: {},
          requestHeadersText: null,
          responseHeadersText: null,
          postData: typeof p.request?.postData === 'string' ? p.request.postData.slice(0, MAX_POSTDATA_CHARS) : null,
          remoteAddress: '',
          protocol: '',
          fromCache: false,
          size: 0,
          encodedDataLength: null,
          initiator,
          timings: { dns: -1, connect: -1, ssl: -1, send: 0, wait: null, receive: null },
          tsStart: p.timestamp ?? null,
          tsResponse: null,
          tsFinish: null,
          errorText: null,
          blocked: false,
          mocked: false,
          done: false,
          redirect: false,
          note: null,
          content: null,
        };
        pushRecord(r);
        pendingByReq.set(mapKey(p.requestId), r);
        // pending 泄漏兜底：pending 过多时清理 5 分钟前的旧项
        if (pendingByReq.size > 2000) {
          const cutoff = Date.now() - 5 * 60 * 1000;
          for (const [k, v] of pendingByReq) if (v.ts < cutoff) pendingByReq.delete(k);
        }
        // requestPaused 抢先到达时暂存的动作补登记
        const buffered = pendingRules.get(mapKey(p.requestId));
        if (buffered) {
          pendingRules.delete(mapKey(p.requestId));
          if (buffered === 'block') r.blocked = true;
          if (buffered === 'mock') r.mocked = true;
        }
      } catch {
        /* 单事件异常不影响整体 */
      }
    };

    const onResponseReceived = (p) => {
      try {
        const r = pendingByReq.get(mapKey(p.requestId));
        if (!r) return;
        r.status = p.response?.status ?? r.status;
        r.statusText = p.response?.statusText || '';
        r.mimeType = p.response?.mimeType || '';
        r.protocol = p.response?.protocol || r.protocol;
        r.remoteAddress = p.response?.remoteIPAddress || r.remoteAddress;
        if (loadSettings().captureHeaders && p.response?.headers) {
          r.responseHeaders = clipHeaders(p.response.headers);
        }
        r.tsResponse = p.timestamp ?? r.tsResponse;
        if (Number.isFinite(r.tsStart) && Number.isFinite(r.tsResponse)) {
          r.timings.wait = Math.max(0, (r.tsResponse - r.tsStart) * 1000);
        }
      } catch {
        /* 忽略 */
      }
    };

    const onDataReceived = (p) => {
      try {
        const r = pendingByReq.get(mapKey(p.requestId));
        if (!r) return;
        r.size += Number(p.dataLength ?? 0);
        if (Number.isFinite(Number(p.encodedDataLength))) r.encodedDataLength = Number(p.encodedDataLength);
      } catch {
        /* 忽略 */
      }
    };

    const finish = (r) => {
      r.done = true;
      if (Number.isFinite(r.tsStart) && Number.isFinite(r.tsFinish)) {
        r.durationMs = Math.max(0, (r.tsFinish - r.tsStart) * 1000);
        if (Number.isFinite(r.tsResponse)) {
          r.timings.receive = Math.max(0, (r.tsFinish - r.tsResponse) * 1000);
        }
      } else {
        r.durationMs = Math.max(0, Date.now() - r.ts);
      }
      pendingByReq.delete(mapKey(r.reqId));
    };

    const onLoadingFinished = (p) => {
      try {
        const r = pendingByReq.get(mapKey(p.requestId));
        if (!r) return;
        if (Number.isFinite(Number(p.encodedDataLength))) r.encodedDataLength = Number(p.encodedDataLength);
        r.tsFinish = p.timestamp ?? r.tsFinish;
        finish(r);
      } catch {
        /* 忽略 */
      }
    };

    const onLoadingFailed = (p) => {
      try {
        const r = pendingByReq.get(mapKey(p.requestId));
        if (!r) return;
        r.errorText = p.errorText || 'failed';
        if (p.canceled) r.errorText = 'canceled';
        if (/BLOCKED_BY_CLIENT/i.test(r.errorText)) r.blocked = true;
        r.tsFinish = p.timestamp ?? r.tsFinish;
        finish(r);
      } catch {
        /* 忽略 */
      }
    };

    const onServedFromCache = (p) => {
      try {
        const r = pendingByReq.get(mapKey(p.requestId));
        if (r) r.fromCache = true;
      } catch {
        /* 忽略 */
      }
    };

    // WebSocket：至少记录连接与关闭（复用同一记录，type=ws）
    const onWsCreated = (p) => {
      try {
        const s = loadSettings();
        if (s.paused || isSelfTraffic(p.url)) return;
        const r = {
          id: ++seq,
          reqId: p.requestId,
          targetId,
          appId,
          app: appName,
          ts: Date.now(),
          startedAt: new Date().toISOString(),
          url: clipUrl(p.url),
          method: 'WS',
          status: null,
          statusText: '',
          mimeType: 'websocket',
          type: 'WebSocket',
          durationMs: null,
          requestHeaders: {},
          responseHeaders: {},
          requestHeadersText: null,
          responseHeadersText: null,
          postData: null,
          remoteAddress: '',
          protocol: 'websocket',
          fromCache: false,
          size: 0,
          encodedDataLength: null,
          initiator: [],
          timings: { dns: -1, connect: -1, ssl: -1, send: 0, wait: null, receive: null },
          tsStart: null,
          tsResponse: null,
          tsFinish: null,
          errorText: null,
          blocked: false,
          mocked: false,
          done: false,
          redirect: false,
          note: 'WebSocket 连接',
          wsFrames: 0,
          content: null,
        };
        pushRecord(r);
        pendingByReq.set(mapKey(p.requestId), r);
      } catch {
        /* 忽略 */
      }
    };

    const onWsClosed = (p) => {
      try {
        const r = pendingByReq.get(mapKey(p.requestId));
        if (!r) return;
        r.note = 'WebSocket 已关闭';
        r.tsFinish = null;
        finish(r);
      } catch {
        /* 忽略 */
      }
    };

    const onWsFrame = (p) => {
      try {
        const r = pendingByReq.get(mapKey(p.requestId));
        if (r) r.wsFrames = (r.wsFrames ?? 0) + 1;
      } catch {
        /* 忽略 */
      }
    };

    return {
      onRequestWillBeSent,
      onResponseReceived,
      onDataReceived,
      onLoadingFinished,
      onLoadingFailed,
      onServedFromCache,
      onWsCreated,
      onWsClosed,
      onWsFrame,
      mapKey,
      finish,
    };
  }

  /* --------------------------- Fetch 改包规则 --------------------------- */

  /** 当前生效的规则列表（总开关开 + 单条 enabled） */
  const activeRules = () => {
    const rules = loadRules();
    if (!rules.enabled) return [];
    return rules.list.filter((r) => r.enabled !== false);
  };

  function matchRule(url) {
    for (const rule of activeRules()) {
      if (matchUrlPattern(rule.urlPattern, url)) return rule;
    }
    return null;
  }

  const b64 = (s) => Buffer.from(String(s ?? ''), 'utf8').toString('base64');

  /** 处理 requestPaused：每个事件必须被应答，任何分支失败都兜底 continueRequest */
  async function answerPaused(app, rec, p) {
    const th = rec?.th;
    if (!th) return;
    const request = p.request ?? {};
    const url = request.url ?? '';
    const r = pendingByReq.get(rec.targetId + ':' + p.requestId);
    const rule = matchRule(url);
    const respond = async (method, params) => {
      try {
        await th.send(method, params, 5000);
        return true;
      } catch {
        return false;
      }
    };
    try {
      if (rule?.type === 'block') {
        if (r) r.blocked = true;
        if (await respond('Fetch.failRequest', { requestId: p.requestId, errorText: 'BlockedByClient' })) return;
      } else if (rule?.type === 'modify-headers') {
        if (r) r.note = `改请求头 × ${Object.keys(rule.headers ?? {}).length}`;
        const headers = { ...clipHeaders(request.headers), ...(rule.headers ?? {}) };
        if (await respond('Fetch.continueRequest', { requestId: p.requestId, headers })) return;
      } else if (rule?.type === 'mock') {
        if (r) r.mocked = true;
        const resHeaders = Object.entries(rule.responseHeaders ?? {}).map(([name, value]) => ({
          name,
          value: String(value),
        }));
        if (
          await respond('Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: rule.responseStatus ?? 200,
            responseHeaders: resHeaders,
            body: b64(rule.responseBody ?? ''),
          })
        )
          return;
      } else {
        if (await respond('Fetch.continueRequest', { requestId: p.requestId })) return;
      }
    } catch {
      /* 落到兜底 */
    }
    // 兜底：无论如何都要应答，否则页面请求会永远挂起
    await th.send('Fetch.continueRequest', { requestId: p.requestId }, 5000).catch(() => {});
    if (rule?.type === 'block' && r) r.blocked = true;
  }

  async function enableFetch(app, rec) {
    if (rec.fetchOn || !rec.th) return;
    try {
      await rec.th.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, 8000);
      rec.fetchOn = true;
    } catch (e) {
      ctx.log(`Fetch.enable 失败 (${app.name} ${rec.url}): ${e.message}`);
      rec.fetchError = e.message;
    }
  }

  async function disableFetch(rec) {
    if (!rec.fetchOn || !rec.th) return;
    rec.fetchOn = false;
    await rec.th.send('Fetch.disable', {}, 5000).catch(() => {});
  }

  /** 规则变化后同步所有 target 的 Fetch 域 */
  function syncFetch() {
    const want = activeRules().length > 0;
    for (const app of apps.values()) {
      for (const rec of app.targets.values()) {
        if (!rec.attached) continue;
        if (want) enableFetch(app, rec);
        else disableFetch(rec);
      }
    }
  }

  /* --------------------------- attach / detach --------------------------- */

  async function attachTarget(app, target) {
    const existed = app.targets.get(target.id);
    if (existed?.attached) return;
    if (existed?.networkUnavailable && Date.now() < existed.retryAt) return;

    let th;
    try {
      th = await app.handle.attach(target.id);
    } catch (e) {
      ctx.log(`attach 失败 (${app.name} ${target.url?.slice(0, 80) || target.id}): ${e.message}`);
      return;
    }

    const rec = {
      targetId: target.id,
      appId: app.appId,
      url: target.url ?? '',
      title: target.title ?? '',
      th,
      attached: false,
      networkUnavailable: false,
      fetchOn: false,
      fetchError: null,
      retryAt: 0,
      unsubs: [],
      attachedAt: new Date().toISOString(),
    };
    app.targets.set(target.id, rec);

    rec.unsubs.push(
      th.on('__closed__', () => {
        // 连接关闭（target 关闭 / 会话摘除）：标记断连，下轮对账重挂
        rec.attached = false;
        rec.networkUnavailable = false;
        rec.fetchOn = false;
      }),
    );

    const h = makeHandlers(rec.targetId, app.appId, app.name);
    rec.unsubs.push(
      th.on('Network.requestWillBeSent', h.onRequestWillBeSent),
      th.on('Network.responseReceived', h.onResponseReceived),
      th.on('Network.dataReceived', h.onDataReceived),
      th.on('Network.loadingFinished', h.onLoadingFinished),
      th.on('Network.loadingFailed', h.onLoadingFailed),
      th.on('Network.requestServedFromCache', h.onServedFromCache),
      th.on('Network.webSocketCreated', h.onWsCreated),
      th.on('Network.webSocketClosed', h.onWsClosed),
      th.on('Network.webSocketFrameReceived', h.onWsFrame),
      th.on('Network.webSocketFrameSent', h.onWsFrame),
      th.on('Fetch.requestPaused', (p) => answerPaused(app, rec, p)),
    );
    rec.handlers = h;

    try {
      await th.send('Network.enable', { maxPostDataSize: 0 }, NETWORK_ENABLE_TIMEOUT);
    } catch (e) {
      // 目标限制（Trae 一类）：标记后退避重试，绝不拖垮其他 target（R5.1）
      rec.networkUnavailable = true;
      rec.error = e.message;
      rec.retryAt = Date.now() + REATTACH_BACKOFF_MS;
      for (const un of rec.unsubs) un();
      rec.unsubs = [];
      rec.th?.close();
      app.targets.delete(rec.targetId);
      app.deadTargets ??= new Map();
      app.deadTargets.set(rec.targetId, rec);
      ctx.log(`Network.enable 失败 (${app.name} ${target.url?.slice(0, 80) || target.id}): ${e.message} —— 60s 后重试`);
      return;
    }

    rec.attached = true;
    ctx.log(`开始监听: ${app.name} · ${target.url?.slice(0, 80) || target.id}`);
    if (activeRules().length > 0) enableFetch(app, rec);
  }

  function detachTarget(app, targetId) {
    const rec = app.targets.get(targetId);
    if (!rec) return;
    for (const un of rec.unsubs) un();
    rec.unsubs = [];
    rec.th?.close(); // 复用连接 → 只退订；自建连接 → 真关
    app.targets.delete(targetId);
  }

  /** 会话消失：清空该 app 的全部连接；壳保留在 apps 里，UI 显示「未附着」 */
  function teardownApp(app) {
    for (const tid of [...app.targets.keys()]) detachTarget(app, tid);
    app.unsubTargets?.();
    app.unsubTargets = undefined;
    app.handle = null;
    app.missing = true;
  }

  /* --------------------------- 会话 / target 对账 --------------------------- */

  function scheduleSync() {
    if (syncQueued) return;
    syncQueued = true;
    setTimeout(() => {
      syncQueued = false;
      syncAll();
    }, 300);
  }

  async function syncAll() {
    try {
      const sessions = ctx.getSessions?.() ?? [];
      const live = new Set();
      for (const s of sessions) {
        if (!s?.appId) continue;
        const handle = ctx.cdp?.(s.appId);
        if (!handle) continue; // 未声明 cdp cap / 无会话
        live.add(s.appId);
        let app = apps.get(s.appId);
        if (!app) {
          app = {
            appId: s.appId,
            name: s.name || s.appId,
            port: s.port,
            handle: null,
            unsubTargets: null,
            targets: new Map(),
            deadTargets: new Map(),
            missing: false,
          };
          apps.set(s.appId, app);
          // target 增减时回调 → 触发对账（契约 §11：仅增减时回调）
          app.unsubTargets = handle.onTargets(() => scheduleSync());
        }
        app.handle = handle;
        app.name = s.name || app.name;
        app.port = s.port;
        app.missing = false;
        const snapshot = handle.targets();
        const want = new Set(snapshot.map((t) => t.id));
        for (const t of snapshot) attachTarget(app, t);
        for (const tid of [...app.targets.keys()]) {
          if (want.has(tid)) continue;
          detachTarget(app, tid);
        }
        // 退避到期的失败 target 重新尝试
        for (const [tid, dead] of app.deadTargets ?? []) {
          if (Date.now() >= dead.retryAt) {
            app.deadTargets.delete(tid);
            attachTarget(app, { id: tid, url: dead.url, title: dead.title });
          }
        }
      }
      // 会话消失：清空该 app 的连接，UI 显示「未附着」
      for (const app of apps.values()) {
        if (live.has(app.appId)) continue;
        if (app.targets.size === 0 && app.missing) continue;
        teardownApp(app);
      }
    } catch (e) {
      ctx.log(`对账异常: ${e.message}`);
    }
  }

  syncTimer = setInterval(syncAll, settings.scanIntervalMs || DEFAULT_SETTINGS.scanIntervalMs);
  syncTimer.unref?.();
  syncAll();

  /* ------------------------------ 控制面路由 ------------------------------ */

  // GET /state → 设置 + 精简请求列表 + 连接概况 + 统计 + 规则
  ctx.registerRoute('GET', `${PREFIX}/state`, () => {
    const s = loadSettings();
    const rules = loadRules();
    const connections = [];
    const targets = [];
    for (const app of apps.values()) {
      for (const rec of app.targets.values()) {
        connections.push({
          targetId: rec.targetId,
          appId: app.appId,
          app: app.name,
          url: clipUrl(rec.url),
          title: rec.title,
          attached: rec.attached,
          networkUnavailable: rec.networkUnavailable,
          fetchOn: rec.fetchOn,
          fetchError: rec.fetchError ?? null,
          error: rec.error ?? null,
          attachedAt: rec.attachedAt,
        });
      }
      targets.push({
        appId: app.appId,
        app: app.name,
        missing: app.missing,
        count: app.targets.size,
      });
    }
    const recent = records.slice(-400).reverse().map(trimRecord);
    const stats = { total: records.length, transferred: 0, byType: {} };
    for (const r of records) {
      stats.transferred += Number(r.encodedDataLength ?? r.size ?? 0);
      const t = typeOf(r);
      stats.byType[t] = (stats.byType[t] ?? 0) + 1;
    }
    return {
      settings: s,
      requests: recent,
      connections,
      targets,
      stats: { total: stats.total, transferred: Math.round(stats.transferred), byType: stats.byType },
      rules,
      paused: !!s.paused,
    };
  });

  // POST /clear → 清空缓冲
  ctx.registerRoute('POST', `${PREFIX}/clear`, () => {
    records.length = 0;
    pendingByReq.clear();
    pendingRules.clear();
    bodyCache.clear();
    return { ok: true };
  });

  // POST /settings → 更新设置（paused / captureHeaders / maxRecords）
  ctx.registerRoute('POST', `${PREFIX}/settings`, ({ body }) => {
    const s = { ...loadSettings(), ...(body?.settings ?? {}) };
    ctx.storage.set('settings', s);
    if (s.paused) pendingByReq.clear();
    return { ok: true, settings: s };
  });

  // POST /rescan → 立即对账一次（UI 刷新用）；语义沿用 v1：返回监听的页面数
  ctx.registerRoute('POST', `${PREFIX}/rescan`, async () => {
    await syncAll();
    let n = 0;
    for (const app of apps.values()) n += [...app.targets.values()].filter((r) => r.attached).length;
    return { ok: true, connections: n };
  });

  /** 拉响应体（Network.getResponseBody）→ 返回 { ok, text, mime, size, base64 } 或 { ok:false, error } */
  async function fetchBody(r) {
    const app = apps.get(r.appId);
    const rec = app?.targets.get(r.targetId);
    if (!rec || !rec.attached) return { ok: false, error: '页面连接已断开，无法读取' };
    let res;
    try {
      res = await rec.th.send('Network.getResponseBody', { requestId: r.reqId }, 8000);
    } catch (e) {
      const msg = /No resource|not found/i.test(e.message)
        ? '响应体已被浏览器回收（连接期间才保留，或该资源类型不缓存）'
        : e.message;
      return { ok: false, error: msg };
    }
    const raw = String(res?.body ?? '');
    const isB64 = !!res?.base64Encoded;
    const size = isB64 ? Math.floor(raw.length * 0.75) : raw.length;
    if (isB64 && !TEXTUAL_RE.test(r.mimeType || '')) {
      return { ok: true, binary: true, mime: r.mimeType, size, text: null };
    }
    let text = raw;
    if (isB64) {
      try {
        text = Buffer.from(raw, 'base64').toString('utf8');
      } catch {
        return { ok: true, binary: true, mime: r.mimeType, size, text: null };
      }
    }
    return { ok: true, binary: false, mime: r.mimeType, size, text };
  }

  // GET /body?id=<记录 id> → 按需读取响应体（结果进 bodyCache 供搜索复用）
  ctx.registerRoute('GET', `${PREFIX}/body`, async ({ url }) => {
    const id = Number(url.searchParams.get('id'));
    const r = records.find((x) => x.id === id);
    if (!r) return { ok: false, error: '记录不存在或已被清出缓冲' };
    if (r.type === 'WebSocket') return { ok: false, error: 'WebSocket 连接没有响应体' };
    if (!r.done) return { ok: false, error: '请求尚未完成' };

    const cached = bodyCache.get(r.id);
    if (cached && !cached.failed) {
      if (cached.binary) return { ok: true, binary: true, mime: cached.mime, size: cached.size, body: null };
      const truncated = cached.text.length > MAX_BODY_CHARS;
      return {
        ok: true,
        binary: false,
        mime: cached.mime,
        size: cached.size,
        truncated,
        body: truncated ? `${cached.text.slice(0, MAX_BODY_CHARS)}\n…（已截断，共 ${cached.text.length} 字符）` : cached.text,
      };
    }

    const fetched = await fetchBody(r);
    if (!fetched.ok) return { ok: false, error: fetched.error };
    if (fetched.binary) {
      bodyCache.set(r.id, { binary: true, mime: fetched.mime, size: fetched.size });
      return { ok: true, binary: true, mime: fetched.mime, size: fetched.size, body: null };
    }
    bodyCache.set(r.id, { text: fetched.text, mime: fetched.mime, size: fetched.size });
    const truncated = fetched.text.length > MAX_BODY_CHARS;
    return {
      ok: true,
      binary: false,
      mime: fetched.mime,
      size: fetched.size,
      truncated,
      body: truncated
        ? `${fetched.text.slice(0, MAX_BODY_CHARS)}\n…（已截断，共 ${fetched.text.length} 字符）`
        : fetched.text,
    };
  });

  // GET /request-body?id= → 请求体（postData；JSON 自动美化）
  ctx.registerRoute('GET', `${PREFIX}/request-body`, async ({ url }) => {
    const id = Number(url.searchParams.get('id'));
    const r = records.find((x) => x.id === id);
    if (!r) return { ok: false, error: '记录不存在或已被清出缓冲' };
    let text = r.postData ?? '';
    if (!text) {
      const app = apps.get(r.appId);
      const rec = app?.targets.get(r.targetId);
      if (!rec || !rec.attached) return { ok: false, error: '页面连接已断开，无法读取' };
      try {
        const res = await rec.th.send('Network.getRequestPostData', { requestId: r.reqId }, 8000);
        text = String(res?.postData ?? '');
      } catch (e) {
        return { ok: false, error: /No data|not found/i.test(e.message) ? '该请求没有请求体' : e.message };
      }
    }
    let pretty = text;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* 非 JSON 保持原文 */
    }
    const truncated = pretty.length > MAX_POSTDATA_CHARS;
    return {
      ok: true,
      body: truncated ? `${pretty.slice(0, MAX_POSTDATA_CHARS)}\n…（已截断）` : pretty,
      truncated,
    };
  });

  // GET /search?q= → 跨 URL + 头 + 已缓存正文
  ctx.registerRoute('GET', `${PREFIX}/search`, ({ url }) => {
    const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
    if (!q) return { query: '', results: [], truncated: false };
    const results = [];
    const LIMIT = 50;
    for (let i = records.length - 1; i >= 0 && results.length < LIMIT; i--) {
      const r = records[i];
      const where = [];
      let snippet = '';
      if (String(r.url ?? '').toLowerCase().includes(q)) {
        where.push('URL');
        snippet = clipUrl(r.url, 120);
      }
      if (!where.length && r.requestHeaders && JSON.stringify(r.requestHeaders).toLowerCase().includes(q)) {
        where.push('请求头');
      }
      if (!where.length && r.responseHeaders && JSON.stringify(r.responseHeaders).toLowerCase().includes(q)) {
        where.push('响应头');
      }
      if (!where.length) {
        const body = bodyCache.get(r.id);
        if (body?.text && !body.binary) {
          const idx = body.text.toLowerCase().indexOf(q);
          if (idx >= 0) {
            where.push('正文');
            snippet = `${idx > 40 ? '…' : ''}${body.text.slice(Math.max(0, idx - 40), idx + 80).replace(/\s+/g, ' ')}…`;
          }
        }
      }
      if (!where.length) continue;
      results.push({ id: r.id, url: r.url, method: r.method, status: r.status, type: r.type, where, snippet });
    }
    return { query: q, results, truncated: results.length >= LIMIT };
  });

  // GET /har?withContent=1&redact=1 → HAR 1.2（redact 默认开）
  ctx.registerRoute('GET', `${PREFIX}/har`, async ({ url }) => {
    const withContent = url.searchParams.get('withContent') === '1';
    const redact = url.searchParams.get('redact') !== '0';
    const list = records.slice(-HAR_CONTENT_MAX_ENTRIES);
    if (withContent) {
      for (const r of list) {
        if (r.type === 'WebSocket') continue;
        if (!r.done || r.errorText) continue;
        const fetched = await fetchBody(r);
        if (!fetched.ok || fetched.binary) {
          r.content = { failed: true };
          continue;
        }
        let text = fetched.text;
        let size = Buffer.byteLength(text);
        if (size > HAR_BODY_LIMIT) {
          text = null;
          size = -1;
          r.content = { failed: true };
          continue;
        }
        r.content = { text, size, mime: fetched.mime };
        if (fetched.text) bodyCache.set(r.id, { text: fetched.text, mime: fetched.mime, size: fetched.size });
      }
    }
    const har = buildHar(list, { withContent, redact });
    if (withContent) for (const r of list) r.content = null; // 不让缓存体长期挂在记录上
    return { har, count: list.length, redact, withContent };
  });

  // POST /replay { id, edit: { method?, headers?, body? }, via: 'page'|'host' }
  ctx.registerRoute('POST', `${PREFIX}/replay`, async ({ body }) => {
    const id = Number(body?.id);
    const via = body?.via === 'page' ? 'page' : 'host';
    const r = records.find((x) => x.id === id);
    if (!r) return { ok: false, error: '记录不存在或已被清出缓冲' };
    if (via === 'page') return { ok: true, delegate: 'page', url: r.url };
    const edit = body?.edit ?? {};
    const method = String(edit.method || r.method || 'GET').toUpperCase();
    const headers = normalizeReplayHeaders({ ...clipHeaders(r.requestHeaders), ...(edit.headers ?? {}) });
    const bodyText = typeof edit.body === 'string' ? edit.body : r.postData ?? undefined;
    const init = {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    };
    if (bodyText && method !== 'GET' && method !== 'HEAD') init.body = bodyText;
    const t0 = Date.now();
    try {
      const res = await fetch(r.url, init);
      const text = await res.text();
      const headersObj = {};
      for (const [k, v] of res.headers.entries()) headersObj[k] = v;
      return {
        ok: true,
        status: res.status,
        statusText: res.statusText,
        durationMs: Date.now() - t0,
        headers: headersObj,
        contentType: res.headers.get('content-type') ?? '',
        bodyText: text.length > REPLAY_BODY_CHARS ? `${text.slice(0, REPLAY_BODY_CHARS)}\n…（已截断）` : text,
        truncated: text.length > REPLAY_BODY_CHARS,
      };
    } catch (e) {
      return { ok: false, error: e.message, durationMs: Date.now() - t0 };
    }
  });

  // GET /rules / PUT /rules / POST /rules/toggle
  ctx.registerRoute('GET', `${PREFIX}/rules`, () => ({ rules: loadRules() }));

  const saveRules = (rules) => {
    ctx.storage.set('rules', rules);
    syncFetch();
    return rules;
  };

  ctx.registerRoute('PUT', `${PREFIX}/rules`, ({ body }) => {
    const prev = loadRules();
    const enabled = typeof body?.enabled === 'boolean' ? body.enabled : prev.enabled;
    const incoming = body?.rules ?? body?.list;
    if (incoming !== undefined && !Array.isArray(incoming)) return { ok: false, error: 'rules 必须是数组' };
    const list = (incoming ?? prev.list).map((x, i) => ({
      id: String(x?.id ?? `r${Date.now()}_${i}`),
      enabled: x?.enabled !== false,
      type: RULE_TYPES.includes(x?.type) ? x.type : 'block',
      urlPattern: String(x?.urlPattern ?? '*'),
      headers: x?.headers && typeof x.headers === 'object' ? x.headers : undefined,
      responseStatus: Number.isFinite(Number(x?.responseStatus)) ? Number(x.responseStatus) : undefined,
      responseHeaders: x?.responseHeaders && typeof x.responseHeaders === 'object' ? x.responseHeaders : undefined,
      responseBody: typeof x?.responseBody === 'string' ? x.responseBody : undefined,
      note: typeof x?.note === 'string' ? x.note : undefined,
    }));
    return { rules: saveRules({ enabled, list }) };
  });

  ctx.registerRoute('POST', `${PREFIX}/rules/toggle`, ({ body }) => {
    const rules = loadRules();
    if (typeof body?.enabled === 'boolean' && body?.id === undefined) {
      return { rules: saveRules({ ...rules, enabled: body.enabled }) };
    }
    const rid = String(body?.id ?? '');
    const rule = rules.list.find((x) => x.id === rid);
    if (!rule) return { ok: false, error: '规则不存在' };
    rule.enabled = body?.enabled === undefined ? !rule.enabled : !!body.enabled;
    return { rules: saveRules(rules) };
  });

  /* ------------------------------ 卸载 ------------------------------ */

  ctx.onUnload(() => {
    if (syncTimer) clearInterval(syncTimer);
    for (const app of apps.values()) {
      for (const rec of app.targets.values()) {
        if (rec.fetchOn) disableFetch(rec).catch(() => {}); // 不 disable 会卡死页面
        for (const un of rec.unsubs) un();
        rec.th?.close();
      }
      app.unsubTargets?.();
    }
    apps.clear();
    records.length = 0;
    pendingByReq.clear();
    pendingRules.clear();
    bodyCache.clear();
    ctx.log('网络监听 v2 已卸载');
  });
}
