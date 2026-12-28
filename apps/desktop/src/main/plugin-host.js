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
/** main-world 插件的运行时授权决定落在这里（granted / denied / 无记录=待授权）。 */
const grantsFileDefault = () => path.join(appSupportDir(), 'plugin-grants.json');

const REQUIRED_FIELDS = ['id', 'name', 'version'];

/** 插件 dev server（pnpm plugin:dev）固定地址。活着 → 所有 module 插件改从 dev server 加载（HMR/devtools）。
 *  可用 CDE_DEV_ORIGIN 覆盖（测试用死端口隔离本机状态），在 #probeDev 里调用时读取。 */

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
  /** 校验通过的插件记录缓存：pdir → { sig, plugin }。签名变了才重新校验/走 src 树 */
  #validatedCache = new Map();

  constructor({ dirs, controlPlane, stateFile, trashDir, grantsFile, confirmHook } = {}) {
    this.dirs = dirs ?? [BUILTIN_PLUGINS_DIR, path.join(appSupportDir(), 'plugins')];
    this.controlPlane = controlPlane;
    this.plugins = new Map();
    this.mainInstances = new Map();
    this.watcher = null;
    this.onReload = null;
    /** 由外层注入，让 main 插件能读到会话状态 */
    this.getSessionsHook = null;
    /** 由外层注入：main 侧 live CDP 句柄（契约 §8）。签名 (appId) => CdpAppHandle | null */
    this.getCdpHook = null;
    // 可注入，便于测试（避免测试污染真实用户状态）
    this.stateFile = stateFile ?? stateFileDefault();
    this.trashRoot = trashDir ?? trashDirDefault();
    /** main-world 插件的授权决定文件（0600 目录内，与 state.json 同级） */
    this.grantsFile = grantsFile ?? grantsFileDefault();
    /**
     * main-world 授权询问钩子，由外层注入。
     * Electron 外壳传 dialog 弹窗实现；CLI / 测试环境不传 → 插件保持 pending
     * （排除出载荷），直到用户在控制台里给出决定。签名：async (plugin) => 'granted' | 'denied' | 其他。
     */
    this.confirmHook = confirmHook ?? null;
    /** 正在询问授权的插件 id，防止同一插件重复弹窗 */
    this.pendingPrompts = new Set();
    /** dev server 探活结果；load() 时刷新。null = 用构建产物 */
    this.devOrigin = null;
  }

  /** 内置插件目录（dirs[0]：随应用分发；同名 id 在这里优先） */
  get builtinDir() {
    return this.dirs[0];
  }

  /** 用户插件目录（dirs 的最后一个：用户自装 / 第三方，「安装插件」落在这里） */
  get userDir() {
    return this.dirs[this.dirs.length - 1];
  }

  /**
   * 给控制台的目录视图：内置 / 用户 / 回收站三处路径。
   * 渲染进程不自己拼路径，解释「插件从哪来」和「打开目录」都以这份为准。
   */
  sources() {
    return { builtin: this.builtinDir, user: this.userDir, trash: this.trashRoot };
  }

  /** child 是否在 parent 目录内（不含 parent 本身） */
  #inside(child, parent) {
    const root = path.resolve(parent) + path.sep;
    return path.resolve(child).startsWith(root);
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

  #readGrants() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.grantsFile, 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  #writeGrants(next) {
    try {
      fs.mkdirSync(path.dirname(this.grantsFile), { recursive: true });
      fs.writeFileSync(this.grantsFile, JSON.stringify(next, null, 2));
    } catch (e) {
      log.warn(`授权状态写入失败: ${e.message}`);
    }
  }

  /** main-world 授权决定视图（控制台 / 控制面 API 用）：{ pluginId: { decision, at, version } } */
  grants() {
    const g = this.#readGrants().mainWorld ?? {};
    return Object.fromEntries(
      Object.entries(g).map(([id, rec]) => [
        id,
        { decision: rec.decision, at: rec.at ?? null, version: rec.version ?? null },
      ]),
    );
  }

  /**
   * 设置 / 撤销 main-world 授权（控制台 IPC 与控制面 API 的入口）。
   * decision: 'granted' | 'denied' | null（撤销，回到待授权）。
   * 改动后 reload()：允许的插件进载荷、拒绝/撤销的退出载荷，正在跑的会话同步生效。
   */
  async setMainWorldGrant(id, decision) {
    const plugin = this.plugins.get(id);
    if (!plugin) throw new Error(`插件不存在: ${id}`);
    if (plugin.world !== 'main') throw new Error(`${id} 不是 main-world 插件，无需授权`);
    if (decision !== null && decision !== 'granted' && decision !== 'denied') {
      throw new Error(`非法授权决定: ${decision}（应为 granted / denied / null）`);
    }
    const root = this.#readGrants();
    root.mainWorld = root.mainWorld ?? {};
    if (decision === null) {
      delete root.mainWorld[id];
    } else {
      root.mainWorld[id] = { decision, at: new Date().toISOString(), version: plugin.version };
    }
    this.#writeGrants(root);
    log.info(
      `插件 ${id} 的主世界授权已${decision === null ? '撤销（回到待授权）' : decision === 'granted' ? '允许' : '拒绝'}`,
    );
    await this.reload();
    return { id, decision };
  }

  /**
   * main-world 授权门禁（R1.1）。
   *
   * 把授权决定落到插件记录上；未决插件排除出注入载荷，并尝试触发确认询问。
   * 授权语义：main-world 插件声明了 `page.main` 能力，一旦放行就能读写页面自身
   * JS 变量 —— 这是声明式校验（manifest 检查）之外的第二道、也是真正生效的一道闸门。
   *
   * 无 confirmHook 的环境（CLI / 测试）保持 pending：不进载荷、不写任何决定，
   * 等用户在控制台里显式处理，绝不因为「问不到人」就默认放行或默认永久拒绝。
   */
  #applyMainWorldGrant(plugin) {
    plugin.mainWorldGranted = false;
    plugin.mainWorldPending = false;
    if (plugin.world !== 'main') return;
    const rec = this.#readGrants().mainWorld?.[plugin.id];
    if (rec?.decision === 'granted') {
      plugin.mainWorldGranted = true;
      return;
    }
    if (rec?.decision === 'denied') return;
    plugin.mainWorldPending = true;
    if (typeof this.confirmHook !== 'function') {
      log.warn(
        `插件 ${plugin.id} 请求主世界权限，但当前环境无法询问用户 —— 已从注入载荷排除（待授权）`,
      );
      return;
    }
    if (this.pendingPrompts.has(plugin.id)) return;
    this.pendingPrompts.add(plugin.id);
    Promise.resolve()
      .then(() => this.confirmHook(plugin))
      .then(async (decision) => {
        this.pendingPrompts.delete(plugin.id);
        // 询问被取消 / 超时等：不写决定，保持 pending，下次 load 再问
        if (decision !== 'granted' && decision !== 'denied') return;
        const root = this.#readGrants();
        root.mainWorld = root.mainWorld ?? {};
        root.mainWorld[plugin.id] = {
          decision,
          at: new Date().toISOString(),
          version: plugin.version,
        };
        this.#writeGrants(root);
        log.info(
          `插件 ${plugin.id} 主世界授权${decision === 'granted' ? '已允许' : '已拒绝'}，重载插件使其生效`,
        );
        await this.reload();
      })
      .catch((e) => {
        this.pendingPrompts.delete(plugin.id);
        log.warn(`插件 ${plugin.id} 的主世界授权询问失败: ${e.message}`);
      });
  }

  /** 探活 dev server（500ms）。活着返回 origin，否则 null。失败不致命。 */
  async #probeDev() {
    // 调用时读 env 而非模块常量：测试（plugin-admin / host-services）用 CDE_DEV_ORIGIN
    // 指向死端口，避免本机碰巧跑着 pnpm plugin:dev 时「缺 dist 记入 errors」这类断言被环境翻转
    const origin = process.env.CDE_DEV_ORIGIN || 'http://127.0.0.1:5180';
    const j = await getJson(`${origin}/__cdp-plugin-dev`, 500);
    // ⚠️ 必须返回上面读到的 origin（env 优先）。此前写成未定义的 DEV_ORIGIN：
    // 本机跑着 plugin:dev 时 load() 直接 ReferenceError，控制台插件页每次轮询都失败。
    return j && j.ok ? origin : null;
  }

  /** dist 是否比 src 旧（提示"改了没构建"） */
  #isStale(dir) {
    try {
      // 打包后（asar 内）所有条目的 mtime 都是归档时间，晚于 .build-info.json 的 builtAt，
      // 拿它和构建时间比必然误报 stale —— 只对源码目录（dev 树）做 mtime 判定。
      if (String(dir).includes('.asar')) return false;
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

    for (const dir of this.dirs) {
      if (!fs.existsSync(dir)) continue;
      // 「内置」= dirs 的第一个（生产环境就是 apps/desktop/plugins）；测试注入自定义 dirs 时
      // 也按位置判定，而不是去比模块常量 —— 否则同一份逻辑在测试里所有插件都成了「用户」。
      const isBuiltinDir = path.resolve(dir) === path.resolve(this.builtinDir);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pdir = path.join(dir, entry.name);
        const manifestFile = path.join(pdir, 'manifest.json');
        if (!fs.existsSync(manifestFile)) continue;

        try {
          // 目录签名缓存：manifest 与构建产物信息没变 → 复用上次校验结果。
          // 控制台轮询 / 授权变更 / 热重载都会走 load()，没有这层每次都要
          // 重读 manifest 并递归 stat 一遍 src 树（#isStale），纯属重复劳动。
          const sig = this.#pluginSig(pdir, manifestFile);
          const cached = sig ? this.#validatedCache.get(pdir) : null;
          let plugin;
          if (cached && cached.sig === sig) {
            plugin = cached.plugin;
          } else {
            const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
            plugin = this.#validate(manifest, pdir);
            if (sig) this.#validatedCache.set(pdir, { sig, plugin });
            else this.#validatedCache.delete(pdir);
          }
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
          // main-world 授权门禁：未决 / 被拒的插件不进载荷，未决的顺带触发确认询问
          this.#applyMainWorldGrant(plugin);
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
      mainWorld:
        p.world === 'main'
          ? p.mainWorldGranted
            ? 'granted'
            : p.mainWorldPending
              ? 'pending'
              : 'denied'
          : null,
      match: p.match,
      dir: p.dir,
      source: p.source,
      enabled: p.enabled,
      hasPage: !!p.pageModule,
      hasMain: !!p.mainFile,
      module: p.pageModule ? (this.devOrigin ? 'dev' : p.stale ? 'stale' : 'built') : null,
    }));
  }

  /** 目录签名：manifest + 构建信息两个 mtime 就够判断「要不要重新校验」。读不到返回 null（走原路径报错） */
  #pluginSig(pdir, manifestFile) {
    try {
      const m = fs.statSync(manifestFile);
      let built = '-';
      try {
        built = String(fs.statSync(path.join(pdir, 'dist', '.build-info.json')).mtimeMs);
      } catch {
        /* 无产物（dev 模式或未构建）：签名照常成立，validate 决定报不报错 */
      }
      return `${m.mtimeMs}:${m.size}:${built}`;
    } catch {
      return null;
    }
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
    if (manifest.world === 'main' && manifest.confirmMainWorld !== true) {
      throw new Error(
        'world: "main" 必须同时显式声明 confirmMainWorld: true —— 主世界插件可读写页面自身 JS 变量，不允许隐式开启',
      );
    }
    // scope: main（默认，只在主视图跑）| all（每个 view 都跑，包括标签条这类辅助 view）
    const scope = manifest.scope ?? 'main';
    if (!['main', 'all'].includes(scope)) throw new Error(`scope 只能是 main 或 all，当前为 ${scope}`);

    // match 形状校验（fail fast）：只在 page 侧过滤生效，写错形状以前是「静默永不注入」，
    // 现在装都装不上，错误直接出现在控制台插件页。
    const match = manifest.match ?? {};
    if (typeof match !== 'object' || Array.isArray(match)) {
      throw new Error('match 必须是对象（{ bundleId, name, host } 任选，OR 语义）');
    }
    for (const k of Object.keys(match)) {
      if (!['bundleId', 'name', 'host'].includes(k)) {
        throw new Error(`match 不支持字段 "${k}"（可用 bundleId / name / host）`);
      }
      if (typeof match[k] !== 'string' || !match[k].trim()) {
        throw new Error(`match.${k} 必须是非空字符串（空值等于没写，留空就删掉这个键）`);
      }
    }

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
      // main-world 授权门禁：只放行用户明确授权过的插件（第二道闸，第一道在 load()）
      .filter((p) => p.world !== 'main' || p.mainWorldGranted === true)
      .filter((p) => !forAux || p.scope === 'all')
      .filter((p) => this.matchesApp(p.match, app, targetUrl))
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
   *
   * 容错语义（v0.1.2）：
   *  - 空白值视为「未声明该维度」：`match: { bundleId: '' }` 这类半成品在旧逻辑里
   *    会静默变成「永不注入」（checks 为空 → some 为 false）；校验层已改为直接报错，
   *    这里是双保险
   *  - app 与 targetUrl 都缺失（调用方无法判定目标）→ 放行：唯一的生产调用方是
   *    注入载荷组装（必然带会话 app），缺失只出现在测试/未来调用方。保守排除会让
   *    带 match 的插件被静默吞掉——实测正是「match 貌似没生效」观感的来源之一，
   *    宁多勿漏的代价趋近于零。
   * 公开方法：控制面 /api/plugins 按当前会话的 app 过滤面板「功能开关」列表用。
   */
  matchesApp(matchSpec, app, targetUrl = null) {
    const m = matchSpec;
    if (!m || typeof m !== 'object' || Array.isArray(m)) return true;
    if (app === null && targetUrl === null) return true;
    const bundleId = String(app?.bundleId ?? '').toLowerCase();
    const name = String(app?.name ?? '').toLowerCase();
    const url = String(targetUrl ?? '').toLowerCase();
    const test = (v, hay) => {
      const needle = String(v ?? '').trim().toLowerCase();
      return !!needle && hay.includes(needle);
    };
    const checks = [];
    if (m.bundleId !== undefined) checks.push(test(m.bundleId, bundleId));
    if (m.name !== undefined) checks.push(test(m.name, name));
    if (m.host !== undefined) checks.push(test(m.host, url));
    // 没有任何有效约束 → 无条件匹配（与空对象同语义）
    return checks.length === 0 ? true : checks.some(Boolean);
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

  /**
   * 安装插件：把一个外部插件目录**复制**进用户插件目录（源目录保持原样）。
   *
   * - 只做「能不能装」的门槛检查（manifest.json 存在、必需字段、apiVersion、id 格式）；
   *   入口 / 构建产物的校验交给随后的 load()，错误原样带回去给控制台展示。
   * - 目标目录名 = manifest.id（与构建管线「目录名即 id」一致，回收站里的名字也对得上）。
   * - 同 id 已存在：用户目录里的旧版先移入回收站（可回退）再装；内置目录里的直接拒绝 ——
   *   内置优先，装进用户目录也只会被忽略并记一条「重复 id」。
   * - 不复制 node_modules / .git / .DS_Store：发布物就是插件目录本身（含 dist/page.mjs），
   *   依赖树动辄上百 MB，pnpm 的符号链接拷出去也是死链。
   *
   * 返回 { id, name, dir, replaced, errors }。
   */
  async install(srcDir) {
    const src = path.resolve(String(srcDir ?? ''));
    if (!src || !fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      throw new Error(`不是有效目录: ${src}`);
    }
    if (this.#inside(src, this.userDir)) throw new Error('该目录已经在用户插件目录里，无需安装');
    if (this.#inside(src, this.builtinDir)) throw new Error('该目录是内置插件目录，无需安装');

    const manifestFile = path.join(src, 'manifest.json');
    if (!fs.existsSync(manifestFile)) throw new Error('所选目录里没有 manifest.json，不是插件目录');
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (e) {
      throw new Error(`manifest.json 不是合法 JSON: ${e.message}`);
    }
    for (const f of REQUIRED_FIELDS) {
      if (!manifest?.[f]) throw new Error(`manifest 缺少必需字段 ${f}`);
    }
    if (manifest.apiVersion !== 1) throw new Error(`apiVersion 必须是 1，当前为 ${manifest.apiVersion}`);
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(manifest.id)) throw new Error(`id 格式不合法: ${manifest.id}`);

    const existing = this.plugins.get(manifest.id);
    if (existing && !this.#inside(existing.dir, this.userDir)) {
      throw new Error(`内置目录已有同 id 插件「${existing.name}」（内置优先），不能覆盖安装`);
    }
    // 用户目录里的旧版：走正式的 remove（移入回收站 + 清停用记录），装错了能回退
    if (existing) await this.remove(manifest.id);

    const dest = path.join(this.userDir, manifest.id);
    fs.mkdirSync(this.userDir, { recursive: true });
    const SKIP = new Set(['node_modules', '.git', '.DS_Store']);
    try {
      // filter 对源目录根本身也会调用一次：根必须放行，否则整个复制都是空的
      fs.cpSync(src, dest, {
        recursive: true,
        dereference: true,
        filter: (s) => s === src || !SKIP.has(path.basename(s)),
      });
    } catch (e) {
      // 半截目录会让每轮 load 都报错：装失败就别留尾巴
      fs.rmSync(dest, { recursive: true, force: true });
      throw new Error(`复制失败: ${e.message}`);
    }

    const { errors } = await this.reload();
    log.info(`插件 ${manifest.id} 已安装到用户目录${existing ? '（旧版已移入回收站）' : ''}: ${dest}`);
    return { id: manifest.id, name: manifest.name, dir: dest, replaced: !!existing, errors };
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
      // 契约 §8：声明了 cdp capability 才暴露 ctx.cdp —— 未声明时该字段不存在
      //（条件展开而非赋 undefined，`'cdp' in ctx` 才能如实反映授权状态）。
      ...(plugin.caps.includes('cdp') ? { cdp: (appId) => this.getCdpHook?.(appId) ?? null } : {}),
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
      // 全部插件根目录都要监听：dirs[0] 是内置目录，用户自装插件放在
      // appSupport/plugins（契约：用户插件目录），只监听 dirs[0] 的话
      // 用户目录的增删改不会触发热重载。
      const watchers = [];
      for (const dir of this.dirs) {
        try {
          watchers.push(fs.watch(dir, { recursive: true }, kick));
        } catch (e) {
          log.warn(`目录监听失败 ${dir}: ${e.message}`);
        }
      }
      this.watcher = watchers;
      if (!watchers.length) log.warn('插件目录监听失败（热重载不可用）');
    } catch (e) {
      log.warn(`插件目录监听失败（热重载不可用）: ${e.message}`);
    }
  }

  stopWatch() {
    for (const w of Array.isArray(this.watcher) ? this.watcher : this.watcher ? [this.watcher] : []) {
      try {
        w.close();
      } catch {
        /* 忽略 */
      }
    }
    this.watcher = null;
  }
}

/**
 * page 侧能力对象 makeApi(plugin) 的源码字符串（契约 docs/archive/SPEC-v4-api.md §3）。
 *
 * 为什么抽成字符串导出：buildPageRuntime 复用它拼载荷；测试（test/plugin-admin.mjs）用
 * `new Function('window','document','UNLOAD', makeApiSource() + '; return makeApi;')`
 * 独立实例化，不起浏览器。因此这段源码**不得引用任何闭包变量**——
 * window / document / UNLOAD 是形参，其余工具全部内联。
 * ⚠️ 与注册表序言同理：进第三方应用隔离世界执行，保持 ES5、无外部引用。
 */
export function makeApiSource() {
  return `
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
    // 主题：所有 page 插件可读，无需 capability；数据来自载荷序言注册表 window.__CDE_UI__
    function uiTheme(){ var UI = window.__CDE_UI__; return (UI && UI.theme) || null; }
    api.theme = {
      get mode(){ var t = uiTheme(); return (t && t.mode) || 'auto'; },
      get resolved(){ var t = uiTheme(); return (t && t.resolved) || 'dark'; },
      get accent(){ var t = uiTheme(); return (t && t.accent) || 'violet'; },
      onChange: function(cb){
        var UI = window.__CDE_UI__;
        if (UI && typeof UI.on === 'function') return UI.on('theme', cb);
        return function(){};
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
    // ui.panel / ui.toast 挂在宿主 document 上，拿不到浮层 Shadow DOM 内的 --cde-* 变量，
    // 颜色在每次调用时按注册表的 theme.resolved 选深 / 浅两套
    function surfaceColors(bgA, bdA){
      var t = uiTheme();
      if (t && t.resolved === 'light') {
        return { bg: 'rgba(255,255,255,.92)', fg: '#141828', bd: 'rgba(15,20,40,.12)' };
      }
      return { bg: 'rgba(13,13,13,' + (bgA || '.94') + ')', fg: '#e6e6ea', bd: 'rgba(94,106,210,' + (bdA || '.4') + ')' };
    }
    if (has(caps, 'ui.panel')) {
      var up = ensureUi();
      up.panel = function(opts){
        opts = opts || {};
        var c = surfaceColors();
        var el = document.createElement('div');
        el.style.cssText = 'all:initial;position:fixed;z-index:2147483645;pointer-events:auto;' +
          'top:' + (opts.top || 64) + 'px;' + (opts.left ? 'left:' + opts.left + 'px;' : 'right:16px;') +
          'background:' + c.bg + ';color:' + c.fg + ';border:1px solid ' + c.bd + ';' +
          'border-radius:10px;padding:12px 14px;font:12px/1.5 -apple-system,"PingFang SC",sans-serif;' +
          'box-shadow:0 12px 32px rgba(0,0,0,.4);min-width:180px;max-width:320px;';
        el.textContent = opts.title || p.name;
        document.body.appendChild(el);
        return { el: el, close: function(){ el.remove(); } };
      };
      up.toast = function(msg, ms){
        var c = surfaceColors('.95', '.45');
        var el = document.createElement('div');
        el.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:50%;bottom:48px;transform:translateX(-50%);' +
          'background:' + c.bg + ';color:' + c.fg + ';border:1px solid ' + c.bd + ';' +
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
      // 面板首页「快捷操作」网格（F3）：pluginId/pluginName 由宿主自动带上，id 由注册表加插件前缀
      um.quickAction = function(spec){
        var UI = window.__CDE_UI__;
        if (!UI) throw new Error('快捷操作注册表未就绪（__CDE_UI__ 缺失）');
        spec = spec || {};
        return UI.registerQuickAction({
          id: spec.id || 'action',
          pluginId: p.id,
          pluginName: p.name,
          title: spec.title || p.name,
          icon: spec.icon || '',
          run: spec.run,
          badge: spec.badge,
          order: spec.order,
        });
      };
    }
    if (has(caps, 'shortcut')) {
      api.shortcut = {
        // 组合键冲突时注册表直接 throw（'快捷键已占用: <combo>'）；注销函数同时登记到 onUnload
        register: function(combo, handler){
          var UI = window.__CDE_UI__;
          if (!UI) throw new Error('快捷键注册表未就绪（__CDE_UI__ 缺失）');
          var off = UI.registerShortcut({ combo: combo, pluginId: p.id, pluginName: p.name, handler: handler });
          api.onUnload(off);
          return off;
        },
        unregister: function(combo){
          var UI = window.__CDE_UI__;
          return UI ? UI.unregisterShortcut(combo) : false;
        },
        // 全量快照（剥掉 handler：函数不出注册表）
        list: function(){
          var UI = window.__CDE_UI__;
          var all = (UI && UI.shortcuts) || [];
          return all.map(function(r){
            return { combo: r.combo, pluginId: r.pluginId, pluginName: r.pluginName, title: r.title };
          });
        },
      };
    }
    if (has(caps, 'page.css')) {
      var cssSheets = {};
      var removeSheet = function(id){
        var el = cssSheets[id];
        if (!el) return;
        delete cssSheets[id];
        try { if (el.parentNode) el.parentNode.removeChild(el); } catch(e) {}
      };
      api.css = {
        // 创建 <style data-cde-plugin-css="<pluginId>::<id>"> 挂到 document.head（空则 documentElement）；
        // 默认 id 'main'；同 id 再 inject = 替换内容并返回新句柄；remove 已登记到 onUnload
        inject: function(cssText, opts){
          opts = opts || {};
          var id = String(opts.id || 'main');
          var el = cssSheets[id];
          if (!el) {
            el = document.createElement('style');
            el.setAttribute('data-cde-plugin-css', p.id + '::' + id);
            var head = document.head || document.documentElement;
            head.appendChild(el);
            cssSheets[id] = el;
            api.onUnload(function(){ removeSheet(id); });
          }
          el.textContent = cssText == null ? '' : String(cssText);
          return {
            id: id,
            update: function(css){ el.textContent = css == null ? '' : String(css); },
            remove: function(){ removeSheet(id); },
          };
        },
        list: function(){
          var nodes = document.querySelectorAll('[data-cde-plugin-css]');
          var out = [];
          var prefix = p.id + '::';
          for (var i = 0; i < nodes.length; i++) {
            var attr = nodes[i].getAttribute('data-cde-plugin-css');
            if (attr && attr.indexOf(prefix) === 0) out.push({ id: attr.slice(prefix.length), pluginId: p.id });
          }
          return out;
        },
      };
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
  }`;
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
  ${makeApiSource()}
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
