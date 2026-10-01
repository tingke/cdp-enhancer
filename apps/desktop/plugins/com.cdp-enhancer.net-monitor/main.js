/**
 * 网络请求监听 —— Node 主进程侧。
 *
 * 职责：
 *  - 通过 ctx.getSessions() 拿到活动会话（appId / name / port）；
 *  - 对每个会话的 CDP 端口扫 /json/list，给每个 page target 建一条
 *    **自有的** WebSocket CDP 连接，开 Network 域收集请求事件。
 *    CDP 允许同一 target 多连接，域启用也是按连接隔离的，
 *    所以与注入器那条连接互不干扰。
 *  - 事件流：requestWillBeSent（含完整请求头）→ responseReceived（状态码/MIME）→
 *    loadingFinished / loadingFailed（时长 / 错误）。重定向复用 requestId，
 *    用 redirectResponse 覆盖前一段。
 *  - 环形缓冲（默认 800 条）+ 设置（暂停 / 抓请求头）。
 *
 * 为什么不用注入器那条连接：插件拿不到 live conn（getSessions 是序列化状态），
 * 与其改核心开洞，不如插件自己连 —— 职责干净，插件卸载时连接一并关掉。
 */

const PLUGIN_ID = 'com.cdp-enhancer.net-monitor';

const DEFAULT_SETTINGS = {
  paused: false, // 暂停后不再记录新请求（已有连接保持，恢复即继续）
  captureHeaders: true, // 记录请求/响应头（Authorization 等敏感头按需开关）
  maxRecords: 800, // 环形缓冲上限
  scanIntervalMs: 5000, // target 扫描周期
};

/* ----------------------------- 轻量 CDP 客户端 ----------------------------- */

class MiniCdp {
  constructor(url, meta = {}) {
    this.url = url;
    this.meta = meta;
    this.closed = false;
    this.#open();
  }

  #ws = null;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  #ready;

  #open() {
    this.#ready = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.#ws = ws;
      const timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), 8000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('WebSocket 连接失败'));
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.id && this.#pending.has(msg.id)) {
          const { resolve, reject } = this.#pending.get(msg.id);
          this.#pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message ?? 'CDP 错误'));
          else resolve(msg.result);
          return;
        }
        if (msg.method) {
          for (const fn of this.#listeners.get(msg.method) ?? []) {
            try {
              fn(msg.params ?? {});
            } catch {
              /* 监听器异常不影响连接 */
            }
          }
        }
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const [, { reject }] of this.#pending) reject(new Error('连接已关闭'));
        this.#pending.clear();
        for (const fn of this.#listeners.get('__closed__') ?? []) fn();
      });
    });
  }

  get ready() {
    return this.#ready;
  }

  on(event, fn) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(fn);
  }

  async send(method, params = {}, timeoutMs = 10000) {
    await this.#ready;
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.#pending.has(id)) {
          this.#pending.delete(id);
          reject(new Error(`${method} 超时`));
        }
      }, timeoutMs);
    });
  }

  close() {
    try {
      this.#ws?.close();
    } catch {
      /* 忽略 */
    }
    this.closed = true;
  }
}

/* ------------------------------- 工具 ------------------------------- */

const MAX_URL_LEN = 600;
const MAX_HEADER_COUNT = 40;

function clipUrl(u) {
  const s = String(u ?? '');
  return s.length > MAX_URL_LEN ? `${s.slice(0, MAX_URL_LEN)}…` : s;
}

function clipHeaders(h) {
  if (!h || typeof h !== 'object') return {};
  const out = {};
  let i = 0;
  for (const [k, v] of Object.entries(h)) {
    if (i++ >= MAX_HEADER_COUNT) {
      out.__truncated__ = true;
      break;
    }
    const val = String(v ?? '');
    out[k] = val.length > 400 ? `${val.slice(0, 400)}…` : val;
  }
  return out;
}

/**
 * 从 /json/list 取所有可调试 target。
 * 不只挑 page：Electron 应用的业务流量大量走 webview / iframe / service worker，
 * 这里全收（排除 devtools 与 browser 本体），Network.enable 失败的单个跳过。
 */
async function listPageTargets(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(3000),
    });
    const list = await res.json();
    return (Array.isArray(list) ? list : []).filter(
      (t) =>
        t.type !== 'devtools' &&
        t.type !== 'browser' &&
        t.webSocketDebuggerUrl,
    );
  } catch {
    return [];
  }
}

/* ------------------------------- 激活 ------------------------------- */

export function activate(ctx) {
  ctx.log('网络请求监听插件已启动（Node 主进程侧）');
  const PREFIX = `/api/plugin/${PLUGIN_ID}`;

  /**
   * 控制面自流量识别：面板/插件的 page 侧代码都跑在被注入 app 的渲染进程里，
   * 它们对 127.0.0.1:<控制面端口> 的轮询也会被 Network 域抓到 —— 纯噪音。
   * 一律不记录（v2.2.3 起去掉开关，默认即硬过滤）。
   */
  const SELF_PORT = ctx.controlPlane?.port ?? null;
  const isSelfTraffic = (url) => {
    if (!SELF_PORT) return false;
    try {
      const u = new URL(url);
      return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port === String(SELF_PORT);
    } catch {
      return false;
    }
  };

  /** targetId → { conn, appId, name, url, attachedAt } */
  const conns = new Map();
  /** requestId → 记录（全局递增 id 放 key，避免跨 target 撞 id） */
  const records = [];
  const pendingByReq = new Map(); // `${targetId}:${requestId}` → record
  let seq = 0;
  let scanTimer = null;

  const loadSettings = () => {
    const s = ctx.storage.get('settings') ?? {};
    return { ...DEFAULT_SETTINGS, ...s };
  };

  const pushRecord = (r) => {
    const s = loadSettings();
    records.push(r);
    while (records.length > (s.maxRecords || DEFAULT_SETTINGS.maxRecords)) records.shift();
  };

  /* --------------------------- 单 target 的收集器 --------------------------- */

  async function attachTarget(port, appId, appName, target) {
    const key = target.id;
    if (conns.has(key)) return;

    const conn = new MiniCdp(target.webSocketDebuggerUrl, { appId, appName });
    const rec = {
      conn,
      appId,
      appName,
      url: target.url ?? '',
      title: target.title ?? '',
      attachedAt: new Date().toISOString(),
    };
    conns.set(key, rec);
    conn.on('__closed__', () => conns.delete(key));

    try {
      await conn.send('Network.enable', { maxPostDataSize: 0 });
    } catch (e) {
      ctx.log(`Network.enable 失败 (${appName} ${target.url}): ${e.message}`);
      conns.delete(key);
      conn.close();
      return;
    }

    const stamp = () => Date.now();

    conn.on('Network.requestWillBeSent', (p) => {
      try {
        const s = loadSettings();
        if (s.paused) return;
        if (isSelfTraffic(p.request?.url)) return; // 控制面轮询噪音，不进缓冲
        const mapKey = `${key}:${p.requestId}`;
        // 重定向：同一 requestId 已有记录时，前一段补上响应信息
        const prev = pendingByReq.get(mapKey);
        if (prev && p.redirectResponse) {
          prev.status = p.redirectResponse.status;
          prev.statusText = p.redirectResponse.statusText || '';
          prev.mime = p.redirectResponse.mimeType || '';
          prev.done = true;
          prev.note = 'redirect';
        }
        const r = {
          id: ++seq,
          reqId: p.requestId, // 原始 CDP requestId，读取响应体时用
          targetId: key,
          appId,
          app: appName,
          ts: stamp(),
          time: new Date().toISOString(),
          method: p.request?.method || 'GET',
          url: clipUrl(p.request?.url),
          status: null,
          statusText: '',
          mime: '',
          type: p.type || '',
          durationMs: null,
          error: null,
          reqHeaders: s.captureHeaders ? clipHeaders(p.request?.headers) : null,
          resHeaders: null,
          done: false,
          note: null,
        };
        pushRecord(r);
        pendingByReq.set(mapKey, r);
        // 防泄漏：pending 只在完成事件里删，这里兜底（超过 5 分钟的 pending 清理）
        if (pendingByReq.size > 2000) {
          const cutoff = stamp() - 5 * 60 * 1000;
          for (const [k, v] of pendingByReq) {
            if (v.ts < cutoff) pendingByReq.delete(k);
          }
        }
      } catch {
        /* 单事件异常不影响整体 */
      }
    });

    conn.on('Network.responseReceived', (p) => {
      try {
        const r = pendingByReq.get(`${key}:${p.requestId}`);
        if (!r) return;
        r.status = p.response?.status ?? r.status;
        r.statusText = p.response?.statusText || '';
        r.mime = p.response?.mimeType || '';
        if (loadSettings().captureHeaders) {
          r.resHeaders = clipHeaders(p.response?.headers);
        }
      } catch {
        /* 忽略 */
      }
    });

    conn.on('Network.loadingFinished', (p) => {
      try {
        const r = pendingByReq.get(`${key}:${p.requestId}`);
        if (!r) return;
        r.done = true;
        r.durationMs = Math.max(0, Date.now() - r.ts);
        pendingByReq.delete(`${key}:${p.requestId}`);
      } catch {
        /* 忽略 */
      }
    });

    conn.on('Network.loadingFailed', (p) => {
      try {
        const r = pendingByReq.get(`${key}:${p.requestId}`);
        if (!r) return;
        r.done = true;
        r.error = p.errorText || 'failed';
        if (p.canceled) r.error = 'canceled';
        pendingByReq.delete(`${key}:${p.requestId}`);
      } catch {
        /* 忽略 */
      }
    });

    ctx.log(`开始监听: ${appName} · ${target.url?.slice(0, 80) || target.id}`);
  }

  /* --------------------------- 会话扫描 / 对账 --------------------------- */

  let knownPorts = new Map(); // port → appId（用于会话消失时收连接）

  async function scan() {
    try {
      const sessions = ctx.getSessions?.() ?? [];
      const livePorts = new Map();
      for (const s of sessions) {
        if (!s?.port) continue;
        livePorts.set(s.port, s);
        const targets = await listPageTargets(s.port);
        for (const t of targets) {
          await attachTarget(s.port, s.appId, s.name || s.appId, t);
        }
      }
      // 会话没了的端口：关掉该 app 的所有连接
      for (const [port, sess] of knownPorts) {
        if (livePorts.has(port)) continue;
        for (const [tid, rec] of conns) {
          if (rec.appId === sess.appId) {
            rec.conn.close();
            conns.delete(tid);
          }
        }
      }
      knownPorts = new Map([...livePorts].map(([port, s]) => [port, { appId: s.appId }]));
    } catch (e) {
      ctx.log(`扫描异常: ${e.message}`);
    }
  }

  const settings = loadSettings();
  scanTimer = setInterval(scan, settings.scanIntervalMs || DEFAULT_SETTINGS.scanIntervalMs);
  scanTimer.unref?.();
  scan();

  /* ------------------------------ 控制面路由 ------------------------------ */

  // GET /state → 连接概况 + 设置 + 请求记录（倒序，最多 400 条）
  ctx.registerRoute('GET', `${PREFIX}/state`, () => {
    const s = loadSettings();
    const connections = [...conns.entries()].map(([tid, r]) => ({
      targetId: tid,
      app: r.appName,
      url: clipUrl(r.url),
      title: r.title,
      attachedAt: r.attachedAt,
    }));
    const limit = Math.min(400, records.length);
    return {
      settings: s,
      connections,
      total: records.length,
      requests: records.slice(-limit).reverse(),
    };
  });

  // POST /clear → 清空缓冲
  ctx.registerRoute('POST', `${PREFIX}/clear`, () => {
    records.length = 0;
    pendingByReq.clear();
    return { ok: true };
  });

  // POST /settings → 更新设置（paused / captureHeaders / maxRecords）
  ctx.registerRoute('POST', `${PREFIX}/settings`, ({ body }) => {
    const s = { ...loadSettings(), ...(body.settings || {}) };
    ctx.storage.set('settings', s);
    if (s.paused) pendingByReq.clear();
    return { ok: true, settings: s };
  });

  // POST /rescan → 立即重扫一次 target（UI 刷新用）
  ctx.registerRoute('POST', `${PREFIX}/rescan`, async () => {
    await scan();
    return { ok: true, connections: conns.size };
  });

  /** 文本类 MIME 判定：文本则解码展示，二进制只报大小 */
  const TEXTUAL_RE = /(text\/|json|xml|javascript|ecmascript|svg|x-www-form-urlencoded|graphql)/i;
  const MAX_BODY_CHARS = 100_000; // 展示上限（字符），超过截断

  // GET /body?id=<记录 id> → 按需读取响应体（Network.getResponseBody）
  // 注意：浏览器只在会话存活期间保留资源数据，太老/已被回收/流式资源会失败，UI 需兜底展示错误。
  ctx.registerRoute('GET', `${PREFIX}/body`, async ({ url }) => {
    const id = Number(url.searchParams.get('id'));
    const r = records.find((x) => x.id === id);
    if (!r) return { ok: false, error: '记录不存在或已被清出缓冲' };
    if (!r.done) return { ok: false, error: '请求尚未完成' };
    const rec = conns.get(r.targetId);
    if (!rec || rec.conn.closed) return { ok: false, error: '页面连接已断开，无法读取' };

    let res;
    try {
      res = await rec.conn.send('Network.getResponseBody', { requestId: r.reqId });
    } catch (e) {
      const msg = /No resource|not found/i.test(e.message)
        ? '响应体已被浏览器回收（连接期间才保留，或该资源类型不缓存）'
        : e.message;
      return { ok: false, error: msg };
    }

    const raw = String(res?.body ?? '');
    const b64 = !!res?.base64Encoded;
    const size = b64 ? Math.floor(raw.length * 0.75) : raw.length;
    if (b64 && !TEXTUAL_RE.test(r.mime || '')) {
      return { ok: true, binary: true, mime: r.mime, size, body: null };
    }
    let text = raw;
    if (b64) {
      try {
        text = Buffer.from(raw, 'base64').toString('utf8');
      } catch {
        return { ok: true, binary: true, mime: r.mime, size, body: null };
      }
    }
    const truncated = text.length > MAX_BODY_CHARS;
    return {
      ok: true,
      binary: false,
      mime: r.mime,
      size,
      truncated,
      body: truncated ? `${text.slice(0, MAX_BODY_CHARS)}\n…（已截断，共 ${text.length} 字符）` : text,
    };
  });

  ctx.onUnload(() => {
    if (scanTimer) clearInterval(scanTimer);
    for (const [, r] of conns) r.conn.close();
    conns.clear();
    records.length = 0;
    pendingByReq.clear();
    ctx.log('网络请求监听插件已卸载');
  });
}
