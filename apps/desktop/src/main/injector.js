import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../shared/log.js';
import { INJECT_RETRY, OVERLAY, TIMEOUT } from '../shared/constants.js';
import { appSupportDir, sleep } from './util.js';
import { buildPayload, cleanupExpression, verifyExpression } from './payload.js';

const log = createLogger('injector');

const CONTEXT_GONE_RE = /Cannot find context|Execution context was destroyed|context with specified id/i;

/**
 * 单个 target 的注入器。
 *
 * 三条来自 WorkDaddy 实战的硬约束：
 *  1. 不用 addScriptToEvaluateOnNewDocument —— 它跨进程重启累积旧版本，
 *     旧注册先执行并占住幂等守卫，导致新代码永远进不来。
 *  2. Runtime.evaluate 的页面异常不产生 protocol error，必须显式检查 exceptionDetails。
 *  3. 刷新后重挂由 Page.loadEventFired 承担。
 */
export class Injector {
  constructor({ conn, target, app, getConfig, world = 'isolated', canInject = null }) {
    this.conn = conn;
    this.target = target;
    this.app = app;
    this.getConfig = getConfig;
    this.world = world;
    /**
     * 宿主侧的注入闸门。返回 false 时本次注入直接跳过 ——
     * 用于「视口隐藏且 0x0」的 view（窗口还没建出来、或后台辅助渲染进程），
     * 对它们注入只会得到 Runtime.evaluate 超时，白等 15 秒还刷一屏错误。
     */
    this.canInject = canInject;

    this.ctxId = null;
    this.frameId = null;
    this.lastInjectAt = 0;
    this.injecting = false;
    this.reseeding = false;
    this.cspReloaded = false;
    this.off = [];
    this.stats = { attempts: 0, success: 0, failures: 0, lastError: null };
  }

  /**
   * `silent: true` 只建立域与监听，不做注入 —— 让宿主先探测视口、
   * 决定这个 view 该拿什么角色，再决定要不要注入。
   */
  async start({ silent = false } = {}) {
    // Page 域负责「导航事件 → 自动重挂」与隔离世界。个别 Electron 辅助 view 会
    // 直接拒绝 Page.enable（协议错误，而不是超时）。这种 view 仍然能用 Runtime 注入
    // （隔离世界建不出来就退回主世界），所以降级为「尽力而为」，而不是整个 target 报废。
    try {
      await this.conn.send('Page.enable', {}, 0, TIMEOUT.domainEnable);
    } catch (e) {
      log.warn(
        `[${this.app.name}] Page.enable 失败，降级为仅 Runtime 注入（导航后不会自动重挂）: ${e.message}`,
      );
    }
    // 绕过页面 CSP。不绕的后果很具体：Trae（vscode workbench）的 CSP 是
    // `connect-src 'self' solo-remote-file: https: ws:`，不含 http://127.0.0.1:*，
    // 浮层到控制面的所有 fetch 在文档 CSP 层就被拒（Failed to fetch），
    // 面板显示「连接不上」—— 服务端 Origin 白名单根本轮不到出场。
    // 这是 DevTools「bypass CSP」同款机制，per-CDP-session 生效：我们的连接
    // 断开自动恢复原 CSP，只影响被增强会话，不改变应用自身的持久状态。
    try {
      await this.conn.send('Page.setBypassCSP', { enabled: true }, 0, TIMEOUT.domainEnable);
    } catch (e) {
      // 旧内核没有该方法或拒绝执行：页面若没有拦 127.0.0.1 的 CSP 仍能正常工作
      log.debug(`[${this.app.name}] setBypassCSP 不可用（页面 CSP 可能拦上行）: ${e.message}`);
    }
    await this.conn.send('Runtime.enable', {}, 0, TIMEOUT.domainEnable);
    try {
      const tree = await this.conn.send('Page.getFrameTree', {}, 0, TIMEOUT.domainEnable);
      this.frameId = tree?.frameTree?.frame?.id ?? null;
    } catch (e) {
      log.debug('获取 frameTree 失败:', e.message);
    }

    this.off.push(
      this.conn.on('Page.loadEventFired', () => {
        log.debug(`[${this.app.name}] loadEventFired → 重新注入`);
        this.ctxId = null; // 导航后 isolated world 被销毁
        this.inject('page-load');
      }),
    );

    this.off.push(
      this.conn.on('Page.frameNavigated', (p) => {
        if (!p.frame?.parentId) this.ctxId = null;
      }),
    );

    this.off.push(
      this.conn.on('Runtime.exceptionThrown', (p) => {
        const d = p.exceptionDetails ?? {};
        const desc = `${d.text ?? ''} ${d.exception?.description ?? ''}`.trim();
        // Runtime.enable 会把**页面自身**的未捕获异常一并报上来（Electron 应用在
        // ipcRenderer 回调里自带的历史 bug 尤其多，例如即时设计的
        // "Cannot convert undefined or null to object"）。把它们当 ERROR 打会刷屏，
        // 还会把排查引向错误方向。载荷的同步异常由 evaluate 的 exceptionDetails 捕获；
        // 能走到这里的「我们引起」的异常只可能是载荷注册的异步监听器 → 只认这些。
        if (/cde|cdp-enhancer/i.test(desc)) {
          log.error(`[${this.app.name}] 载荷异步异常: ${desc.slice(0, 500)}`);
        } else {
          log.debug(`[${this.app.name}] 页面自身异常（非注入引起）: ${desc.slice(0, 300)}`);
        }
      }),
    );

    this.off.push(
      this.conn.on('Runtime.consoleAPICalled', (p) => {
        if (p.type !== 'error') return;
        const text = (p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (text.includes('cde')) log.warn(`[${this.app.name}] console.error: ${text.slice(0, 300)}`);
      }),
    );

    if (!silent) await this.inject('connect');
  }

  async stop() {
    for (const off of this.off) off();
    this.off = [];
  }

  /** 在隔离世界（或主世界）执行表达式，自动处理上下文失效 */
  async evaluate(expression, { returnByValue = true, awaitPromise = false, timeoutMs = 15000 } = {}) {
    const base = { expression, returnByValue, awaitPromise, userGesture: true };
    if (this.world === 'isolated') {
      if (!this.ctxId) await this.#createWorld();
      try {
        return await this.conn.send('Runtime.evaluate', { ...base, contextId: this.ctxId }, 0, timeoutMs);
      } catch (e) {
        if (CONTEXT_GONE_RE.test(e.message)) {
          this.ctxId = null;
          await this.#createWorld();
          return this.conn.send('Runtime.evaluate', { ...base, contextId: this.ctxId }, 0, timeoutMs);
        }
        throw e;
      }
    }
    return this.conn.send('Runtime.evaluate', base, 0, timeoutMs);
  }

  /**
   * CSP 自愈探测（v2.2.3，C.2.2）。
   *
   * `Page.setBypassCSP` 只对「开启之后提交」的文档生效——宿主 reuse 一个早就
   * 打开的应用（如 Trae 的 workbench 已运行一整天）时，start() 里那次设置
   * 对当前文档静默无效：协议调用返回成功，但文档 CSP 照样拦掉浮层所有
   * fetch（Failed to fetch，C.2.1 症状复发）。
   *
   * 探测：主世界直接 fetch 控制面，被拒（含 CSP / 网络层拒绝）就 reload
   * 一次，让文档在 bypass 开启的状态下重新 commit；loadEventFired 会自动
   * 重注入。reload 对用户等价于应用内刷新一次窗口，每次连接至多一次。
   */
  async #ensureCspBypass() {
    this.cspReloaded = true; // 无论结果如何，本次连接不再探测，杜绝 reload 循环
    const cfg = this.getConfig();
    if (!cfg?.apiBase) return;
    const probe = `fetch(${JSON.stringify(`${cfg.apiBase}/api/status`)}, {mode:'cors', cache:'no-store'})`
      + `.then(r => 'ok:' + r.status, e => Promise.reject(new Error(e.message)))`;
    try {
      const r = await this.conn.send(
        'Runtime.evaluate',
        { expression: probe, awaitPromise: true, returnByValue: true },
        0,
        TIMEOUT.domainEnable,
      );
      if (!r?.exceptionDetails) return; // 上行通（含 401/403 等 HTTP 响应），不用动
    } catch {
      return; // evaluate 本身失败（target 半死等）不 reload，交给注入重试链路
    }
    log.warn(
      `[${this.app.name}] 文档 CSP 拦截上行且 bypass 对已提交文档无效 → reload 一次使其生效`,
    );
    try {
      await this.conn.send('Page.reload', {}, 0, TIMEOUT.domainEnable);
    } catch (e) {
      log.warn(`[${this.app.name}] CSP 自愈 reload 失败: ${e.message}`);
    }
  }

  async #createWorld() {    try {
      const r = await this.conn.send('Page.createIsolatedWorld', {
        frameId: this.frameId ?? undefined,
        worldName: OVERLAY.worldName,
        grantUniveralAccess: true,
      });
      this.ctxId = r?.executionContextId ?? null;
      if (!this.ctxId) throw new Error('未返回 executionContextId');
    } catch (e) {
      log.warn(`隔离世界创建失败，退回主世界: ${e.message}`);
      this.world = 'main';
      this.ctxId = null;
    }
  }

  /**
   * 注入。source: manual（用户/launcher 显式触发）与 role（视图角色翻转）
   * 永不节流；connect | page-load | reseed | <source>-retry 走节流。
   */
  async inject(source = 'manual', generation = 0) {
    if (this.conn.closed) return { ok: false, closed: true };
    // 宿主说不该注入（隐藏且 0x0 的 view）→ 直接跳过，连试都不试
    if (this.canInject && !this.canInject()) {
      log.debug(`[${this.app.name}] target=${this.target.id.slice(-8)} 当前角色不需要注入，跳过`);
      return { ok: false, skipped: true };
    }
    const isManual = source === 'manual' || source === 'role';
    const now = Date.now();

    if (!isManual && now - this.lastInjectAt < INJECT_RETRY.throttleWindow) {
      if (!this.reseeding) {
        this.reseeding = true;
        // 被节流吞掉的自动注入必须补种：WorkDaddy 的线上事故就是
        // 唯一次注入机会被节流跳过，而页面又不再触发 → 按钮消失且不自愈。
        setTimeout(() => {
          this.reseeding = false;
          this.inject(source, generation);
        }, INJECT_RETRY.throttleReseedDelay).unref?.();
      }
      log.debug(`[${this.app.name}] 注入被节流（${source}），已安排补种`);
      return { ok: false, throttled: true };
    }
    this.lastInjectAt = now;

    if (this.injecting) return { ok: false, busy: true };
    this.injecting = true;

    // CSP 自愈：reuse 场景下 setBypassCSP 对早已提交的旧文档无效（C.2.2），
    // 探测到上行被拦就 reload 一次让文档在 bypass 下重新 commit。每次连接最多一次。
    if (!this.cspReloaded && source !== 'page-load' && generation === 0) {
      await this.#ensureCspBypass();
    }

    const schedule = isManual ? INJECT_RETRY.manual : INJECT_RETRY.auto;
    const cfg = this.getConfig();
    const payload = buildPayload({ ...cfg, targetId: this.target.id, appId: this.app.id });

    try {
      const result = await this.#attempt(schedule, payload, source);
      if (result.ok) {
        this.stats.success += 1;
        return result;
      }
      this.stats.failures += 1;
      this.stats.lastError = result.error ?? null;

      // 只补一次，用 generation 计数而不是往 source 上拼后缀
      // （拼后缀会让字符串无限增长，且 endsWith 判断失效）
      if (generation < 1) {
        setTimeout(() => this.inject(source, generation + 1), INJECT_RETRY.reseedDelay).unref?.();
      } else {
        await this.#writeDiagnostic(source, result);
      }
      return result;
    } finally {
      this.injecting = false;
    }
  }

  async #attempt(schedule, payload, source) {
    let lastError = null;
    let delay = schedule.firstDelay;

    for (let i = 0; i < schedule.tries; i += 1) {
      this.stats.attempts += 1;
      await sleep(i === 0 ? 0 : delay);
      delay = schedule.nextDelay;

      try {
        const cleaned = await this.evaluate(cleanupExpression());
        if (cleaned?.exceptionDetails) {
          lastError = `清理阶段异常: ${formatException(cleaned.exceptionDetails)}`;
          continue;
        }

        const injected = await this.evaluate(payload);
        // 页面内抛异常不会变成 protocol error，必须显式检查
        if (injected?.exceptionDetails) {
          lastError = `载荷执行异常: ${formatException(injected.exceptionDetails)}`;
          continue;
        }

        const verified = await this.evaluate(verifyExpression());
        const v = verified?.result?.value ?? {};
        if (v.root && v.widget) {
          log.info(`[${this.app.name}] 注入成功（${source}，第 ${i + 1} 次）· target=${this.target.id.slice(-8)}`);
          return { ok: true, version: v.version, attempts: i + 1 };
        }
        lastError = `回读校验未通过: ${JSON.stringify(v)}`;
      } catch (e) {
        lastError = `CDP 错误: ${e.message}`;
      }
    }

    log.error(`[${this.app.name}] 注入失败（${source}）: ${lastError}`);
    return { ok: false, error: lastError };
  }

  async #writeDiagnostic(source, result) {
    try {
      const dir = path.join(appSupportDir(), 'diagnostics');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${Date.now()}-${this.app.id.replace(/[^\w.-]/g, '_')}.json`);
      fs.writeFileSync(
        file,
        JSON.stringify(
          {
            at: new Date().toISOString(),
            app: { id: this.app.id, name: this.app.name, path: this.app.path },
            target: { id: this.target.id, url: this.target.url, title: this.target.title },
            source,
            error: result.error,
            world: this.world,
            frameId: this.frameId,
          },
          null,
          2,
        ),
      );
      log.warn(`已写入诊断快照: ${file}`);
    } catch (e) {
      log.error('写诊断快照失败:', e.message);
    }
  }

  /** 卸载：清理 DOM 与全局守卫。半死连接上 evaluate 可能等到超时，默认收紧到 3s。 */
  async cleanup(timeoutMs = 3000) {
    try {
      await this.evaluate(cleanupExpression(), { timeoutMs });
    } catch (e) {
      log.warn(`[${this.app.name}] 清理失败: ${e.message}`);
    }
  }
}

export function formatException(details) {
  if (!details) return 'unknown';
  const ex = details.exception;
  return [
    details.text,
    ex?.description,
    ex?.value !== undefined ? String(ex.value) : null,
  ]
    .filter(Boolean)
    .join(' | ')
    .slice(0, 800);
}
