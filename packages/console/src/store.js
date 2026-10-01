import { reactive } from 'vue';

/** 控制台状态。全部数据经 preload 的 window.cde 走 IPC，不走 HTTP。 */
export function useStore() {
  const store = reactive({
    status: {},
    apps: [],
    plugins: [],
    pluginErrors: [],
    /** 插件目录 / 回收站入口（由主进程给出，渲染进程不自己拼路径） */
    pluginTrash: null,
    /** 正在启用/停用/删除的插件 id */
    pluginBusy: null,
    logs: [],
    sessions: [],
    /** 上次未正常退出遗留的增强态 */
    orphans: [],
    loading: true,
    busy: null,
    connected: false,
    pluginCount: 0,
    timer: null,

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
    },

    async scan() {
      this.loading = true;
      const apps = await window.cde.scan();
      this.apps = apps ?? [];
      this.loading = false;
    },

    async loadPlugins() {
      const r = await window.cde.plugins();
      if (r) {
        this.plugins = r.plugins ?? [];
        this.pluginErrors = r.errors ?? [];
        this.pluginTrash = r.trashDir ?? null;
        this.pluginCount = this.plugins.filter((p) => p.enabled).length;
      }
    },

    /** 启用 / 停用。宿主会把改动推到所有已打开的会话（重注入）。 */
    async setPluginEnabled(p, enabled) {
      this.pluginBusy = p.id;
      const r = await window.cde.pluginSetEnabled(p.id, enabled);
      if (r?.ok) {
        this.plugins = r.plugins ?? [];
        this.pluginCount = this.plugins.filter((x) => x.enabled).length;
      }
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
      if (r?.ok) {
        this.plugins = r.plugins ?? [];
        this.pluginCount = this.plugins.filter((x) => x.enabled).length;
      }
      this.pluginBusy = null;
      return r;
    },

    revealTrash() {
      if (this.pluginTrash) window.cde.revealPlugin(this.pluginTrash);
    },

    async enhance(appId) {
      await window.cde.enhance(appId, {});
      await this.refresh();
    },

    async restore(appId) {
      await window.cde.restore(appId);
      await this.refresh();
    },

    reveal(dir) {
      window.cde.revealPlugin(dir);
    },

    start() {
      this.scan();
      this.loadPlugins();
      this.refresh();
      this.timer = setInterval(() => this.refresh(), 1500);
    },

    stop() {
      clearInterval(this.timer);
    },
  });

  return store;
}
