// preload 必须是 CJS（沙箱约束）。通过 contextBridge 暴露最小 API 面。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cde', {
  status: () => ipcRenderer.invoke('cde:status'),
  scan: () => ipcRenderer.invoke('cde:scan'),
  enhance: (appId, opts) => ipcRenderer.invoke('cde:enhance', appId, opts),
  restore: (appId) => ipcRenderer.invoke('cde:restore', appId),
  reinject: (appId, targetId) => ipcRenderer.invoke('cde:reinject', appId, targetId),
  openPanel: (appId) => ipcRenderer.invoke('cde:openPanel', appId),
  plugins: () => ipcRenderer.invoke('cde:plugins'),
  pluginSetEnabled: (id, enabled) => ipcRenderer.invoke('cde:pluginSetEnabled', id, enabled),
  pluginRemove: (id) => ipcRenderer.invoke('cde:pluginRemove', id),
  pluginGrant: (id, decision) => ipcRenderer.invoke('cde:pluginGrant', id, decision),
  pluginsReload: () => ipcRenderer.invoke('cde:pluginsReload'),
  pluginInstall: () => ipcRenderer.invoke('cde:pluginInstall'),
  pluginCreate: (id, name) => ipcRenderer.invoke('cde:pluginCreate', { id, name }),
  logs: (n) => ipcRenderer.invoke('cde:logs', n),
  revealPlugin: (dir) => ipcRenderer.invoke('cde:revealPlugin', dir),
  confirmDanger: (title, detail) => ipcRenderer.invoke('cde:confirmDanger', { title, detail }),
  confirm: (title, detail, opts) => ipcRenderer.invoke('cde:confirm', { title, detail, ...(opts || {}) }),
  // —— v4 偏好与系统服务（契约 §6）——
  prefsGet: () => ipcRenderer.invoke('cde:prefsGet'),
  prefsSet: (patch) => ipcRenderer.invoke('cde:prefsSet', patch),
  setLoginItem: (enabled) => ipcRenderer.invoke('cde:setLoginItem', enabled),
  getLoginItem: () => ipcRenderer.invoke('cde:getLoginItem'),
  appIcon: (p) => ipcRenderer.invoke('cde:appIcon', p),
  logsExport: (text) => ipcRenderer.invoke('cde:logsExport', text),
  revealPath: (kind) => ipcRenderer.invoke('cde:revealPath', kind),
  openExternal: (url) => ipcRenderer.invoke('cde:openExternal', url),
  openDocs: () => ipcRenderer.invoke('cde:openDocs'),
  setTheme: (mode) => ipcRenderer.invoke('cde:setTheme', mode),
  themeSource: () => ipcRenderer.invoke('cde:themeSource'),
  notify: (title, body) => ipcRenderer.invoke('cde:notify', { title, body }),
  // 宿主事件推送（性能优化）：状态/日志/插件/偏好变化时主进程一次性推全量镜像，
  // 取代控制台 1.5s 盲轮询。返回注销函数；推送丢失由控制台的兜底轮询收敛。
  onPush: (cb) => {
    const handler = (_e, data) => {
      try {
        cb(data);
      } catch (e) {
        console.error('[cde] 推送处理失败:', e);
      }
    };
    ipcRenderer.on('cde:push', handler);
    return () => ipcRenderer.removeListener('cde:push', handler);
  },
});
