import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLogger } from '../shared/log.js';
import { CAPABILITIES } from '../shared/constants.js';
import { appSupportDir, getJson } from './util.js';

const log = createLogger('plugin');
const HERE = path.dirname(fileURLToPath(import.meta.url)); // src/main
// 插件随 desktop 应用分发，目录固定在 apps/desktop/plugins（用模块路径定位，
// 避免依赖 electron 启动时的 cwd——CLI / e2e 以仓库根启动，cwd 不同）。
const BUILTIN_PLUGINS_DIR = path.resolve(HERE, '../../plugins');

/**
 * 启用/停用状态落在这里。放 appSupport（用户数据目录）而不是插件目录：
 * 一是插件目录是只读的发布产物，二是热重载 watcher 盯着插件目录，
 * 把状态文件写进去会自己触发自己。
 */
const stateFileDefault = () => path.join(appSupportDir(), 'plugin-state.json');
/** 删除的插件移到这里，而不是物理抹掉 —— 误删可手动恢复。 */
const trashDirDefault = () => path.join(appSupportDir(), 'plugins-trash');

const REQUIRED_FIELDS = ['id', 'name', 'version'];

/** 插件 dev server（pnpm plugin:dev）固定地址。活着 → 所有 module 插件改从 dev server 加载（HMR/devtools） */
const DEV_ORIGIN = 'http://127.0.0.1:5180';

/**
 * 插件宿主。
 *
 * 形态：manifest.json 必需 + src/page.ts（功能页，经构建管线产出 dist/page.mjs，
 * 载荷只带模块地址由页面动态 import）与 main.js（Node 侧入口）可选。
 * 只有 manifest 的插件是纯声明式（低风险档），带入口的是高能力档。
 *
 * 能力授权：宿主按 manifest 里 requires.capabilities **按声明授予 API**，
 * 未声明的 capability 对应对象根本不存在 —— 让插件尽早暴露问题，
 * 而不是运行到一半才报权限错误。
 */
export class PluginHost {
  constructor({ dirs, controlPlane, stateFile, trashDir } = {}) {
    this.dirs = dirs ?? [BUILTIN_PLUGINS_DIR, path.join(appSupportDir(), 'plugins')];
    this.controlPlane = controlPlane;
    this.plugins = new Map();
    this.mainInstances = new Map();
    this.watcher = null;
    this.onReload = null;
    /** 由外层注入，让 main 插件能读到会话状态 */
    this.getSessionsHook = null;
    // 可注入，便于测试（避免测试污染真实用户状态）
    this.stateFile = stateFile ?? stateFileDefault();
    this.trashRoot = trashDir ?? trashDirDefault();
    /** dev server 探活结果；load() 时刷新。null = 用构建产物 */
    this.devOrigin = null;
  }

  /** 已停用的插件 id 集合 */
  #disabled() {
    const st = this.#readState();
    return new Set(Array.isArray(st.disabled) ? st.disabled : []);
  }

  #readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  #writeState(patch) {
    const next = { ...this.#readState(), ...patch };
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(next, null, 2));
    } catch (e) {
      log.warn(`插件状态写入失败: ${e.message}`);
    }
    return next;
  }

  /** 探活 dev server（500ms）。活着返回 origin，否则 null。失败不致命。 */
  async #probeDev() {
    const j = await getJson(`${DEV_ORIGIN}/__cdp-plugin-dev`, 500);
    return j && j.ok ? DEV_ORIGIN : null;
  }

  /** dist 是否比 src 旧（提示"改了没构建"） */
  #isStale(dir) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, 'dist', '.build-info.json'), 'utf8'));
      const builtAt = Date.parse(info.builtAt);
      if (!Number.isFinite(builtAt)) return true;
      const walk = (d) =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
          const p = path.join(d, e.name);
          return e.isDirectory() ? walk(p) : [fs.statSync(p).mtimeMs];
        });
      return Math.max(...walk(path.join(dir, 'src'))) > builtAt;
    } catch {
      return true;
    }
  }

  /** 扫描并校验全部插件。返回错误列表供 UI 展示，坏插件不影响好插件。 */
  async load() {
    this.devOrigin = await this.#probeDev();
    if (this.devOrigin) log.info(`检测到插件 dev server（${this.devOrigin}），module 插件走 dev 源`);
    this.plugins.clear();
    const errors = [];
    const seen = new Set();
    const disabled = this.#disabled();
    const builtinRoot = path.resolve(BUILTIN_PLUGINS_DIR);

    for (const dir of this.dirs) {
      if (!fs.existsSync(dir)) continue;
      const isBuiltinDir = path.resolve(dir) === builtinRoot;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pdir = path.join(dir, entry.name);
        const manifestFile = path.join(pdir, 'manifest.json');
        if (!fs.existsSync(manifestFile)) continue;

        try {
          const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
          const plugin = this.#validate(manifest, pdir);
          if (seen.has(plugin.id)) {
            errors.push(`${plugin.id}: 重复的插件 id（后者忽略）`);
            continue;
          }
          seen.add(plugin.id);
          // 内置（随应用分发）还是用户自装 —— UI 用来区分删除的后果
          plugin.source = isBuiltinDir ? 'builtin' : 'user';
          // 停用的插件照样加载并列出（用户要能再启用回来），
          // 只是不进注入载荷、不启动 main 侧。
          plugin.enabled = !disabled.has(plugin.id);
          this.plugins.set(plugin.id, plugin);
        } catch (e) {
          errors.push(`${entry.name}: ${e.message}`);
        }
      }
    }

    if (errors.length) log.warn(`有 ${errors.length} 个插件未通过校验:`, errors.join(' | '));
    log.info(`已加载 ${this.plugins.size} 个插件（停用 ${disabled.size}）`);
    return { plugins: [...this.plugins.values()], errors };
  }

  /**
   * 给控制台的公开视图：只给元数据，**不带插件源码/产物**
   * （几十 KB 的模块内容没必要每 1.5s 随 status 轮询过一次 IPC）。
   */
  list() {
    return [...this.plugins.values()].map((p) => ({
      id: p.id,
      name: p.name,
      version: p.version,
      description: p.description,
      author: p.author,
      caps: p.caps,
      scope: p.scope,
      world: p.world,
      match: p.match,
      dir: p.dir,
      source: p.source,
      enabled: p.enabled,
      hasPage: !!p.pageModule,
      hasMain: !!p.mainFile,
      module: p.pageModule ? (this.devOrigin ? 'dev' : p.stale ? 'stale' : 'built') : null,
    }));
  }

  #validate(manifest, dir) {
    for (const f of REQUIRED_FIELDS) {
      if (!manifest[f]) throw new Error(`manifest 缺少必需字段 ${f}`);
    }
    if (manifest.apiVersion !== 1) {
      throw new Error(`apiVersion 必须是 1，当前为 ${manifest.apiVersion}`);
    }
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(manifest.id)) {
      throw new Error(`id 格式不合法: ${manifest.id}`);
    }
    const caps = manifest.requires?.capabilities ?? [];
    for (const c of caps) {
      if (!CAPABILITIES[c]) throw new Error(`未知 capability: ${c}（可用: ${Object.keys(CAPABILITIES).join(', ')}）`);
    }
    const entry = manifest.entry ?? {};
    // page 入口只认构建管线形态（src/page.ts | src/page.js），legacy 的 page.js / *.vue 一律拒绝
    if (entry.page && !/^src\/page\.(ts|js)$/.test(entry.page)) {
      throw new Error(`entry.page 只支持 src/page.ts 或 src/page.js，当前为 ${entry.page}`);
    }
    if (entry.html) throw new Error('src/page.* 已含模板与样式，不支持 entry.html');
    const pageFile = entry.page ? path.join(dir, entry.page) : null;
    const mainFile = entry.main ? path.join(dir, entry.main) : null;
    if (entry.page && !fs.existsSync(pageFile)) throw new Error(`page 入口不存在: ${entry.page}`);
    if (entry.main && !fs.existsSync(mainFile)) throw new Error(`main 入口不存在: ${entry.main}`);
    // scope: main（默认，只在主视图跑）| all（每个 view 都跑，包括标签条这类辅助 view）
    const scope = manifest.scope ?? 'main';
    if (!['main', 'all'].includes(scope)) throw new Error(`scope 只能是 main 或 all，当前为 ${scope}`);

    let pageModule = false;
    let stale = false;
    if (entry.page) {
      pageModule = true;
      const dist = path.join(dir, 'dist', 'page.mjs');
      if (!fs.existsSync(dist)) {
        // dev server 活着时源码实时编译，不需要 dist；否则必须有构建产物（fail fast，尽早暴露）
        if (!this.devOrigin) throw new Error('缺少构建产物 dist/page.mjs —— 运行 pnpm plugin:build 或启动 pnpm plugin:dev');
      } else {
        stale = this.#isStale(dir);
        if (stale) log.warn(`${manifest.id}: src 比 dist 新（stale），建议重跑 pnpm plugin:build`);
      }
    }

    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description ?? '',
      author: manifest.author ?? '',
      caps,
      match: manifest.match ?? {},
      scope,
      world: manifest.world === 'main' ? 'main' : 'isolated',
      mainWorldConfirmed: manifest.world === 'main' && manifest.confirmMainWorld === true,
      pageModule,
      stale,
      feature: manifest.feature ?? null,
      entryPage: entry.page ?? null,
      mainFile,
      dir,
    };
  }

  /**
   * 组装进注入载荷的 page 侧数据。
   * `forAux: true` 表示载荷发给的是辅助 view（标签条 / 隐藏 view），
   * 此时只带声明了 `scope: "all"` 的插件。
   * `app` / `targetUrl` 用于按 manifest.match 过滤：声明了 match 的插件
   * 只在命中的目标应用里注入（例如只给 trae-cn 注入签到面板）。
   */
  pagePlugins({ forAux = false, app = null, targetUrl = null } = {}) {
    return [...this.plugins.values()]
      .filter((p) => p.enabled !== false)
      .filter((p) => p.pageModule)
      .filter((p) => !forAux || p.scope === 'all')
      .filter((p) => this.#matchesApp(p, app, targetUrl))
      .map((p) => {
        // 载荷只带模块地址，代码由页面 loader 动态 import（dev=5180 实时编译 / prod=控制面静态产物）
        // dev 用插件声明的入口（src/page.ts 或 src/page.js），prod 恒为固定产物名 page.mjs
        const moduleUrl = this.devOrigin
          ? `${this.devOrigin}/${p.id}/${p.entryPage ?? 'src/page.ts'}`
          : `${this.controlPlane?.origin ?? 'http://127.0.0.1:47311'}/api/plugin-assets/${p.id}/page.mjs`;
        const f = p.feature ?? {};
        return {
          id: p.id,
          name: p.name,
          caps: p.caps,
          moduleUrl,
          feature: {
            id: f.id ?? 'main',
            title: f.title ?? p.name,
            icon: f.icon ?? '',
            order: typeof f.order === 'number' ? f.order : 100,
          },
        };
      });
  }

  /**
   * manifest.match 过滤（OR 语义，宽松子串匹配）。
   * 未声明 match（空对象）的插件对任意应用都注入，保持向后兼容。
   * match 字段：{ bundleId, name, host } —— 任一命中即注入。
   */
  #matchesApp(plugin, app, targetUrl) {
    const m = plugin.match;
    if (!m || typeof m !== 'object' || Object.keys(m).length === 0) return true;
    const bundleId = (app?.bundleId ?? '').toLowerCase();
    const name = (app?.name ?? '').toLowerCase();
    const url = (targetUrl ?? '').toLowerCase();
    const checks = [];
    if (m.bundleId) checks.push(bundleId.includes(String(m.bundleId).toLowerCase()));
    if (m.name) checks.push(name.includes(String(m.name).toLowerCase()));
    if (m.host) checks.push(url.includes(String(m.host).toLowerCase()));
    return checks.some(Boolean);
  }

  /** 启动 main 侧插件（停用的跳过） */
  async startMain() {
    for (const p of this.plugins.values()) {
      if (!p.mainFile || p.enabled === false) continue;
      try {
        const mod = await import(`${pathToFileURL(p.mainFile).href}?t=${Date.now()}`);
        const activate = mod.activate ?? mod.default?.activate;
        if (typeof activate !== 'function') throw new Error('缺少 export function activate(ctx)');
        const ctx = this.#mainContext(p);
        await activate(ctx);
        this.mainInstances.set(p.id, { plugin: p, ctx });
        log.info(`main 插件已启动: ${p.id}`);
      } catch (e) {
        log.error(`main 插件 ${p.id} 启动失败: ${e.message}`);
      }
    }
  }

  async stopMain() {
    for (const [id, inst] of this.mainInstances) {
      try {
        await inst.ctx.emitUnload();
      } catch (e) {
        log.warn(`main 插件 ${id} 卸载失败: ${e.message}`);
      }
    }
    this.mainInstances.clear();
  }

  /**
   * 重新扫描 → 重启 main 侧 → 通知外层重注入。
   * 启用/停用/删除之后都要走一遍，改动才能立刻作用到已打开的会话。
   */
  async reload() {
    const { plugins, errors } = await this.load();
    await this.stopMain();
    await this.startMain();
    this.onReload?.();
    return { plugins: plugins.filter((p) => p.enabled !== false).length, errors };
  }

  /** 启用 / 停用。状态落盘，跨重启保留。 */
  async setEnabled(id, enabled) {
    const plugin = this.plugins.get(id);
    if (!plugin) throw new Error(`插件不存在: ${id}`);
    const set = this.#disabled();
    if (enabled) set.delete(id);
    else set.add(id);
    this.#writeState({ disabled: [...set] });
    await this.reload();
    log.info(`插件 ${id} 已${enabled ? '启用' : '停用'}`);
    return { id, enabled: !!enabled };
  }

  /**
   * 删除（移入回收站）。
   * 刻意**不做物理删除**：插件目录可能是仓库里的内置插件，
   * 物理删掉就再也拿不回来了。移入 appSupport/plugins-trash 后
   * 用户想恢复只需把它拷回插件目录。
   */
  async remove(id) {
    const plugin = this.plugins.get(id);
    if (!plugin) throw new Error(`插件不存在: ${id}`);
    // 防御：只允许删自己扫描出来的插件目录，拒绝越界路径
    const target = path.resolve(plugin.dir);
    const inside = this.dirs.some((d) => target.startsWith(path.resolve(d) + path.sep));
    if (!inside) throw new Error(`拒绝删除插件目录之外的路径: ${target}`);

    const dest = this.#trash(target, id);
    const set = this.#disabled();
    set.delete(id); // 清掉停用记录，重装同 id 插件时回到默认启用
    this.#writeState({ disabled: [...set] });
    await this.reload();
    log.info(`插件 ${id} 已移入回收站: ${dest}`);
    return { id, trashed: dest };
  }

  /** 把插件目录移进回收站；跨卷 rename 失败时退化为拷贝 + 删除 */
  #trash(dir, id) {
    fs.mkdirSync(this.trashRoot, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(this.trashRoot, `${id}-${stamp}`);
    try {
      fs.renameSync(dir, dest);
    } catch {
      fs.cpSync(dir, dest, { recursive: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return dest;
  }

  #mainContext(plugin) {
    const fns = [];
    const dataDir = path.join(appSupportDir(), 'plugin-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dataFile = path.join(dataDir, `${plugin.id}.json`);
    const readData = () => {
      try {
        return JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      } catch {
        return {};
      }
    };
    return {
      pluginId: plugin.id,
      log: (...a) => log.info(`[${plugin.id}]`, ...a),
      getSessions: () => this.getSessionsHook?.() ?? [],
      /**
       * 在控制面注册自定义路由，让 page 侧 UI 能安全地驱动 Node 侧逻辑
       * （例如代理外部 API 调用，绕过浏览器 CORS）。
       * handler 签名：async ({ req, res, url, body }) => 任意可序列化结果（会被包成 { ok:true, ...result }）。
       * 抛错即 500。鉴权沿用控制面全局 token（页面侧已带 x-cde-token）。
       */
      controlPlane: this.controlPlane,
      registerRoute(method, path, handler) {
        if (!this.controlPlane) throw new Error('controlPlane 未就绪，无法注册路由');
        this.controlPlane.route(method, path, async (ctx) => {
          const body = await this.controlPlane.readBody(ctx.req).catch(() => ({}));
          return handler({ ...ctx, body });
        });
      },
      onUnload(fn) {
        if (typeof fn === 'function') fns.push(fn);
      },
      emitUnload: async () => {
        for (const fn of fns.splice(0)) {
          await fn();
        }
      },
      storage: {
        get: (key) => readData()[key] ?? null,
        set: (key, value) => {
          const data = readData();
          data[key] = value;
          fs.writeFileSync(dataFile, JSON.stringify(data, null, 2));
        },
      },
    };
  }

  /** 插件私有存储（控制面 /api/plugin/storage 调到这里） */
  storage(pluginId, op, key, value) {
    const dataDir = path.join(appSupportDir(), 'plugin-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, `${pluginId}.json`);
    const read = () => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return {};
      }
    };
    if (op === 'get') return { value: read()[key] ?? null };
    if (op === 'set') {
      const data = read();
      data[key] = value;
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      return { ok: true };
    }
    throw new Error(`未知存储操作 ${op}`);
  }

  /** 热重载：插件目录一变就重新组装载荷。文件监听失败不致命（macOS 支持 recursive）。 */
  watch(onReload) {
    this.onReload = onReload;
    try {
      let timer = null;
      const kick = () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          log.info('检测到插件变更，重新加载');
          try {
            await this.reload();
          } catch (e) {
            log.error(`插件重载失败: ${e.message}`);
          }
        }, 500);
      };
      this.watcher = fs.watch(this.dirs[0], { recursive: true }, kick);
    } catch (e) {
      log.warn(`插件目录监听失败（热重载不可用）: ${e.message}`);
    }
  }

  stopWatch() {
    this.watcher?.close();
    this.watcher = null;
  }
}

/**
 * page 侧运行时。以字符串形式进载荷，在隔离世界执行。
 * 插件条目只带模块地址：runModule 动态 import 后交给构建管线的 mountPage 挂载，
 * 能力对象统一由 makeApi(plugin) 按声明授予。
 */
export function buildPageRuntime(plugins) {
  if (!plugins?.length) {
    return `;(function(){ window.__CDE_PLUGINS__=[]; window.__CDE_PLUGIN_UNLOAD__=[]; })();`;
  }

  const runtime = `
;(function(){
  var PLUGINS = ${JSON.stringify(plugins.map((p) => ({ id: p.id, name: p.name, caps: p.caps, moduleUrl: p.moduleUrl, feature: p.feature ?? null })))};
  var TICK = String(Date.now()); // 每次组装载荷都 bust 模块缓存：同一 world 内重注入必须重新执行入口
  window.__CDE_PLUGINS__ = PLUGINS.map(function(p){ return { id: p.id, name: p.name, caps: p.caps }; });
  var UNLOAD = window.__CDE_PLUGIN_UNLOAD__ = [];
  function has(caps, c){ return caps.indexOf(c) >= 0; }
  function makeApi(p){
    var caps = p.caps || [];
    var api = {
      id: p.id,
      caps: caps,
      onUnload: function(fn){ if (typeof fn === 'function') UNLOAD.push(fn); },
      log: function(){
        var args = ['[cde:' + p.id + ']'].concat([].slice.call(arguments));
        try { console.log.apply(console, args); } catch(e) {}
      },
    };
    if (has(caps, 'page.dom')) {
      api.dom = {
        query: function(s){ return document.querySelector(s); },
        queryAll: function(s){ return Array.prototype.slice.call(document.querySelectorAll(s)); },
        create: function(tag, css, parent){
          var el = document.createElement(tag);
          if (css) el.style.cssText = css;
          (parent || document.body).appendChild(el);
          return el;
        },
        style: function(el, css){ el.style.cssText += ';' + css; return el; },
      };
    }
    var ui = null;
    function ensureUi(){ if (!ui) ui = api.ui = {}; return ui; }
    if (has(caps, 'ui.panel')) {
      var up = ensureUi();
      up.panel = function(opts){
        opts = opts || {};
        var el = document.createElement('div');
        el.style.cssText = 'all:initial;position:fixed;z-index:2147483645;pointer-events:auto;' +
          'top:' + (opts.top || 64) + 'px;' + (opts.left ? 'left:' + opts.left + 'px;' : 'right:16px;') +
          'background:rgba(13,13,13,.94);color:#e6e6ea;border:1px solid rgba(94,106,210,.4);' +
          'border-radius:10px;padding:12px 14px;font:12px/1.5 -apple-system,"PingFang SC",sans-serif;' +
          'box-shadow:0 12px 32px rgba(0,0,0,.4);min-width:180px;max-width:320px;';
        el.textContent = opts.title || p.name;
        document.body.appendChild(el);
        return { el: el, close: function(){ el.remove(); } };
      };
      up.toast = function(msg, ms){
        var el = document.createElement('div');
        el.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:50%;bottom:48px;transform:translateX(-50%);' +
          'background:rgba(13,13,13,.95);color:#e6e6ea;border:1px solid rgba(94,106,210,.45);' +
          'border-radius:8px;padding:8px 16px;font:12px/1.5 -apple-system,"PingFang SC",sans-serif;' +
          'box-shadow:0 8px 24px rgba(0,0,0,.4);';
        el.textContent = msg;
        document.body.appendChild(el);
        setTimeout(function(){ el.remove(); }, ms || 2400);
        return el;
      };
    }
    if (has(caps, 'ui.menu')) {
      var um = ensureUi();
      // 在增强徽标的「功能面板」里注册一个功能页。
      // mount(container) 拿到的容器在浮层的封闭 Shadow DOM 内 —— 插件 UI 天然与页面样式隔离，
      // 不再需要 all:initial 那套防御性 CSS。
      // 返回一个注销函数；不显式调用也行，载荷重注入时整个注册表会被丢弃。
      um.feature = function(spec){
        var UI = window.__CDE_UI__;
        if (!UI) throw new Error('功能面板注册表未就绪（__CDE_UI__ 缺失）');
        spec = spec || {};
        return UI.register({
          id: p.id + '.' + (spec.id || spec.title || 'feature'),
          pluginId: p.id,
          pluginName: p.name,
          title: spec.title || p.name,
          icon: spec.icon || '',
          order: spec.order,
          mount: spec.mount,
          unmount: spec.unmount,
        });
      };
      // 主动打开功能面板（可指定要激活的功能 id）
      um.open = function(id){ var UI = window.__CDE_UI__; return UI ? UI.open(id) : false; };
    }
    if (has(caps, 'storage')) {
      api.storage = {
        get: function(key){
          var c = window.__CDE_CONFIG__ || {};
          return fetch(c.apiBase + '/api/plugin/storage', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-cde-token': c.token },
            body: JSON.stringify({ pluginId: p.id, op: 'get', key: key }),
          }).then(function(r){ return r.json(); }).then(function(j){ return j.value ?? null; });
        },
        set: function(key, value){
          var c = window.__CDE_CONFIG__ || {};
          return fetch(c.apiBase + '/api/plugin/storage', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-cde-token': c.token },
            body: JSON.stringify({ pluginId: p.id, op: 'set', key: key, value: value }),
          }).then(function(r){ return r.json(); });
        },
      };
    }
    if (has(caps, 'net')) {
      api.net = { fetch: function(u, o){ return fetch(u, o); } };
    }
    return api;
  }
  function runModule(p){
    try {
      import(p.moduleUrl + '?t=' + TICK)
        .then(function(mod){
          if (!mod || !mod.default) throw new Error(p.id + ': 入口缺 default export（definePage）');
          if (typeof mod.mountPage !== 'function') throw new Error(p.id + ': 产物未导出 mountPage（构建管线异常）');
          return mod.mountPage(mod.default, makeApi(p), p.feature);
        })
        .catch(function(e){
          try { console.error('[cde] 插件 ' + p.id + ' 模块加载失败:', e); } catch(e2) {}
        });
    } catch (e) {
      try { console.error('[cde] 插件 ' + p.id + ' 执行失败:', e); } catch(e2) {}
    }
  }
  PLUGINS.forEach(runModule);
})();`;

  return runtime;
}

