// preload 必须是 CJS（沙箱约束）。通过 contextBridge 暴露最小 API 面。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cde', {
  status: () => ipcRenderer.invoke('cde:status'),
  scan: () => ipcRenderer.invoke('cde:scan'),
  enhance: (appId, opts) => ipcRenderer.invoke('cde:enhance', appId, opts),
  restore: (appId) => ipcRenderer.invoke('cde:restore', appId),
  reinject: (appId, targetId) => ipcRenderer.invoke('cde:reinject', appId, targetId),
  plugins: () => ipcRenderer.invoke('cde:plugins'),
  pluginSetEnabled: (id, enabled) => ipcRenderer.invoke('cde:pluginSetEnabled', id, enabled),
  pluginRemove: (id) => ipcRenderer.invoke('cde:pluginRemove', id),
  logs: (n) => ipcRenderer.invoke('cde:logs', n),
  revealPlugin: (dir) => ipcRenderer.invoke('cde:revealPlugin', dir),
  confirmDanger: (title, detail) => ipcRenderer.invoke('cde:confirmDanger', { title, detail }),
  confirm: (title, detail, opts) => ipcRenderer.invoke('cde:confirm', { title, detail, ...(opts || {}) }),
});
