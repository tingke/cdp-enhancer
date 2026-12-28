import { reactive } from 'vue';
import { applyThemeAttrs, onSystemThemeChange, resolveTheme, systemPrefersDark } from '@cdp-enhancer/ui/themes';

/**
 * prefs 默认值。正本是主进程 apps/desktop/src/shared/prefs.js（契约 SPEC-v4-api §5），
 * 这里只做「prefsGet 尚未返回 / 返回缺键」时的显示兜底，不落盘。
 */
const PREFS_DEFAULTS = {
  // 控制台自有外观（v4.1 起与注入面板解耦：各自控制各自的深浅与强调色）
  console: {
    lastTab: 'home',
    themeMode: 'auto', // 'auto' | 'dark' | 'light'
    accent: 'violet',
    blur: 18, // 0..30
    pinnedApps: [], // 应用页置顶的 appId
    recentApps: [], // 最近以增强模式打开的应用 [{ id, at }]
  },
  badge: { pos: 'br' },
  panel: { width: 420, height: 600, activeTab: null, themeMode: 'auto', accent: 'violet' },
  shortcuts: { toggle: 'Mod+Shift+E' },
  notifications: true,
  openAtLogin: false,
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 深合并（对象键合并、数组替换），与主进程 savePrefs 同一语义 */
function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function mergedPrefs(prefs) {
  return deepMerge(JSON.parse(JSON.stringify(PREFS_DEFAULTS)), prefs ?? {});
}

/** 控制台状态。全部数据经 preload 的 window.cde 走 IPC，不走 HTTP。 */
let instance = null;

export function useStore() {
  if (instance) return instance;
  const store = reactive({
    status: {},
    apps: [],
    plugins: [],
    pluginErrors: [],
    /** 插件目录 / 回收站入口（由主进程给出，渲染进程不自己拼路径） */
    pluginTrash: null,
    /** 插件来源三处目录 { builtin, user, trash }，插件页「来源」卡片用 */
    pluginSources: null,
    /** 源码仓库在位（有 plugin-toolkit）时才允许「新建插件」 */
    canCreate: false,
    /** 正在启用/停用/删除的插件 id */
    pluginBusy: null,
    /** 安装 / 新建 / 重载进行中 */
    pluginOpBusy: false,
    logs: [],
    sessions: [],
    /** 上次未正常退出遗留的增强态 */
    orphans: [],
    loading: true,
    busy: null,
    connected: false,
    pluginCount: 0,
    timer: null,

    // —— v4 新增 ——
    /** 偏好（ui-prefs.json 的渲染侧镜像；写入走 cde.prefsSet） */
    prefs: JSON.parse(JSON.stringify(PREFS_DEFAULTS)),
    /** 应用真图标缓存：path → dataURL；null = 已请求但拿不到（回退首字母） */
    appIcons: {},
    /** 开机启动的实际读回值（app.getLoginItemSettings().openAtLogin） */
    loginItem: null,
    /** 系统是否深色（auto 模式重算用） */
    themeSystemDark: systemPrefersDark(),

    enhanced(appId) {
      return this.sessions.some((s) => s.appId === appId);
    },

    orphan(appId) {
      return this.orphans.some((o) => o.appId === appId);
    },

    async refresh() {
      const st = await window.cde.status();
      if (!st) return;
      this.status = st;
      this.sessions = st.sessions ?? [];
      this.orphans = st.orphans ?? [];
      this.connected = !!st.control;
      const logs = await window.cde.logs(120);
      if (logs) this.logs = logs.slice().reverse();
      // 插件列表远端变化采纳（面板首页的功能开关写的是同一份 plugin 状态；
      // 列表只在挂载时读一次的话，停用/启用会和面板显示漂移——同日真机实测）。
      // 每 4 个 tick（约 6s）扫一次，避免每次 1.5s 都做目录扫描。
      this._pluginPollTick = (this._pluginPollTick ?? 0) + 1;
      if (this._pluginPollTick % 4 === 0) {
        await this.loadPlugins();
        // 置顶 / 最近使用由宿主在会话建立时落盘，控制台这边定期同步一次镜像
        await this.loadPrefs();
      }
    },

    async scan() {
      this.loading = true;
      const apps = await window.cde.scan();
      this.apps = apps ?? [];
      this.loading = false;
    },

    async loadPlugins() {
      const r = await window.cde.plugins();
      if (r) this.applyPluginResponse(r);
    },

    /** 所有返回插件列表的 IPC（plugins / setEnabled / remove / install / create / reload）共用 */
    applyPluginResponse(r) {
      this.plugins = r.plugins ?? [];
      this.pluginErrors = r.errors ?? [];
      this.pluginTrash = r.trashDir ?? null;
      this.pluginSources = r.sources ?? this.pluginSources;
      this.canCreate = !!r.canCreate;
      this.pluginCount = this.plugins.filter((p) => p.enabled).length;
    },

    /** 启用 / 停用。宿主会把改动推到所有已打开的会话（重注入）。 */
    async setPluginEnabled(p, enabled) {
      this.pluginBusy = p.id;
      const r = await window.cde.pluginSetEnabled(p.id, enabled);
      if (r?.ok) this.applyPluginResponse(r);
      this.pluginBusy = null;
      return r;
    },

    /** main-world 授权。decision: 'granted' | 'denied' | null（撤销，回到待授权） */
    async setPluginGrant(p, decision) {
      this.pluginBusy = p.id;
      const r = await window.cde.pluginGrant(p.id, decision);
      if (r?.ok) this.applyPluginResponse(r);
      this.pluginBusy = null;
      return r;
    },

    /** 删除 = 移入回收站（可恢复），所以用一次确认框把后果说清楚 */
    async removePlugin(p) {
      const ok = await window.cde.confirm(
        `删除插件「${p.name}」`,
        `插件目录会被移入回收站，而不是彻底抹掉：\n${p.dir}\n\n` +
          `回收站：${this.pluginTrash ?? '（未知）'}\n` +
          (p.source === 'builtin'
            ? '\n注意：这是随应用分发的内置插件，删除后仓库工作区会少掉它的源码。'
            : ''),
        { confirmLabel: '移入回收站', danger: true },
      );
      if (!ok) return { ok: false, canceled: true };

      this.pluginBusy = p.id;
      const r = await window.cde.pluginRemove(p.id);
      if (r?.ok) this.applyPluginResponse(r);
      this.pluginBusy = null;
      return r;
    },

    /** 手动重扫插件目录（手动拷目录进来 / 装完插件后） */
    async reloadPlugins() {
      const r = await window.cde.pluginsReload?.();
      if (r?.ok) this.applyPluginResponse(r);
      return r ?? { ok: false, error: '当前环境不支持重扫' };
    },

    /** 安装插件：宿主弹目录选择框 → 复制进用户插件目录 → 重载。取消返回 { canceled: true } */
    async installPlugin() {
      this.pluginOpBusy = true;
      try {
        const r = await window.cde.pluginInstall?.();
        if (r?.ok) this.applyPluginResponse(r);
        return r ?? { ok: false, error: '当前环境不支持安装' };
      } finally {
        this.pluginOpBusy = false;
      }
    },

    /** 新建插件：脚手架 + 构建到用户插件目录（需要源码仓库环境） */
    async createPlugin(id, name) {
      this.pluginOpBusy = true;
      try {
        const r = await window.cde.pluginCreate?.(id, name);
        if (r?.ok) this.applyPluginResponse(r);
        return r ?? { ok: false, error: '当前环境不支持新建' };
      } finally {
        this.pluginOpBusy = false;
      }
    },

    /**
     * 在访达里打开插件目录 / 回收站。宿主返回 { ok, empty, error }：
     * 回收站为空时宿主会先把目录建出来（没删过插件前它并不存在）。
     */
    async revealTrash() {
      if (!this.pluginTrash) return { ok: false, error: '回收站路径未知' };
      return (await window.cde.revealPlugin(this.pluginTrash)) ?? { ok: false, error: '无响应' };
    },

    async enhance(appId) {
      const r = await window.cde.enhance(appId, {});
      // 宿主在会话建立时把「最近使用」落盘了，拉回来让首页快捷入口立刻跟上
      await this.loadPrefs();
      await this.refresh();
      return r;
    },

    async restore(appId) {
      await window.cde.restore(appId);
      await this.refresh();
    },

    /** 对一个会话的全部 target 重发注入 */
    async reinject(appId) {
      const r = await window.cde.reinject(appId);
      await this.refresh();
      return r;
    },

    /** 打开面板：激活目标应用并在其主视图里展开功能面板；失败由调用方降级为提示 */
    async openPanel(appId) {
      return (await window.cde.openPanel?.(appId)) ?? { ok: false, error: '当前环境不支持' };
    },

    async reveal(dir) {
      return (await window.cde.revealPlugin(dir)) ?? { ok: false, error: '无响应' };
    },

    // —— 应用页：置顶 / 最近使用（prefs.console.*，写入走 setPrefs 深合并、数组整体替换） ——

    isPinned(appId) {
      return (this.prefs.console.pinnedApps ?? []).includes(appId);
    },

    /** 置顶 / 取消置顶。置顶的排前面（新的在前），返回是否处于置顶态 */
    async togglePin(appId) {
      const cur = this.prefs.console.pinnedApps ?? [];
      const next = cur.includes(appId) ? cur.filter((id) => id !== appId) : [appId, ...cur];
      await this.setPrefs({ console: { pinnedApps: next } });
      return next.includes(appId);
    },

    /** 从「最近使用」里移除一条（不动置顶，也不影响应用本身） */
    async removeRecent(appId) {
      const next = (this.prefs.console.recentApps ?? []).filter((r) => r.id !== appId);
      await this.setPrefs({ console: { recentApps: next } });
    },

    // —— 主题（契约 §1 themes + §6 IPC setTheme） ——

    /** 当前实际主题（'dark' | 'light'） */
    resolvedTheme() {
      return resolveTheme(this.prefs.console.themeMode, this.themeSystemDark);
    },

    /** 把 prefs 的主题 / 强调色 / 模糊写到 <html> 的 data 属性与 --cde-blur 上 */
    applyTheme() {
      const resolved = applyThemeAttrs(document.documentElement, {
        mode: this.prefs.console.themeMode,
        accent: this.prefs.console.accent,
        systemDark: this.themeSystemDark,
      });
      this.applyBlur(this.prefs.console.blur);
      return resolved;
    },

    /** 只改 --cde-blur（拖动滑块时逐帧调用，不动 data 属性） */
    applyBlur(px) {
      const n = Number(px);
      const v = Number.isFinite(n) ? Math.max(0, Math.min(30, Math.round(n))) : 18;
      // 模糊强度（0..30）：控制台玻璃感直接吃这个值；面板的模糊在其偏好里独立设置
      document.documentElement.style.setProperty('--cde-blur', `${v}px`);
    },

   async loadPrefs() {
      try {
        const p = await window.cde.prefsGet?.();
        if (p) this.prefs = mergedPrefs(p);
      } catch {
        /* prefs IPC 未就绪（旧 preload）时用默认值显示 */
      }
      this.applyTheme();
      return this.prefs;
    },

    /** 乐观合并本地 → 持久化；返回合并后的完整 prefs */
    async setPrefs(patch) {
      this.prefs = deepMerge(this.prefs, patch ?? {});
      this.applyTheme();
      try {
        const p = await window.cde.prefsSet(patch ?? {});
        if (p) this.prefs = mergedPrefs(p);
        this.applyTheme();
      } catch {
        /* mock / IPC 异常不影响本地回显 */
      }
      return this.prefs;
    },

    /** 主题模式三选一：写 prefs + nativeTheme（auto→system），立即生效 */
    async setTheme(mode) {
      await this.setPrefs({ console: { themeMode: mode } });
      try {
        await window.cde.setTheme(mode === 'auto' ? 'system' : mode);
      } catch {
        /* ignore */
      }
      this.applyTheme();
    },

    // —— 系统服务 ——

    async loadLoginItem() {
      try {
        const r = await window.cde.getLoginItem?.();
        if (r) this.loginItem = !!r.enabled;
      } catch {
        /* ignore */
      }
    },

    async setLoginItem(enabled) {
      try {
        const r = await window.cde.setLoginItem?.(enabled);
        if (r) this.loginItem = !!r.enabled;
        return r;
      } catch {
        return null;
      }
    },

    /** 应用真图标（按需 + 缓存；拿不到返回 null，UI 回退首字母） */
    appIconOf(app) {
      const p = app?.path;
      if (!p) return null;
      if (p in this.appIcons) return this.appIcons[p];
      this.appIcons[p] = null;
      try {
        window.cde
          .appIcon?.(p)
          ?.then?.((url) => {
            this.appIcons[p] = url ?? null;
          })
          ?.catch?.(() => {});
      } catch {
        /* appIcon IPC 未就绪：保持首字母回退 */
      }
      return null;
    },

    /**
     * 宿主推送（事件驱动，性能优化）：主进程在状态变化时一次性推全量镜像
     * （status/logs/plugins/prefs）。没有这层，控制台只能靠高频轮询发现变化，
     * 挂机一天要空拉几万次 IPC。推送丢失由 start() 里的兜底轮询收敛。
     */
    applyPush(data) {
      if (!data) return;
      if (data.status) {
        this.status = data.status;
        this.sessions = data.status.sessions ?? [];
        this.orphans = data.status.orphans ?? [];
        this.connected = !!data.status.control;
      }
      if (Array.isArray(data.logs)) this.logs = data.logs.slice().reverse();
      if (data.plugins) this.applyPluginResponse(data.plugins);
      if (data.prefs) {
        this.prefs = mergedPrefs(data.prefs);
        this.applyTheme();
      }
    },

    start() {
      this.scan();
      this.loadPlugins();
      this.refresh();
      // 订阅宿主推送（mock / 旧宿主没有 onPush 时可选链兜底）
      this.offPush = window.cde.onPush?.((data) => this.applyPush(data)) ?? null;
      // 兜底轮询 15s：从 1.5s 降下来 —— 正常路径是推送，轮询只负责「推送失效也能收敛」
      this.timer = setInterval(() => this.refresh(), 15_000);
    },

    stop() {
      clearInterval(this.timer);
      this.offPush?.();
      this.offPush = null;
      offSystemTheme();
    },
  });

  // auto 模式跟随系统：系统明暗变化时重算 data-cde-theme
  const offSystemTheme = onSystemThemeChange((dark) => {
    store.themeSystemDark = dark;
    if (store.prefs.console.themeMode === 'auto') store.applyTheme();
  });

  instance = store;
  return store;
}
