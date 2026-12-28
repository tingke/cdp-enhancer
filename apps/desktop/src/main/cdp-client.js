import { createLogger } from '../shared/log.js';
import { TIMEOUT } from '../shared/constants.js';

const log = createLogger('cdp');

/**
 * 直连单个 target 的 webSocketDebuggerUrl，单连接 + id 路由。
 * 不用 Target.setAutoAttach / sessionId 路由——对逐 target 直连来说那是多余的一层。
 */
export class CdpConnection {
  #ws = null;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  constructor(url, meta = {}) {
    this.url = url;
    this.meta = meta;
  }

  static async connect(url, meta = {}) {
    const conn = new CdpConnection(url, meta);
    await conn.#open();
    return conn;
  }

  async #open() {
    // 全局 WebSocket 是 Node 22 才内置的；低版本下报「WebSocket is not defined」完全指不到真因，这里显式说清
    if (typeof WebSocket === 'undefined') {
      throw new Error(
        `当前 Node ${process.version} 没有内置 WebSocket，本工具需要 Node ≥ 22` +
        `（Node 20 可用 --experimental-websocket 兜底）`,
      );
    }
    this.#ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), TIMEOUT.portReady);
      this.#ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      this.#ws.addEventListener('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket 连接失败: ${e?.message ?? 'unknown'}`));
      });
    });

    this.#ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.#pending.has(msg.id)) {
        const { resolve, reject, timer } = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.#listeners.get(msg.method) ?? []) {
          try {
            fn(msg.params ?? {});
          } catch (e) {
            log.error(`事件处理器 ${msg.method} 抛错:`, e.message);
          }
        }
      }
    });

    this.#ws.addEventListener('close', () => {
      this.#closed = true;
      for (const [, { reject, timer }] of this.#pending) {
        clearTimeout(timer);
        reject(new Error('连接已关闭'));
      }
      this.#pending.clear();
      for (const fn of this.#listeners.get('__closed__') ?? []) fn();
    });
  }

  get closed() {
    return this.#closed;
  }

  on(event, fn) {
    if (!this.#listeners.has(event)) this.#listeners.set(event, new Set());
    this.#listeners.get(event).add(fn);
    return () => this.#listeners.get(event)?.delete(fn);
  }

  /**
   * 发命令。统一拦截 "tab is inactive" —— Electron 窗口失焦/最小化时
   * Input.* / Page.captureScreenshot / Page.reload 会被 CDP 直接拒绝。
   * 调用方无感。
   */
  async send(method, params = {}, retry = 0, timeoutMs = 15000) {
    if (this.#closed || !this.#ws) throw new Error('连接已关闭');
    const id = this.#nextId++;
    const payload = { id, method, params };
    try {
      const result = await new Promise((resolve, reject) => {
        this.#pending.set(id, { resolve, reject });
        this.#ws.send(JSON.stringify(payload));
        // 定时器句柄记进 pending：响应到达时 clearTimeout。
        // 不清的代价：每个在途调用都留一个最长 15s 的定时器，轮询高频时
        // 定时器常驻数十个，纯属白烧 —— 在宿主这种 2s 一轮的调用形态下尤其明显。
        const timer = setTimeout(() => {
          if (this.#pending.has(id)) {
            this.#pending.delete(id);
            reject(new Error(`${method} 超时`));
          }
        }, timeoutMs);
        this.#pending.get(id).timer = timer;
      });
      return result;
    } catch (e) {
      if (retry < 1 && /inactive|Target closed|not active/i.test(e.message)) {
        log.warn(`${method} 被拒绝（${e.message}），尝试激活页面后重试`);
        try {
          await this.send('Page.setWebLifecycleState', { state: 'active' }, 1);
          await new Promise((r) => setTimeout(r, 120));
        } catch (e2) {
          log.warn('激活页面失败:', e2.message);
        }
        return this.send(method, params, retry + 1, timeoutMs);
      }
      throw e;
    }
  }

  close() {
    try {
      this.#ws?.close();
    } catch {
      /* 忽略 */
    }
    this.#closed = true;
  }
}

/** 枚举某个端口上的 page target */
export async function listPageTargets(port, getJson) {
  const list = await getJson(`http://127.0.0.1:${port}/json/list`, 3000);
  // 端口不可达时 getJson 返回 null。必须抛错而不是返回空数组 ——
  // 空数组会让调用方以为「应用还活着，只是没有页面」，从而留下僵死会话。
  if (list === null) throw new Error(`CDP 端口 ${port} 不可达`);
  return list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}
