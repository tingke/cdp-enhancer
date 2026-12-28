import { createLogger } from '../shared/log.js';
import { APP_VERSION, VIEW_ROLE } from '../shared/constants.js';
import { CdpConnection, listPageTargets } from './cdp-client.js';
import { Injector, formatException } from './injector.js';
import { ensureEnhanced, clearPersisted, restoreApp } from './launcher.js';
import platform from './platform/index.js';
import { buildPageRuntime } from './plugin-host.js';
import { cleanupExpression, openPanelExpression } from './payload.js';
import { scanApps, verifyPortOwnership } from './scanner.js';
import { getJson, isPidAlive, originOfUrl, pickMainView, readState, sleep, writeState } from './util.js';

const log = createLogger('session');

const POLL_INTERVAL = 2000;
/** 端口连续不可达多少次就判定会话已死（2s 一次，约 6s 容错） */
const SESSION_MAX_PORT_FAILURES = 3;

/**
 * 自适应轮询节奏（性能优化：稳态开销降到原设计的 1/3，空闲时为零）。
 *  - FAST：会话建立初期 / 刚发生任何变化（贴着用户操作走，与原行为一致）
 *  - SLOW：连续 QUIET_ROUNDS 轮摘要无变化 → 降速；一旦有变化立即回 FAST
 *  - 空闲：所有会话摘除后整个调度心跳停掉，宿主不再产生任何轮询工作
 * 调度用 500ms 心跳 + nextDueAt 判断实现，变速只改一个数字，不反复建/清 interval。
 */
const POLL_FAST_MS = POLL_INTERVAL;
const POLL_SLOW_MS = 6000;
const POLL_QUIET_ROUNDS = 8;
const SCHED_TICK_MS = 500;
/** target 数超过该值时视口探测轮转抽样（每轮只探 1/3，大应用单轮成本可控） */
const PROBE_STAGGER_THRESHOLD = 4;

/**
 * 会话状态的廉价指纹：target 集合 + 角色 + 注入结果 + URL + 端口失败计数。
 * 纯函数导出供单测；宿主轮询据此判断「这一轮有没有变化」（降速/推送都靠它）。
 */
export function sessionDigest(session) {
  const parts = [];
  for (const [id, rec] of session.targets) {
    parts.push(
      `${id.slice(-8)}:${rec.injectedRole}:${rec.lastResult?.ok === true ? 1 : 0}:` +
        `${(rec.target.url ?? '').slice(0, 120)}:${session.portFailures ?? 0}`,
    );
  }
  parts.sort();
  return `${session.app.id}|${session.port}|${parts.join(';')}`;
}

/** 自适应轮询间隔：连续 QUIET_ROUNDS 轮无变化 → SLOW，任何动静回到 FAST */
export function pollDelayMs(quietRounds) {
  return quietRounds >= POLL_QUIET_ROUNDS ? POLL_SLOW_MS : POLL_FAST_MS;
}

/** 探测表达式：视口尺寸 + 可见性 + 窗口焦点。
 * 用于给每个 target 算「谁该拿 main 角色」——不能靠 target 的类型或 URL 猜。
 * hasFocus 用于多个同尺寸窗口打平时裁决「用户正在看哪个」。
 */
const PROBE_EXPRESSION =
  '({ width: window.innerWidth | 0, height: window.innerHeight | 0, visibilityState: document.visibilityState, hasFocus: document.hasFocus() === true })';

/** 探测超时。被节流的隐藏渲染进程会让 Runtime.evaluate 一直不返回，不能拖住整个轮询 */
const PROBE_TIMEOUT_MS = 2500;

/** 判定为「没有可用 UI」的 view 放慢重探：窗口可能要好几秒才建出来 */
const BLANK_REPROBE_MS = 10000;

/** `CDE_PANEL_SCOPE=all` 时退回旧行为：每个 view 都挂面板 */
function panelScopeAll() {
  return (process.env.CDE_PANEL_SCOPE ?? '').toLowerCase() === 'all';
}

/**
 * 「还没有可用 UI 的 view」：既不可见、视口又是 0x0。
 * 窗口最小化时 visibilityState 同样是 hidden，但视口尺寸还在 —— 那种应当照常注入。
 */
export function isBlankView(view) {
  if (!view) return false;
  return view.visibilityState !== 'visible' && (view.width | 0) * (view.height | 0) === 0;
}

/**
 * 多目标会话管理。
 * 端口归属校验通过后，该端口上的所有 page target 都视为属于该应用
 * （Electron 单实例，一个端口对应一个应用）。
 */
export class SessionManager {
  /** 轮询闸门：上一轮 target 同步未结束时置 true，防止退化场景下同步链无限堆叠 */
  #syncBusy = false;
  /** 自适应调度状态：静默轮数 / 已跑轮数 / 下次轮到点时间 */
  #quietRounds = 0;
  #roundNo = 0;
  #nextDueAt = 0;

  constructor({ controlPlane, pluginHost } = {}) {
    this.controlPlane = controlPlane;
    this.pluginHost = pluginHost ?? null;
    this.sessions = new Map(); // appId -> session
    this.lastScan = [];
    this.pollTimer = null;
    /**
     * 会话状态变化回调（控制台推送用）：会话增删、target/角色/注入态摘要变化时触发。
     * 签名 () => void；调用方自己节流。回调异常不影响会话本身。
     */
    this.onChange = null;
    /** 上次未正常退出留下的增强态（启动时对账出来的） */
    this.orphans = [];
    /**
     * 会话建立回调（Electron 外壳用来记「最近使用」）。
     * 签名 (app) => void；控制台 IPC / 控制面 API / CLI 三条路都会经 enhance → attach 走到这里，
     * 所以记在哪一层都不如记在这里准。回调异常不影响会话本身。
     */
    this.onSessionStarted = null;
  }

  /** 状态变化出口：任何订阅者异常都不影响会话链路 */
  #notifyChange() {
    if (typeof this.onChange !== 'function') return;
    try {
      this.onChange();
    } catch (e) {
      log.debug(`onChange 回调抛错: ${e.message}`);
    }
  }

  #notifySessionStarted(app) {
    if (typeof this.onSessionStarted !== 'function') return;
    try {
      this.onSessionStarted(app);
    } catch (e) {
      log.debug(`onSessionStarted 回调抛错: ${e.message}`);
    }
  }

  /**
   * 增强态登记表。
   *
   * 只存在内存里是不够的：宿主崩溃/被强杀后，目标应用会一直带着调试端口跑，
   * 而且没有任何记录能让人知道该还原哪个 —— 端口就这么敞着。
   * 所以每次进入/退出增强态都落盘一份。
   */
  persistRegistry() {
    const state = readState();
    const enhanced = {};
    for (const [appId, s] of this.sessions) {
      // B 类目标本来就有调试端口，不是我们拉起来的，退出时也不需要还原
      if (s.reused) continue;
      enhanced[appId] = {
        name: s.app.name,
        path: s.app.path,
        execPath: s.app.execPath,
        bundleId: s.app.bundleId,
        port: s.port,
        pid: s.pid ?? null,
        startedAt: s.startedAt,
      };
    }
    state.enhanced = enhanced;
    writeState(state);
  }

  /**
   * 启动时对账：清理上次崩溃留下的痕迹。
   * 进程还活着 → 至少把我们的注入摘干净（非破坏性），并留一条明确日志；
   * 进程已死 → 直接丢弃记录。
   */
  async reconcile() {
    const state = readState();
    const prev = state.enhanced ?? {};
    const ids = Object.keys(prev);
    if (!ids.length) return [];

    for (const [appId, rec] of Object.entries(prev)) {
      if (!isPidAlive(rec.pid)) {
        log.info(`[对账] ${rec.name} 已退出，清理残留记录`);
        continue;
      }
      try {
        const list = await listPageTargets(rec.port, getJson);
        if (!list.length) {
          log.warn(`[对账] ${rec.name} 的端口 ${rec.port} 无响应，记录保留待人工处理`);
          this.orphans.push({ ...rec, appId, note: '端口无响应' });
          continue;
        }
        for (const t of list) {
          if (/^devtools:\/\//.test(t.url ?? '')) continue;
          const conn = await CdpConnection.connect(t.webSocketDebuggerUrl, { app: appId });
          try {
            await conn.send('Runtime.evaluate', { expression: cleanupExpression(), returnByValue: true });
          } finally {
            conn.close();
          }
        }
        this.orphans.push({ ...rec, appId, note: '注入已清理，应用仍在增强模式下运行' });
        log.warn(
          `[对账] 发现上次未正常退出的增强：${rec.name}（pid ${rec.pid}，端口 ${rec.port}）。` +
            `注入已清理，应用仍在带调试端口运行 —— 可在控制台还原或手动重启它。`,
        );
      } catch (e) {
        log.warn(`[对账] 处理 ${rec.name} 失败: ${e.message}`);
        this.orphans.push({ ...rec, appId, note: `清理失败: ${e.message}` });
      }
    }

    // 记录保留在 state 里，直到用户显式还原；但内存标记为孤儿，不再当作活会话
    return this.orphans;
  }

  /**
   * 组装某个 target 的注入配置。
   *
   * role 决定这份载荷在页面里的表现：main 渲染浮层 + 全量插件；aux 两者都不做
   * （除非插件声明 scope: "all"）。所以必须按 target 组装，不能全局共用一份。
   */
  getConfig(sessionOrTargetId, maybeTargetId) {
    let session = null;
    let targetId = null;
    if (sessionOrTargetId && typeof sessionOrTargetId === 'object') {
      // (session, targetId) 形态
      session = sessionOrTargetId;
      targetId = maybeTargetId ?? null;
    } else if (typeof sessionOrTargetId === 'string') {
      // 兼容 getConfig(targetId) 与 getConfig(appId)
      targetId = sessionOrTargetId;
      session = this.sessions.get(targetId) ?? this.#sessionOfTarget(targetId);
      if (session && !session.targets.has(targetId)) targetId = null;
    }

    const base = this.controlPlane?.config() ?? {};
    const role = this.#roleOf(session, targetId);
    const app = session?.app ?? null;
    const targetUrl = targetId && session ? session.targets.get(targetId)?.target?.url ?? null : null;
    const pluginsCode = this.pluginHost
      ? buildPageRuntime(this.pluginHost.pagePlugins({ forAux: role === VIEW_ROLE.aux, app, targetUrl }))
      : '';
    return {
      version: base.version ?? APP_VERSION,
      apiBase: base.apiBase ?? '',
      token: base.token ?? '',
      caps: [],
      role,
      pluginsCode,
    };
  }

  #sessionOfTarget(targetId) {
    if (!targetId) return null;
    for (const s of this.sessions.values()) if (s.targets.has(targetId)) return s;
    return null;
  }

  /**
   * 视图角色：
   *  - main  → 注入，渲染浮层 + 全量插件
   *  - aux   → 注入，但不渲染浮层（除非插件声明 scope: "all"）
   *  - skip  → 根本不注入：视口隐藏且 0x0，说明这个 view 还没有可用的 UI
   *            （窗口尚未创建 / 后台辅助渲染进程，实测 Apifox 的 dexie-host 就是这种）
   *
   * 没有会话、没探测过时按 main 处理（宁可多显示一次，也不要什么都不显示）。
   */
  #roleOf(session, targetId) {
    if (!session || !targetId || panelScopeAll()) return VIEW_ROLE.main;
    const rec = session.targets.get(targetId);
    if (!rec) return VIEW_ROLE.main;
    if (rec.view && isBlankView(rec.view)) return VIEW_ROLE.skip;
    if (!rec.view) return VIEW_ROLE.main;
    return session.mainTargetId === targetId ? VIEW_ROLE.main : VIEW_ROLE.aux;
  }

  async scan() {
    this.lastScan = await scanApps();
    return this.lastScan;
  }

  findApp(appId) {
    return this.lastScan.find((a) => a.id === appId || a.path === appId || a.name === appId) ?? null;
  }

  // —— main 侧 live CDP 句柄（契约 SPEC-v4-api §8，F9）——
  //
  // 插件经 ctx.cdp(appId) 拿到的受控句柄。刻意不把 session/rec/conn 本体交出去：
  // 插件只能拿到 target 快照、发命令、订阅事件；断连重试复用 CdpConnection.send
  // 里现成的 tab-inactive 自动激活层（DESIGN §5.5），注入器与插件共用一条连接，
  // 不开第二条 WebSocket 抢域。

  /** 目标快照（数组复制，插件改不动会话内部状态） */
  #targetsSnapshot(session) {
    return [...session.targets.values()].map((rec) => ({
      id: rec.target.id,
      url: rec.target.url ?? '',
      title: rec.target.title ?? '',
      type: 'page',
    }));
  }

  /** target 增减后通知订阅者（onTargets）。回调异常不影响会话本身。 */
  #emitTargets(session) {
    const watchers = session.targetWatchers;
    if (!watchers?.size) return;
    const snap = this.#targetsSnapshot(session);
    for (const cb of [...watchers]) {
      try {
        cb(snap);
      } catch (e) {
        log.warn(`[cdp 句柄] targets 回调抛错: ${e.message}`);
      }
    }
  }

  /**
   * 取某个应用的 CDP 句柄；没有活动会话返回 null。
   * 返回的对象持有 session 的引用但只暴露快照方法，会话摘除后
   * send 会以「连接已关闭」失败，targets() 变成空数组 —— 语义上等同断连。
   */
  getCdpHandle(appId) {
    const session = this.sessions.get(appId);
    if (!session) return null;
    return {
      appId: session.app.id,
      port: session.port,
      targets: () => this.#targetsSnapshot(session),
      attach: (targetId) => this.#cdpAttach(session, targetId),
      onTargets: (cb) => this.#onTargets(session, cb),
    };
  }

  #onTargets(session, cb) {
    if (typeof cb !== 'function') return () => {};
    (session.targetWatchers ??= new Set()).add(cb);
    return () => session.targetWatchers?.delete(cb);
  }

  /**
   * 附着到单个 target。
   * target 已在会话里 → 直接包一层 rec.conn（复用注入器的连接与 inactive 重试层）；
   * 否则按 /json/list 的 webSocketDebuggerUrl 新建一条连接（插件自建，close 时真关）。
   */
  async #cdpAttach(session, targetId) {
    const rec = session.targets.get(targetId);
    if (rec && !rec.conn.closed) return this.#makeTargetHandle(session, targetId, rec.conn, false);

    const list = await getJson(`http://127.0.0.1:${session.port}/json/list`, 3000);
    if (!Array.isArray(list)) throw new Error(`CDP 端口 ${session.port} 不可达`);
    const t = list.find((x) => x.id === targetId && x.webSocketDebuggerUrl);
    if (!t) throw new Error(`target 不存在: ${targetId}`);
    const conn = await CdpConnection.connect(t.webSocketDebuggerUrl, { app: session.app.id, owner: 'plugin' });
    // 插件自建连接记在会话上，会话摘除时统一关闭，避免泄漏
    (session.extraConns ??= new Set()).add(conn);
    conn.on('__closed__', () => session.extraConns?.delete(conn));
    return this.#makeTargetHandle(session, targetId, conn, true);
  }

  /**
   * 包一层 CdpConnection 成 CdpTargetHandle。
   * owned=true（自建连接）close 时真关；复用连接 close 只退订本句柄的监听，
   * 绝不碰注入器还在用的连接。
   */
  #makeTargetHandle(session, targetId, conn, owned) {
    const unsubs = new Set();
    return {
      targetId,
      /** 走 CdpConnection.send（含 tab inactive 自动激活重试，DESIGN §5.5） */
      send: (method, params, timeoutMs = 15000) => conn.send(method, params ?? {}, 0, timeoutMs),
      /** cb(params)；特殊事件 '__closed__' 在连接关闭时触发 */
      on: (method, cb) => {
        if (typeof cb !== 'function') return () => {};
        const un = conn.on(method, cb);
        unsubs.add(un);
        return () => {
          un();
          unsubs.delete(un);
        };
      },
      close: () => {
        for (const un of unsubs) un();
        unsubs.clear();
        if (owned) {
          conn.close();
          session.extraConns?.delete(conn);
        }
      },
    };
  }

  async enhance(appIdOrPath, { forceRelaunch = false } = {}) {
    let app = this.findApp(appIdOrPath);
    if (!app) {
      await this.scan();
      app = this.findApp(appIdOrPath);
    }
    if (!app) throw new Error(`找不到应用 ${appIdOrPath}`);
    if (app.grade === 'C') throw new Error(`${app.name} 不可增强：${app.reason}`);
    if (app.isSelf) throw new Error('不能注入本工具自身');
    if (app.processInfoUnavailable) {
      // 不知道它是否在运行，就无法安全地「先退出再拉起」。
      // 硬来的后果是撞上单实例锁：新进程自杀、端口永不开、用户完全看不懂。
      throw new Error(
        `无法枚举系统进程（ps / pgrep 均不可用），因此不能判断 ${app.name} 是否正在运行。` +
          `为避免重复拉起，本次已中止。`,
      );
    }

    if (this.sessions.has(app.id)) {
      await this.reinject(app.id);
      this.#notifySessionStarted(app);
      return { ok: true, appId: app.id, port: this.sessions.get(app.id).port, already: true };
    }

    const launched = await ensureEnhanced(app, {
      forceRelaunch,
      verifyOwnership: (port, a, opts) => verifyPortOwnership(port, a, { getJson, ...(opts ?? {}) }),
    });
    if (launched.ok === false) throw new Error(launched.reason ?? '拉起失败');

    return this.attach(app, launched.port, {
      reused: !!launched.reused,
      ownership: launched.ownership,
      quitMethod: launched.quit?.method ?? null,
      pid: launched.pid ?? null,
    });
  }

  /** 附着到一个已经开着的调试端口（B 类目标：零重启） */
  async attach(app, port, { reused = false, ownership = null, quitMethod = null, pid = null } = {}) {
    if (this.sessions.has(app.id)) {
      await this.reinject(app.id);
      this.#notifySessionStarted(app);
      return { ok: true, appId: app.id, port, already: true };
    }

    const session = {
      app,
      port,
      reused,
      ownership,
      pid,
      targets: new Map(),
      startedAt: Date.now(),
      lastDigest: null,
    };
    this.sessions.set(app.id, session);
    this.persistRegistry();
    this.#notifySessionStarted(app);
    this.#notifyChange();

    await this.#syncTargets(session);
    this.#startPolling();

    const targets = [...session.targets.values()];
    const injected = targets.filter((t) => t.lastResult?.ok).length;
    let hint = null;
    if (!injected) {
      const detail = targets
        .map((t) => {
          const role = this.#roleOf(session, t.target.id);
          const v = t.view
            ? `${t.view.width}x${t.view.height}${t.view.visibilityState === 'visible' ? '' : '/hidden'}`
            : '未探测';
          const why = t.domainError ? ` 原因=${t.domainError}` : '';
          const url = (t.target.url ?? '(about:blank)').slice(0, 70);
          return `${t.target.id.slice(-8)} [${role}] ${v}${why} ← ${url}`;
        })
        .join('\n      ');
      hint =
        `端口 ${port} 上的 ${targets.length} 个 view 都没注入成功：\n      ${detail}\n` +
        `若上面看不到 http(s) 的主内容页，说明主窗口不在这个端口上（「启动器 + 主进程」结构）—— 这类应用目前无法增强。`;
      log.warn(`[${app.name}] ${hint}`);
    }

    return {
      ok: true,
      appId: app.id,
      name: app.name,
      port,
      reused,
      quitMethod,
      hint,
      targets: targets.map((t) => ({
        id: t.target.id,
        url: t.target.url,
        title: t.target.title,
        role: this.#roleOf(session, t.target.id),
        view: t.view ?? null,
        injected: t.lastResult?.ok ?? null,
        error: t.domainError ?? t.injector.stats.lastError ?? null,
      })),
    };
  }

  async #syncTargets(session) {
    let list;
    try {
      list = await listPageTargets(session.port, getJson);
    } catch (e) {
      await this.#onPortFailure(session, e);
      return false;
    }
    session.portFailures = 0;
    const seen = new Set();

    for (const target of list) {
      if (/^devtools:\/\//.test(target.url ?? '')) continue;
      seen.add(target.id);
      if (session.targets.has(target.id)) {
        const rec = session.targets.get(target.id);
        rec.target = target;
        continue;
      }
      await this.#attachTarget(session, target);
    }

    let removed = false;
    for (const [id, rec] of [...session.targets]) {
      if (seen.has(id)) continue;
      log.debug(`[${session.app.name}] target 已消失: ${id.slice(-8)}`);
      await rec.injector.stop().catch(() => {});
      rec.conn.close();
      session.targets.delete(id);
      if (session.mainTargetId === id) session.mainTargetId = null;
      removed = true;
    }
    if (removed) this.#emitTargets(session);

    // 视图角色可能随着「激活了哪个标签 / 哪个 view 被挂载」变化，每轮同步都重算
    await this.#syncRoles(session);
    this.#syncOrigins();

    // 摘要比对：宿主据此决定「要不要降速 / 要不要通知控制台推送」。
    // 没有这层，稳态下每轮都在白做推送判定，控制台也会被无变化的重复状态刷屏。
    const digest = sessionDigest(session);
    if (digest !== session.lastDigest) {
      session.lastDigest = digest;
      return true;
    }
    return false;
  }

  /**
   * 开启 CDP 域。失败不当致命错误：隐藏的辅助渲染进程会让 Page.enable 一直不返回，
   * 这种 target 先记为「跳过」，之后按慢节奏重试 —— 真活过来了再注入。
   */
  async #ensureDomains(rec) {
    if (rec.domainsReady) return true;
    try {
      await rec.injector.start({ silent: true });
      rec.domainsReady = true;
      rec.domainError = null;
      rec.nextProbeAt = 0;
      return true;
    } catch (e) {
      rec.view = { width: 0, height: 0, visibilityState: '', hasFocus: false };
      rec.injectedRole = VIEW_ROLE.skip;
      // 记下真实原因：没有它，「CDP 域未就绪」只是一句无从下手的话
      rec.domainError = e.message;
      rec.nextProbeAt = Date.now() + BLANK_REPROBE_MS;
      log.debug(`[${rec.target.id.slice(-8)}] CDP 域开启失败: ${e.message}`);
      return false;
    }
  }

  /** 探测单个 target 的视口与可见性；失败按空白处理（不影响别的 target） */
  async #probe(rec) {
    try {
      const r = await rec.injector.evaluate(PROBE_EXPRESSION, { timeoutMs: PROBE_TIMEOUT_MS });
      const v = r?.result?.value;
      if (v && typeof v === 'object') {
        return {
          width: Number(v.width) || 0,
          height: Number(v.height) || 0,
          visibilityState: String(v.visibilityState ?? ''),
          hasFocus: v.hasFocus === true,
        };
      }
    } catch (e) {
      log.debug(`[${rec.target.id.slice(-8)}] 视口探测失败: ${e.message}`);
    }
    return { width: 0, height: 0, visibilityState: '', hasFocus: false };
  }

  /**
   * 重算 main 角色，只重注入「角色与上次注入不一致」的 target。
   *
   * 多 view 应用（标签条 BrowserView、弹层 view、隐藏 view…）如果每个都渲染浮层，
   * 同一窗口里会冒出好几个面板，小的那个还会被 view 边界裁掉半个。
   * 规则：可见性优先、面积次之，最大的那个拿 main，其余 aux。
   * 用 injectedRole 记账而不是「只重注入 prev/next 两个」，这样首个 target 挂上来时
   * 不会白重注入一次，多 view 一起出现时也能一次纠正到位。
   */
  async #syncRoles(session) {
    if (panelScopeAll() || !session.targets.size) return;
    const views = [];
    const now = Date.now();
    // 大应用（target 很多）单轮全量探测会把每轮成本拉成 O(n)：超过阈值后轮转抽样，
    // 每轮只探 1/3，缓存视图最多滞后 3 轮 —— main 归属轻微延迟，总成本恒定。
    const entries = [...session.targets.values()];
    const stagger = entries.length > PROBE_STAGGER_THRESHOLD ? Math.ceil(entries.length / 3) : 1;
    for (let i = 0; i < entries.length; i += 1) {
      const rec = entries[i];
      // 域还没开起来的，慢节奏重试；已知是空白 view 的也放慢重探
      if (!rec.domainsReady) {
        if (now < (rec.nextProbeAt ?? 0)) {
          views.push({ id: rec.target.id, ...rec.view });
          continue;
        }
        if (!(await this.#ensureDomains(rec))) {
          views.push({ id: rec.target.id, ...rec.view });
          continue;
        }
      }
      if ((this.#roundNo + i) % stagger !== 0) {
        views.push({ id: rec.target.id, ...rec.view });
        continue;
      }
      if (!(rec.view && isBlankView(rec.view) && now < (rec.nextProbeAt ?? 0))) {
        rec.view = await this.#probe(rec);
        rec.nextProbeAt = isBlankView(rec.view) ? now + BLANK_REPROBE_MS : 0;
      }
      views.push({ id: rec.target.id, ...rec.view });
    }
    // 主视图只在"有可用 UI"的 view 里挑；全是空白就一个都不选（等它们长出来再说）
    const usable = views.filter((v) => !isBlankView(v));
    const next = usable.length
      ? pickMainView(usable, {
          visibleWeight: VIEW_ROLE.visibleWeight,
          focusedWeight: VIEW_ROLE.focusedWeight,
        })
      : null;
    if (!next) return;

    if (next !== session.mainTargetId) {
      const detail = views
        .map(
          (v) =>
            `${v.id.slice(-8)}:${v.width}x${v.height}${v.visibilityState === 'visible' ? '' : '/hidden'}${v.hasFocus ? '/focus' : ''}`,
        )
        .join(' ');
      log.info(
        `[${session.app.name}] 主视图 ${next.slice(-8)}（原 ${session.mainTargetId ? session.mainTargetId.slice(-8) : '无'}）· ${detail}`,
      );
      session.mainTargetId = next;
    }

    for (const [id, rec] of session.targets) {
      const want = this.#roleOf(session, id);
      if (rec.injectedRole === want) continue;
      if (want === VIEW_ROLE.skip) {
        // 曾经注入过、现在没有可用 UI 了（窗口被销毁后又换了一个 view）：把残留摘掉
        if (rec.injectedRole && rec.injectedRole !== VIEW_ROLE.skip) {
          await rec.injector.cleanup().catch(() => {});
        }
        rec.injectedRole = VIEW_ROLE.skip;
        continue;
      }
      const r = await rec.injector.inject('role').catch((e) => ({ ok: false, error: e.message }));
      rec.lastResult = r;
      if (r?.ok) rec.injectedRole = want;
    }
  }

  /**
   * 页面源白名单对账：注入过哪个源就登记哪个源，摘掉的自动撤销。
   *
   * 不做这件事的后果很具体：`https://js.design` 这类页面源不在静态白名单里，
   * 浏览器拿不到 CORS 头，浮层上会直接显示 **Failed to fetch**、
   * 「已附着页面 0 个」——面板挂得上但完全是死的。
   */
  #syncOrigins() {
    if (!this.controlPlane?.allowOrigin) return;
    const needed = new Set();
    for (const session of this.sessions.values()) {
      for (const rec of session.targets.values()) {
        const origin = originOfUrl(rec.target.url);
        if (origin) needed.add(origin);
      }
    }
    for (const origin of needed) this.controlPlane.allowOrigin(origin);
    for (const origin of [...(this.controlPlane.allowOrigins ?? [])]) {
      if (!needed.has(origin)) this.controlPlane.revokeOrigin(origin);
    }
  }

  /**
   * 端口连续不可达 → 会话已经死了，必须主动摘掉。
   *
   * 不做这件事的后果是「僵死会话」：目标应用退出后，会话仍挂在列表里，
   * 用户再点「以增强模式打开」会走到 already 分支直接返回，什么都没发生，
   * 而且端口占用记录也不会释放。实测就是这么卡住的。
   */
  async #onPortFailure(session, err) {
    session.portFailures = (session.portFailures ?? 0) + 1;
    const pidDead = session.pid ? !isPidAlive(session.pid) : false;

    if (session.portFailures < SESSION_MAX_PORT_FAILURES && !pidDead) {
      log.debug(`[${session.app.name}] 端口 ${session.port} 暂不可达（第 ${session.portFailures} 次）: ${err.message}`);
      return;
    }

    log.warn(
      `[${session.app.name}] 端口 ${session.port} 已不可达${pidDead ? '且进程已退出' : ''}，会话移除`,
    );
    for (const conn of session.extraConns ?? []) conn.close();
    session.extraConns?.clear();
    for (const [, rec] of session.targets) {
      await rec.injector.stop().catch(() => {});
      rec.conn.close();
    }
    session.targets.clear();
    this.#emitTargets(session);
    this.sessions.delete(session.app.id);
    // 释放端口占用记录，下次增强会重新分配
    try {
      clearPersisted(session.app);
    } catch {
      /* 忽略 */
    }
    this.persistRegistry();
    this.#syncOrigins();
    this.#notifyChange();
  }

  async #attachTarget(session, target) {
    try {
      const conn = await CdpConnection.connect(target.webSocketDebuggerUrl, { app: session.app.id });
      const injector = new Injector({
        conn,
        target,
        app: session.app,
        getConfig: () => this.getConfig(session, target.id),
        canInject: () => this.#roleOf(session, target.id) !== VIEW_ROLE.skip,
      });
      const rec = { conn, injector, target, lastResult: null, view: null, injectedRole: null, domainsReady: false, domainError: null, nextProbeAt: 0 };
      session.targets.set(target.id, rec);
      this.#emitTargets(session);

      conn.on('__closed__', () => {
        if (session.targets.get(target.id) === rec) {
          session.targets.delete(target.id);
          if (session.mainTargetId === target.id) session.mainTargetId = null;
        }
      });

      // 页面源要在首次注入**之前**进白名单：注入后页面立刻就会 fetch 控制面
      const origin = originOfUrl(target.url);
      if (origin) this.controlPlane?.allowOrigin?.(origin);

      // 先只建立域与监听，不出手注入 —— 先探视口，再决定这个 view 值不值得注入
      if (!(await this.#ensureDomains(rec))) {
        log.warn(
          `[${session.app.name}] target ${target.id.slice(-8)} 的 CDP 域未就绪，本轮不注入` +
            ` · 原因: ${rec.domainError ?? '未知'} · ${(target.url ?? '(about:blank)').slice(0, 80)}`,
        );
        return;
      }
      rec.view = await this.#probe(rec);
      await this.#syncRoles(session);
      this.#syncOrigins();
      log.info(
        `[${session.app.name}] 已附着 ${(target.url ?? '(about:blank)').slice(0, 90)}` +
          ` · 视口 ${rec.view.width}x${rec.view.height}${rec.view.visibilityState === 'visible' ? '' : '/hidden'}` +
          `${rec.view.hasFocus ? '/focus' : ''}` +
          ` · 角色 ${this.#roleOf(session, target.id)}`,
      );
    } catch (e) {
      // 半途失败必须把 rec 摘掉：留着会进主视图候选、还会每轮轮询重试
      const rec = session.targets.get(target.id);
      if (rec) {
        await rec.injector.stop().catch(() => {});
        rec.conn.close();
        session.targets.delete(target.id);
        if (session.mainTargetId === target.id) session.mainTargetId = null;
        this.#emitTargets(session);
      }
      log.error(`[${session.app.name}] 附着失败 ${target.id.slice(-8)}: ${e.message}`);
    }
  }

  #startPolling() {
    if (this.pollTimer) return;
    this.#quietRounds = 0;
    this.#roundNo = 0;
    this.#nextDueAt = 0; // 立即跑第一轮
    this.pollTimer = setInterval(() => this.#schedTick(), SCHED_TICK_MS);
    this.pollTimer.unref?.();
  }

  #stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  /** 调度心跳：到点才跑一轮；静默多轮自动降速，空闲（无会话）时整体停掉 */
  #schedTick() {
    if (this.#syncBusy) {
      // 上一轮没跑完：跳过本轮。挂机数小时后一旦出现「半死 target」（每个 CDP 调用
      // 都要等超时），不设闸门会让同步链无限堆叠、负载滚雪球——这正是「挂一段时间后
      // CPU 飙高」最典型的形态。退化时负载恒定为一轮，恢复后自动继续。
      return;
    }
    const now = Date.now();
    if (now < this.#nextDueAt) return;

    if (!this.sessions.size) {
      // 最后一个会话摘除后：调度心跳整个停掉，宿主空闲时零轮询开销。
      // 下次 attach 会重新 #startPolling。
      this.#stopPolling();
      return;
    }

    const interval = this.#quietRounds >= POLL_QUIET_ROUNDS ? POLL_SLOW_MS : POLL_FAST_MS;
    this.#nextDueAt = now + interval;
    this.#roundNo += 1;

    this.#syncBusy = true;
    const jobs = [];
    let anyChange = false;
    for (const session of this.sessions.values()) {
      jobs.push(
        this.#syncTargets(session)
          .then((changed) => {
            if (changed) anyChange = true;
          })
          .catch((e) => {
            anyChange = true; // 失败也当「有动静」：回快节奏重试
            log.error('同步 target 失败:', e.message);
          }),
      );
    }
    Promise.all(jobs)
      .then(() => {
        if (anyChange) {
          this.#quietRounds = 0;
          this.#notifyChange();
        } else {
          this.#quietRounds += 1;
        }
      })
      .catch(() => {})
      .finally(() => {
        this.#syncBusy = false;
      });
  }

  /**
   * 偏好变化 → 直接推给每个活动 target 的浮层（事件驱动，替代页面 3s 盲轮询）。
   * fire-and-forget：页面隐藏/节流时 evaluate 可能慢，2s 超时 + 吞错，
   * 没送达的实例靠浮层自己的兜底轮询（10s）最终收敛。
   */
  broadcastPrefs(prefs) {
    const expr =
      '(function(){try{var w=window.__CDE_WIDGET__;' +
      `return w&&typeof w.receiveRemote==='function'?!!w.receiveRemote(${JSON.stringify(prefs)}):false` +
      '}catch(e){return false}})()';
    for (const session of this.sessions.values()) {
      for (const rec of session.targets.values()) {
        if (rec.injectedRole === VIEW_ROLE.skip) continue;
        rec.injector.evaluate(expr, { timeoutMs: 2000 }).catch(() => {});
      }
    }
  }

  /** 插件目录变更 → 重新组装载荷 → 全部会话重注入（热重载） */
  enableHotReload() {
    if (!this.pluginHost) return;
    this.pluginHost.watch(() => {
      for (const appId of this.sessions.keys()) {
        this.reinject(appId).catch((e) => log.error(`热重载注入 ${appId} 失败:`, e.message));
      }
    });
  }

  async reinject(appId, targetId) {
    const session = this.sessions.get(appId);
    if (!session) throw new Error(`${appId} 没有活动会话`);
    // 自愈：宿主睡眠恢复 / 应用内部重建窗口后，旧 WebSocket 可能已悄悄断掉。
    // 直接在死连接上 inject 必然失败（inject 只返回 closed:true，没有原因），
    // 所以先把断连的 target 摘掉、按 /json/list 重附，再统一注入。
    await this.#reattachBroken(session, targetId);
    let results = await this.#injectAll(session, targetId);
    // 一条都注不了（target 全没了：窗口被销毁又重建、应用刚重启）→ 重拉一次端口再试
    if (!results.length) {
      await this.#syncTargets(session);
      results = await this.#injectAll(session, targetId);
    }
    const firstError = results.map((r) => r.error).find(Boolean) ?? null;
    return { ok: results.length > 0 && results.every((r) => r.ok), results, error: firstError };
  }

  /** 摘掉连接已断的 target 并重附（保持会话与其余 target 不动） */
  async #reattachBroken(session, targetId) {
    const broken = [...session.targets.entries()]
      .filter(([id, rec]) => (!targetId || id === targetId) && rec.conn.closed)
      .map(([id]) => id);
    if (!broken.length) return;
    for (const id of broken) {
      const rec = session.targets.get(id);
      if (!rec) continue;
      await rec.injector.stop().catch(() => {});
      rec.conn.close();
      session.targets.delete(id);
      if (session.mainTargetId === id) session.mainTargetId = null;
    }
    this.#emitTargets(session);
    log.info(`[${session.app.name}] 重注入前发现 ${broken.length} 个断连 target，已重附`);
    await this.#syncTargets(session);
  }

  /** 对（可选指定的）全部 target 注入一轮，返回逐 target 结果 */
  async #injectAll(session, targetId) {
    const results = [];
    for (const [id, rec] of session.targets) {
      if (targetId && id !== targetId) continue;
      const r = await rec.injector.inject('manual');
      rec.lastResult = r;
      if (r?.ok) rec.injectedRole = this.#roleOf(session, id);
      results.push({ targetId: id, ok: r?.ok === true, closed: !!r?.closed, skipped: !!r?.skipped, error: r?.error ?? null });
    }
    return results;
  }

  /**
   * 「打开面板」：把目标应用带到前台，并在主视图里展开功能面板。
   * 面板活在被注入页面的隔离世界（__CDE_UI__.open），应用不在前台时用户看不到，
   * 所以先 activate 再 evaluate。激活失败不致命 —— 面板照样展开。
   */
  async openPanel(appId) {
    const session = this.sessions.get(appId);
    if (!session) throw new Error(`${appId} 没有活动会话`);
    if (!session.targets.size) await this.#syncTargets(session);
    const id = session.mainTargetId ?? [...session.targets.keys()][0] ?? null;
    if (!id) return { ok: false, error: '端口上没有可注入的页面（应用可能没开窗口）' };
    try {
      await platform.activateApp(session.app);
    } catch {
      /* 激活尽力而为 */
    }
    const rec = session.targets.get(id);
    try {
      const r = await rec.injector.evaluate(openPanelExpression(), { timeoutMs: 5000 });
      if (r?.exceptionDetails) {
        return { ok: false, targetId: id, error: `面板展开失败: ${formatException(r.exceptionDetails)}` };
      }
      const opened = r?.result?.value === true;
      return opened
        ? { ok: true, targetId: id }
        : { ok: false, targetId: id, error: '页面里没有功能注册表（浮层可能未注入成功，先试「重新注入」）' };
    } catch (e) {
      return { ok: false, targetId: id, error: e.message };
    }
  }

  async evaluate(appId, targetId, expression, opts = {}) {
    const session = this.sessions.get(appId);
    if (!session) throw new Error(`${appId} 没有活动会话`);
    const rec = targetId ? session.targets.get(targetId) : [...session.targets.values()][0];
    if (!rec) throw new Error('没有可用 target');
    const r = await rec.injector.evaluate(expression, opts);
    if (r?.exceptionDetails) {
      throw new Error(`页面异常: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'unknown'}`);
    }
    return { value: r?.result?.value ?? null };
  }

  /**
   * 会话内 app 元数据（控制面 /api/plugins 按 appId 过滤插件 match 用）；无会话返回 null。
   * 只暴露 match 需要的字段，不外借 session 本体。
   */
  appMeta(appId) {
    const s = this.sessions.get(appId);
    if (!s) return null;
    return { bundleId: s.app.bundleId ?? '', name: s.app.name ?? '' };
  }

  /** target → { bundleId, name, url }（比 appId 更准：host 维度的 match 依赖页面 URL） */
  targetMeta(targetId) {
    const session = this.#sessionOfTarget(targetId);
    const rec = session?.targets.get(targetId);
    if (!session || !rec) return null;
    return { bundleId: session.app.bundleId ?? '', name: session.app.name ?? '', url: rec.target.url ?? '' };
  }

  status() {
    return {
      sessions: [...this.sessions.values()].map((s) => ({
        appId: s.app.id,
        name: s.app.name,
        port: s.port,
        reused: s.reused,
        kernel: s.app.kernel,
        electron: s.app.electron,
        chromium: s.app.chromium,
        startedAt: s.startedAt,
        plugins: this.pluginHost
          ? [...this.pluginHost.plugins.values()].map((p) => ({
              id: p.id,
              name: p.name,
              caps: p.caps,
              world: p.world,
              enabled: p.enabled !== false,
            }))
          : [],
        targets: [...s.targets.values()].map((t) => ({
          id: t.target.id,
          url: t.target.url,
          title: t.target.title,
          role: this.#roleOf(s, t.target.id),
          view: t.view ?? null,
          injected: t.lastResult?.ok ?? null,
          error: t.domainError ?? t.injector.stats.lastError,
          attempts: t.injector.stats.attempts,
        })),
      })),
      // 上次崩溃遗留、已被清理注入但仍带着调试端口在跑的应用
      orphans: this.orphans,
    };
  }

  async restore(appId) {
    const session = this.sessions.get(appId);
    if (!session) {
      // 可能是上次崩溃留下的孤儿：进程还在，只是没有活动会话
      const orphan = this.orphans.find((o) => o.appId === appId);
      if (!orphan) throw new Error(`${appId} 没有活动会话`);
      // 孤儿没有活动会话，只有上次崩溃时记下的 pid。
      // 必须把 pid/running 带上，否则 quitApp 会跳过退出步骤直接再 spawn 一个实例，
      // 撞上单实例锁 —— 表现是「点了还原但什么都没发生」。
      const fake = {
        id: appId,
        name: orphan.name,
        path: orphan.path,
        execPath: orphan.execPath,
        bundleId: orphan.bundleId,
        pid: orphan.pid,
        running: true,
      };
      const result = await restoreApp(fake);
      this.orphans = this.orphans.filter((o) => o.appId !== appId);
      const st = readState();
      if (st.enhanced?.[appId]) {
        delete st.enhanced[appId];
        writeState(st);
      }
      return { ok: true, appId, orphan: true, ...result };
    }
    for (const [, rec] of session.targets) {
      await rec.injector.cleanup().catch(() => {});
      await rec.injector.stop().catch(() => {});
      rec.conn.close();
    }
    for (const conn of session.extraConns ?? []) conn.close();
    session.extraConns?.clear();
    session.targets.clear();
    this.#emitTargets(session);
    this.sessions.delete(appId);
    this.persistRegistry();
    this.#syncOrigins();
    this.#notifyChange();

    // B 类目标（别人已经开着的调试端口）不是我们拉起来的，
    // 还原只需要把注入摘干净 —— 绝不能顺手把它重启掉，那会毁掉用户自己的调试会话。
    if (session.reused) {
      log.info(`${session.app.name} 为复用型会话，仅清理注入，不重启应用`);
      return { ok: true, appId, injectionCleaned: true, relaunched: false };
    }

    const result = await restoreApp(session.app);
    return { ok: true, appId, ...result };
  }

  /** 退出时逐个还原（或只清理注入、保留进程） */
  async restoreAll({ relaunch = false } = {}) {
    for (const appId of [...this.sessions.keys()]) {
      try {
        if (relaunch) await this.restore(appId);
        else {
          const session = this.sessions.get(appId);
          for (const [, rec] of session.targets) {
            await rec.injector.cleanup().catch(() => {});
            rec.conn.close();
          }
          for (const conn of session.extraConns ?? []) conn.close();
          session.extraConns?.clear();
          this.sessions.delete(appId);
        }
      } catch (e) {
        log.error(`还原 ${appId} 失败: ${e.message}`);
      }
    }
    this.persistRegistry();
    this.#syncOrigins();
    this.#notifyChange();

    // relaunch 语义下，上次崩溃遗留的孤儿也要一并还原，否则端口会一直敞着
    if (relaunch) {
      for (const orphan of [...this.orphans]) {
        try {
          await this.restore(orphan.appId);
        } catch (e) {
          log.error(`还原孤儿 ${orphan.appId} 失败: ${e.message}`);
        }
      }
    }

    this.#stopPolling();
  }

  async waitIdle(ms) {
    await sleep(ms);
  }
}
