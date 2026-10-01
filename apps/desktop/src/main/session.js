import { createLogger } from '../shared/log.js';
import { APP_VERSION, VIEW_ROLE } from '../shared/constants.js';
import { CdpConnection, listPageTargets } from './cdp-client.js';
import { Injector } from './injector.js';
import { ensureEnhanced, clearPersisted, restoreApp } from './launcher.js';
import { buildPageRuntime } from './plugin-host.js';
import { cleanupExpression } from './payload.js';
import { scanApps, verifyPortOwnership } from './scanner.js';
import { getJson, isPidAlive, originOfUrl, pickMainView, readState, sleep, writeState } from './util.js';

const log = createLogger('session');

const POLL_INTERVAL = 2000;
/** 端口连续不可达多少次就判定会话已死（2s 一次，约 6s 容错） */
const SESSION_MAX_PORT_FAILURES = 3;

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
  constructor({ controlPlane, pluginHost } = {}) {
    this.controlPlane = controlPlane;
    this.pluginHost = pluginHost ?? null;
    this.sessions = new Map(); // appId -> session
    this.lastScan = [];
    this.pollTimer = null;
    /** 上次未正常退出留下的增强态（启动时对账出来的） */
    this.orphans = [];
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
    };
    this.sessions.set(app.id, session);
    this.persistRegistry();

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
      return;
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

    for (const [id, rec] of [...session.targets]) {
      if (seen.has(id)) continue;
      log.debug(`[${session.app.name}] target 已消失: ${id.slice(-8)}`);
      await rec.injector.stop().catch(() => {});
      rec.conn.close();
      session.targets.delete(id);
      if (session.mainTargetId === id) session.mainTargetId = null;
    }

    // 视图角色可能随着「激活了哪个标签 / 哪个 view 被挂载」变化，每轮同步都重算
    await this.#syncRoles(session);
    this.#syncOrigins();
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
    for (const rec of session.targets.values()) {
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
    for (const [, rec] of session.targets) {
      await rec.injector.stop().catch(() => {});
      rec.conn.close();
    }
    session.targets.clear();
    this.sessions.delete(session.app.id);
    // 释放端口占用记录，下次增强会重新分配
    try {
      clearPersisted(session.app);
    } catch {
      /* 忽略 */
    }
    this.persistRegistry();
    this.#syncOrigins();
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
      }
      log.error(`[${session.app.name}] 附着失败 ${target.id.slice(-8)}: ${e.message}`);
    }
  }

  #startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      for (const session of this.sessions.values()) {
        this.#syncTargets(session).catch((e) => log.error('同步 target 失败:', e.message));
      }
    }, POLL_INTERVAL);
    this.pollTimer.unref?.();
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
    const results = [];
    for (const [id, rec] of session.targets) {
      if (targetId && id !== targetId) continue;
      const r = await rec.injector.inject('manual');
      rec.lastResult = r;
      if (r?.ok) rec.injectedRole = this.#roleOf(session, id);
      results.push({ targetId: id, ...r });
    }
    return { ok: results.every((r) => r.ok), results };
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
    session.targets.clear();
    this.sessions.delete(appId);
    this.persistRegistry();
    this.#syncOrigins();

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
          this.sessions.delete(appId);
        }
      } catch (e) {
        log.error(`还原 ${appId} 失败: ${e.message}`);
      }
    }
    this.persistRegistry();
    this.#syncOrigins();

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

    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  async waitIdle(ms) {
    await sleep(ms);
  }
}
