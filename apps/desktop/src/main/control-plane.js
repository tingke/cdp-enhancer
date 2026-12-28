import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createLogger } from '../shared/log.js';
import { tail } from '../shared/log.js';
import { APP_NAME, APP_VERSION, CONTROL_PORT_DEFAULT, CONTROL_PORT_TRIES } from '../shared/constants.js';
import { loadPrefs, savePrefs } from '../shared/prefs.js';
import { getJson, isPortFree, readState, stateFile, writeState } from './util.js';

const log = createLogger('control');

const ALLOWED_ORIGIN_RE = /^(null|file:\/\/|app:\/\/|https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$)/i;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export class ControlPlane {
  #server = null;
  #routes = new Map();

  constructor({ context, persistState = true } = {}) {
    this.context = context ?? {};
    this.persistState = persistState;
    this.port = null;
    this.token = crypto.randomBytes(24).toString('hex');
    /** 最近一次插件扫描/重载的校验错误（GET /api/plugins 的 errors 字段） */
    this.pluginErrors = [];
    /**
     * 动态 Origin 白名单。
     *
     * 被注入的页面可能是 `https://js.design` 这类正常网页源，静态白名单放不进去；
     * 而源不匹配时浏览器拿不到 CORS 头，页面侧表现为 **Failed to fetch** ——
     * 浮层挂得上、面板却是死的（实测就是这样）。
     * 所以注入哪个 target 就把它的源登记进来，target 摘掉再撤掉。
     * 鉴权仍然只看 token：白名单只决定"浏览器允不允许读响应"，不是访问控制本身。
     */
    this.allowOrigins = new Set();
  }

  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** 注入载荷里用的配置 */
  config() {
    return { apiBase: this.origin, token: this.token, version: APP_VERSION };
  }

  route(method, pathname, handler) {
    this.#routes.set(`${method.toUpperCase()} ${pathname}`, handler);
  }

  async start(preferred = CONTROL_PORT_DEFAULT) {
    // 已有实例在跑时给出明确警告：两套控制面并存只会让人困惑
    const prev = this.persistState ? readState() : {};
    if (prev.controlPort) {
      const alive = await getJson(`http://127.0.0.1:${prev.controlPort}/api/health`, 800);
      if (alive?.version) {
        log.warn(`检测到另一个增强宿主正在运行（端口 ${prev.controlPort}）。本次将另起端口，状态文件会被覆盖。`);
      }
    }

    let port = preferred;
    for (let i = 0; i < CONTROL_PORT_TRIES; i += 1) {
      if (await isPortFree(port)) break;
      port += 1;
    }
    this.port = port;

    this.#server = http.createServer((req, res) => this.#handle(req, res));
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(port, '127.0.0.1', resolve);
    });

    this.#registerDefaultRoutes();

    // 端口与令牌落盘（0600）：CLI 的 `status` / `enhance` 要能找到并连上正在跑的宿主。
    // 令牌本来就写进注入载荷、存在于页面 JS 世界，落盘不额外扩大暴露面。
    if (this.persistState) {
      const state = readState();
      state.controlPort = port;
      state.controlToken = this.token;
      state.controlPid = process.pid;
      state.controlStartedAt = new Date().toISOString();
      writeState(state);
      try {
        fs.chmodSync(stateFile(), 0o600);
      } catch {
        /* 忽略 */
      }
    }

    log.info(`控制面已启动 ${this.origin}（仅监听 127.0.0.1）`);
    return this.origin;
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.#server) return resolve();
      this.#server.close(() => resolve());
      this.#server = null;
      if (!this.persistState) return;
      // 只清理属于自己的那份状态，别把后来者的记录抹掉
      const state = readState();
      if (state.controlPid === process.pid) {
        delete state.controlPort;
        delete state.controlToken;
        delete state.controlPid;
        delete state.controlStartedAt;
        writeState(state);
      }
    });
  }

  #cors(req, res) {
    const origin = req.headers.origin ?? '';
    if (!origin) return true;
    if (!this.isOriginAllowed(origin)) {
      log.warn(`拒绝非预期 Origin: ${origin}`);
      return false;
    }
    res.setHeader('Access-Control-Allow-Origin', origin === 'null' ? '*' : origin);
    res.setHeader('Vary', 'Origin');
    // PUT / PATCH：/api/ui-prefs（浮层 bridge 防抖保存）也要过预检
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type,x-cde-token');
    res.setHeader('Access-Control-Max-Age', '600');
    return true;
  }

  /** 静态白名单（本机 / 文件 / 自定义协议）或注入期登记的页面源 */
  isOriginAllowed(origin) {
    if (!origin) return true;
    return ALLOWED_ORIGIN_RE.test(origin) || this.allowOrigins.has(origin);
  }

  allowOrigin(origin) {
    if (typeof origin !== 'string' || !origin) return false;
    if (ALLOWED_ORIGIN_RE.test(origin) || this.allowOrigins.has(origin)) return false;
    this.allowOrigins.add(origin);
    log.info(`已登记页面源白名单: ${origin}`);
    return true;
  }

  revokeOrigin(origin) {
    return this.allowOrigins.delete(origin);
  }

  #authorized(req, url) {
    const header = req.headers['x-cde-token'];
    if (header === this.token) return true;
    return url.searchParams.get('token') === this.token;
  }

  #handle(req, res) {
    const url = new URL(req.url ?? '/', this.origin);
    if (!this.#cors(req, res)) {
      res.writeHead(403).end('forbidden origin');
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    // 插件构建产物：公开静态资产（无秘钥），免 token；仅 GET、只服务 dist/、拒绝穿越
    if (req.method === 'GET' && url.pathname.startsWith('/api/plugin-assets/')) {
      this.#servePluginAsset(url, res);
      return;
    }

    // /api/health 不需要 token —— 供端口探活
    const needsAuth = url.pathname !== '/api/health';
    if (needsAuth && !this.#authorized(req, url)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    const key = `${req.method} ${url.pathname}`;
    const handler = this.#routes.get(key);
    if (!handler) {
      this.#json(res, 404, { ok: false, error: `no route ${key}` });
      return;
    }

    Promise.resolve()
      .then(() => handler({ req, res, url, body: null }))
      .then((result) => {
        if (res.writableEnded) return;
        this.#json(res, 200, { ok: true, ...(result ?? {}) });
      })
      .catch((e) => {
        log.error(`路由 ${key} 出错: ${e.message}`);
        if (!res.writableEnded) this.#json(res, 500, { ok: false, error: e.message });
      });
  }

  #servePluginAsset(url, res) {
    const PREFIX = '/api/plugin-assets/';
    const rest = url.pathname.slice(PREFIX.length); // <id>/<file...>（pathname 保留百分号编码：编码穿越段在此层是字面文件名，天然失效）
    const slash = rest.indexOf('/');
    if (slash <= 0) return this.#json(res, 400, { ok: false, error: '格式: /api/plugin-assets/<id>/<file>' });
    const id = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);

    const p = this.context.pluginHost?.plugins?.get(id);
    if (!p?.dir) return this.#json(res, 404, { ok: false, error: `未知插件 ${id}` });

    // 白名单目录 = 插件 dist/；resolve + 前缀校验双重防穿越
    const distDir = path.resolve(p.dir, 'dist');
    const file = path.resolve(distDir, rel);
    if (file !== distDir && !file.startsWith(distDir + path.sep)) {
      return this.#json(res, 403, { ok: false, error: '拒绝访问 dist 之外的路径' });
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return this.#json(res, 404, { ok: false, error: `产物不存在: ${rel}（先跑 pnpm plugin:build）` });
    }

    const MIME = {
      '.mjs': 'text/javascript; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.map': 'application/json; charset=utf-8',
    };
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': fs.statSync(file).size });
    fs.createReadStream(file).pipe(res);
  }

  #json(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(body);
  }

  #body(req) {
    return new Promise((resolve) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
        if (raw.length > 2_000_000) req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
      req.on('error', () => resolve({}));
    });
  }

  /** 插件 main 侧注册路由时读取请求体用（私有 #body 跨类不可见，这里暴露一个公开包装） */
  async readBody(req) {
    return this.#body(req);
  }

  #registerDefaultRoutes() {
    const ctx = this.context;

    this.route('GET', '/api/health', () => ({ name: APP_NAME, version: APP_VERSION }));

    this.route('GET', '/api/status', () => ({
      app: { name: APP_NAME, version: APP_VERSION },
      control: { port: this.port, origin: this.origin },
      sessions: ctx.sessions?.status().sessions ?? [],
      orphans: ctx.sessions?.status().orphans ?? [],
    }));

    this.route('GET', '/api/apps', async () => ({ apps: (await ctx.scan?.()) ?? [] }));

    this.route('GET', '/api/sessions', () => {
      const st = ctx.sessions?.status() ?? { sessions: [], orphans: [] };
      return { sessions: st.sessions, orphans: st.orphans };
    });

    /**
     * 公开插件视图：pluginHost.list() 去掉 dir 字段（契约 §5 —— 目录是本机路径，页面侧不需要）。
     * 可选 ?targetId= / ?appId=：按会话 app 的 match 声明过滤。
     * 面板「功能开关」必须带这个参数 —— 否则任何 app 的面板里都能看到全部插件的开关，
     * 切了也没有对应功能页出现，看起来就像 manifest.match 没生效（v0.1.2 前的真实观感）。
     */
    const publicPlugins = (appId = null, targetId = null) => {
      if (!ctx.pluginHost?.list) return [];
      const meta = targetId
        ? ctx.sessions?.targetMeta?.(targetId) ?? null
        : appId
          ? ctx.sessions?.appMeta?.(appId) ?? null
          : null;
      const all = ctx.pluginHost.list().map(({ dir, ...rest }) => rest);
      if (!meta) return all;
      const url = targetId ? meta.url ?? null : null;
      return all.filter((p) => ctx.pluginHost.matchesApp(p.match, meta, url));
    };

    this.route('GET', '/api/plugins', ({ url }) => ({
      plugins: publicPlugins(url.searchParams.get('appId'), url.searchParams.get('targetId')),
      errors: this.pluginErrors,
    }));

    /** 面板首页的插件启停开关（契约 §5 / F7）。body { id, enabled }。
     *  面板的 api() 会自动附 targetId/appId，响应用同一会话过滤插件列表，
     *  与 GET /api/plugins 的可见范围保持一致。 */
    this.route('POST', '/api/plugins/setEnabled', async ({ req }) => {
      const body = await this.#body(req);
      if (!body.id) throw new Error('缺少 id');
      if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
      if (!ctx.pluginHost) throw new Error('插件宿主未就绪');
      const r = await ctx.pluginHost.setEnabled(body.id, body.enabled);
      return {
        id: r.id,
        enabled: r.enabled,
        plugins: publicPlugins(body.appId ?? null, body.targetId ?? null),
        errors: this.pluginErrors,
      };
    });

    /** 偏好（契约 §5，F4）。浮层与控制台共用这一份。 */
    this.route('GET', '/api/ui-prefs', () => ({ prefs: loadPrefs() }));

    const savePrefsRoute = async ({ req }) => {
      const body = await this.#body(req);
      if (!isPlainObject(body.patch)) throw new Error('body.patch 必须是对象');
      return { prefs: savePrefs(body.patch) };
    };
    this.route('PUT', '/api/ui-prefs', savePrefsRoute);
    this.route('PATCH', '/api/ui-prefs', savePrefsRoute);

    /** main-world 授权决定（插件 id → { decision, at, version }） */
    this.route('GET', '/api/grants', () => ({ grants: ctx.pluginHost?.grants?.() ?? {} }));

    /** 设置 / 撤销 main-world 授权。decision: 'granted' | 'denied' | null（撤销） */
    this.route('POST', '/api/grants/set', async ({ req }) => {
      const body = await this.#body(req);
      if (!body.pluginId) throw new Error('缺少 pluginId');
      if (!['granted', 'denied', null].includes(body.decision)) {
        throw new Error('decision 必须是 granted / denied / null');
      }
      return ctx.pluginHost.setMainWorldGrant(body.pluginId, body.decision);
    });

    this.route('GET', '/api/logs', ({ url }) => ({
      logs: tail(Number(url.searchParams.get('tail') ?? 100)),
    }));

    this.route('POST', '/api/enhance', async ({ req }) => {
      const body = await this.#body(req);
      if (!body.appId) throw new Error('缺少 appId');
      return ctx.sessions.enhance(body.appId, { forceRelaunch: !!body.forceRelaunch });
    });

    this.route('POST', '/api/restore', async ({ req }) => {
      const body = await this.#body(req);
      if (!body.appId) throw new Error('缺少 appId');
      return ctx.sessions.restore(body.appId);
    });

    this.route('POST', '/api/inject', async ({ req }) => {
      const body = await this.#body(req);
      return ctx.sessions.reinject(body.appId, body.targetId);
    });

    this.route('POST', '/api/eval', async ({ req }) => {
      const body = await this.#body(req);
      if (!body.expression) throw new Error('缺少 expression');
      return ctx.sessions.evaluate(body.appId, body.targetId, body.expression);
    });

    this.route('POST', '/api/ping', async ({ req }) => {
      const body = await this.#body(req);
      log.info(`收到页面回传 ping: ${JSON.stringify(body).slice(0, 200)}`);
      return { pong: true, at: Date.now() };
    });

    /** 浮层 / 插件 → 宿主的通用事件通道 */
    this.route('POST', '/api/emit', async ({ req }) => {
      const body = await this.#body(req);
      log.info(`页面事件 [${body?.type ?? 'unknown'}] ${JSON.stringify(body).slice(0, 300)}`);
      ctx.emit?.(body);
      return { received: true, at: Date.now() };
    });

    /** 插件私有存储。pluginId 必须是已注册的插件，防路径穿越。 */
    this.route('POST', '/api/plugin/storage', async ({ req }) => {
      const body = await this.#body(req);
      const known = ctx.pluginHost?.plugins?.has?.(body.pluginId);
      if (!known) throw new Error(`未知插件 ${body.pluginId}`);
      return ctx.pluginHost.storage(body.pluginId, body.op, body.key, body.value);
    });

    /** 供 plugin:dev / CLI 通知宿主重扫插件并重注入（load 时会探活 5180 决定 dev/prod 模块源） */
    this.route('POST', '/api/plugins/reload', async () => {
      const r = (await ctx.pluginHost?.reload()) ?? { plugins: 0, errors: [] };
      this.pluginErrors = r.errors ?? [];
      return r;
    });

    /** 请求宿主优雅退出（宿主会先还原全部增强）。延迟一拍，先把响应发出去。 */
    this.route('POST', '/api/shutdown', () => {
      setTimeout(() => ctx.shutdown?.(), 50);
      return { stopping: true };
    });
  }
}
