/**
 * Electron 主进程入口。
 *
 * 职责：Tray 常驻、控制台窗口、控制面 + 会话 + 插件宿主的编排。
 * 复用与 CLI 完全相同的引擎模块 —— Electron 在这里只是外壳。
 */
// ⚠️ 启动时不要带 ELECTRON_RUN_AS_NODE=1（某些 Electron 宿主/沙箱会注入它）。
// 一旦带上，Electron 二进制会退化成纯 Node，裸说明符 'electron' 被解析成
// node_modules/electron（只导出二进制路径的 CJS 包），于是链接阶段直接抛：
//   SyntaxError: The requested module 'electron' does not provide an export named 'BrowserWindow'
// 用 scripts/launch.mjs 启动即可自动清掉这个变量。
import { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, nativeTheme, Notification, dialog, shell } from 'electron';

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { APP_NAME, APP_VERSION, CONTROL_PORT_DEFAULT, DOCS_URL } from '../shared/constants.js';
import { createLogger, tail } from '../shared/log.js';
import { loadPrefs, savePrefs, touchRecentApp, watchPrefs } from '../shared/prefs.js';
import { ControlPlane } from './control-plane.js';
import { SessionManager } from './session.js';
import { PluginHost } from './plugin-host.js';
import { appSupportDir } from './util.js';

const log = createLogger('electron');
const HERE = path.dirname(fileURLToPath(import.meta.url));
// dev: apps/desktop/resources ；打包后：app/resources（被 electron-builder 的 files 收进 asar）
const RESOURCES = path.join(app.getAppPath(), 'resources');
const isDev = !!process.env.CDE_DEV;
const IS_MAC = process.platform === 'darwin';

let win = null;
let tray = null;
let control = null;
let sessions = null;
let pluginHost = null;
let quitting = false;
/** appIcon 按 path 缓存（同一应用的图标不会变，没必要反复 getFileIcon） */
const iconCache = new Map();

/**
 * 源码仓库在位时才有 plugin-toolkit（scaffold + vite build）：控制台「新建插件」要用。
 * 打包后的应用里没有它 —— null = 还没探测，false = 不可用，对象 = 可用。
 */
let toolkit = null;
async function loadToolkit() {
  if (toolkit !== null) return toolkit;
  try {
    // dev：app.getAppPath() = apps/desktop，仓库根在上两级
    const root = path.resolve(app.getAppPath(), '..', '..');
    const lib = path.join(root, 'packages', 'plugin-toolkit', 'src', 'lib.js');
    const build = path.join(root, 'packages', 'plugin-toolkit', 'src', 'build.mjs');
    if (!fs.existsSync(lib) || !fs.existsSync(build)) return (toolkit = false);
    const [a, b] = await Promise.all([import(pathToFileURL(lib).href), import(pathToFileURL(build).href)]);
    toolkit = { ...a, ...b };
    log.info('plugin-toolkit 可用：控制台「新建插件」已启用');
  } catch (e) {
    log.warn(`plugin-toolkit 不可用，控制台「新建插件」停用: ${e.message}`);
    toolkit = false;
  }
  return toolkit;
}

/**
 * 「开发文档」：文档站可达就用浏览器打开；否则（仓库还没发布 / 离线）回退到仓库内的
 * docs/PLUGIN_DEV.md。之前直接 openExternal 一个占位地址，浏览器里是 404，
 * 用户看到的就是「点了没反应 / 打开了个无效网站」。
 */
async function openDocs() {
  const url = (process.env.CDE_DOCS_URL || DOCS_URL).trim();
  let remoteOk = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    remoteOk = res.ok;
  } catch {
    remoteOk = false;
  }
  if (remoteOk) {
    await shell.openExternal(url);
    return { ok: true, how: 'remote', target: url };
  }
  const root = path.resolve(app.getAppPath(), '..', '..');
  const local = ['docs/PLUGIN_DEV.md', 'website/plugin/index.md']
    .map((p) => path.join(root, p))
    .find((p) => fs.existsSync(p));
  if (local) {
    const err = await shell.openPath(local);
    if (!err) return { ok: true, how: 'local', target: local, remote: url };
    return { ok: false, error: `文档站不可达（${url}），本地文档也打不开：${err}` };
  }
  return {
    ok: false,
    error: `文档站不可达：${url}（源码仓库也不在位，没有本地文档可回退）`,
  };
}

/** 统一的 IPC 返回：插件列表 + 来源目录 + 是否可新建 */
function pluginsPayload(extra = {}) {
  return {
    plugins: pluginHost.list(),
    sources: pluginHost.sources(),
    trashDir: pluginHost.trashRoot,
    canCreate: toolkit !== null && !!toolkit,
    ...extra,
  };
}

// —— 控制台事件推送（性能优化：稳态 IPC 从「每 1.5s 全量拉取」降到「仅在变化时推一次」）——
//
// 原设计：控制台 setInterval 1.5s 拉 status + logs，每 6s 再拉一次插件（触发完整目录扫描）。
// 挂机一天 = ~5.7 万次 IPC + ~1.4 万次插件目录遍历，绝大多数返回值和上一次一模一样。
// 现设计：任何状态源变化（会话摘要 / 插件重载 / 偏好写入 / 日志）→ 300ms 防抖合并
// → 一次性 webContents.send('cde:push')。控制台保留 15s 兜底轮询，推送丢了也能收敛。

let consolePushTimer = null;
function scheduleConsolePush() {
  clearTimeout(consolePushTimer);
  consolePushTimer = setTimeout(() => {
    consolePushTimer = null;
    try {
      if (!win || win.isDestroyed()) return;
      const st = sessions.status();
      win.webContents.send('cde:push', {
        at: Date.now(),
        status: {
          version: APP_VERSION,
          control: control ? { origin: control.origin, token: control.token } : null,
          sessions: st.sessions,
          orphans: st.orphans,
        },
        logs: tail(120),
        plugins: pluginsPayload(),
        prefs: loadPrefs(),
      });
    } catch (e) {
      log.warn(`控制台推送失败: ${e.message}`);
    }
  }, 300);
}

/**
 * 把偏好落到系统侧：nativeTheme 主题与开机启动。
 * 启动时手动调一次，之后经 watchPrefs 在每次 savePrefs 后自动同步（契约 §5 / §7）。
 */
function applyPrefsSideEffects(prefs) {
  const mode = prefs.console?.themeMode === 'dark' || prefs.console?.themeMode === 'light' ? prefs.console.themeMode : 'system';
  if (nativeTheme.themeSource !== mode) {
    nativeTheme.themeSource = mode;
    log.info(`nativeTheme.themeSource = ${mode}`);
  }
  if (
    typeof prefs.openAtLogin === 'boolean' &&
    app.getLoginItemSettings().openAtLogin !== prefs.openAtLogin
  ) {
    app.setLoginItemSettings({ openAtLogin: prefs.openAtLogin });
    log.info(`开机启动 = ${prefs.openAtLogin}`);
  }
}

// 关键硬约束：不能开 App Sandbox，否则无法 spawn 其他应用 / 监听本地端口。
// electron-builder 配置里同样要保持关闭。
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess');

function createWindow() {
  // macOS 开 vibrancy：控制台 CSS 自己画半透明底，窗口背景必须带 alpha 玻璃才透得出来
  win = new BrowserWindow({
    width: 1040,
    height: 680,
    minWidth: 860,
    minHeight: 560,
    title: `${APP_NAME} v${APP_VERSION}`,
    backgroundColor: IS_MAC ? '#00000000' : '#0d0d0d',
    ...(IS_MAC ? { vibrancy: 'under-window' } : {}),
    titleBarStyle: 'hiddenInset',
    show: false,
    webPreferences: {
      preload: path.join(HERE, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (isDev) {
    win.loadURL('http://localhost:5183').catch(() => {
      win.loadFile(path.join(RESOURCES, 'console/index.html'));
    });
  } else {
    win.loadFile(path.join(RESOURCES, 'console/index.html'));
  }

  win.once('ready-to-show', () => win.show());

  // 调试用：CDE_SHOT=/path/to.png 启动后自动截一张控制台，用于无人值守验证渲染
  if (process.env.CDE_SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.CDE_SHOT, img.toPNG());
          log.info(`已截图 → ${process.env.CDE_SHOT}`);
        } catch (e) {
          log.error(`截图失败: ${e.message}`);
        }
      }, Number(process.env.CDE_SHOT_DELAY ?? 2500));
    });
  }

  // 关闭窗口 → 隐藏到 Tray，增强会话保持
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

let trayRebuildTimer = null;
/** 托盘菜单 150ms 防抖重建：会话/最近使用可能短时间连发多次变化 */
function scheduleTrayRebuild() {
  clearTimeout(trayRebuildTimer);
  trayRebuildTimer = setTimeout(rebuildTrayMenu, 150);
}

/** 最近使用的 appId → 展示名：扫描还没跑过就用 id 尾段友好化，不阻塞菜单构建 */
function recentAppLabel(id) {
  const hit = sessions?.findApp(id);
  if (hit?.name) return hit.name;
  const last = String(id).split('.').pop() || String(id);
  return last.replace(/[-_]+/g, ' ').replace(/(^|\s)\S/g, (c) => c.toUpperCase()) || id;
}

/**
 * 托盘快捷菜单（交互简化：不打开控制台就能完成高频动作）。
 *  - 快速增强：最近用过的应用一键再增强（enhance 内部自带扫描兜底，无需先进控制台）
 *  - 增强会话：一键打开面板 / 一键还原
 * 会话与最近使用变化时经 scheduleTrayRebuild 重建。
 */
function rebuildTrayMenu() {
  if (!tray) return;
  const items = [
    { label: '打开控制台', click: () => (win ? (win.show(), win.focus()) : createWindow()) },
    { type: 'separator' },
  ];
  try {
    const active = new Set(sessions ? [...sessions.sessions.keys()] : []);
    const recent = (loadPrefs().console.recentApps ?? []).filter((r) => !active.has(r.id)).slice(0, 3);
    if (recent.length) {
      items.push({ label: '快速增强', enabled: false });
      for (const r of recent) {
        items.push({
          label: `　${recentAppLabel(r.id)}`,
          click: () =>
            sessions
              .enhance(r.id)
              .then(() => {
                scheduleTrayRebuild();
                scheduleConsolePush();
              })
              .catch((e) => log.error(`托盘增强 ${r.id} 失败: ${e.message}`)),
        });
      }
    }
    if (sessions?.sessions.size) {
      items.push({ type: 'separator' }, { label: '增强会话', enabled: false });
      for (const s of sessions.sessions.values()) {
        items.push({
          label: `　面板：${s.app.name}`,
          click: () => sessions.openPanel(s.app.id).catch((e) => log.warn(`托盘打开面板失败: ${e.message}`)),
        });
        items.push({
          label: `　还原：${s.app.name}`,
          click: () =>
            sessions
              .restore(s.app.id)
              .then(() => {
                scheduleTrayRebuild();
                scheduleConsolePush();
              })
              .catch((e) => log.error(`托盘还原 ${s.app.id} 失败: ${e.message}`)),
        });
      }
    }
  } catch (e) {
    log.warn(`托盘菜单构建失败: ${e.message}`);
  }
  items.push({ type: 'separator' }, {
    label: '退出并还原全部增强',
    click: async () => {
      quitting = true;
      await sessions.restoreAll({ relaunch: true }).catch(() => {});
      app.quit();
    },
  });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  // 16x16 模板图：一个简单的方框 + 加号，避免引入二进制资源
  const icon = nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAmUlEQVQ4je2SsQ3CMBBFn5MUkAiQApIaJRugO0gBSQekgKSGpICkBiQDpICo3LwYyXJHfpK7u/9+O/yYxTym7QHnwLvA+7W2bojv+QO8C7xPa+vG+J4/AO/Cu7S2bozv+QPwLrxLa+vG+J4/As/Du7S2bozv+QPwLrxLchoAAABJRU5ErkJggg==',
  );
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip(`${APP_NAME} v${APP_VERSION}`);
  rebuildTrayMenu();
}

function registerIpc() {
  ipcMain.handle('cde:status', () => {
    const st = sessions.status();
    return {
      version: APP_VERSION,
      control: control ? { origin: control.origin, token: control.token } : null,
      sessions: st.sessions,
      orphans: st.orphans,
    };
  });

  ipcMain.handle('cde:scan', () => sessions.scan());

  ipcMain.handle('cde:enhance', async (_e, appId, opts) => {
    try {
      return await sessions.enhance(appId, opts ?? {});
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('cde:restore', async (_e, appId) => {
    try {
      return await sessions.restore(appId);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('cde:reinject', async (_e, appId, targetId) => {
    try {
      return await sessions.reinject(appId, targetId);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** 打开面板：激活目标应用并在其主视图里展开功能面板（控制台「打开面板」按钮） */
  ipcMain.handle('cde:openPanel', async (_e, appId) => {
    try {
      return await sessions.openPanel(appId);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('cde:plugins', async () => {
    if (!pluginHost) return { plugins: [], errors: [], sources: null, canCreate: false };
    try {
      const { errors } = await pluginHost.load();
      // list() 而不是 load() 的返回值：元数据里不含插件源码/产物，别让几十 KB 的
      // 模块内容每轮轮询都过一次 IPC。
      return pluginsPayload({ errors });
    } catch (err) {
      // load() 内部先 probeDev 再清 plugins：抛错时 plugins Map 还是上一次成功加载的
      // 内容，原样带回让控制台「列表不闪空 + 看得到错误」。
      log.warn(`插件扫描失败: ${err.message}`);
      return pluginsPayload({ errors: [`插件扫描失败: ${err.message}`] });
    }
  });

  ipcMain.handle('cde:pluginSetEnabled', async (_e, id, enabled) => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    try {
      const r = await pluginHost.setEnabled(id, enabled);
      return { ok: true, ...r, plugins: pluginHost.list(), sources: pluginHost.sources() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('cde:pluginRemove', async (_e, id) => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    try {
      const r = await pluginHost.remove(id);
      return { ok: true, ...r, plugins: pluginHost.list(), sources: pluginHost.sources() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** 手动重扫（装完插件 / 手动拷目录进来之后点一下） */
  ipcMain.handle('cde:pluginsReload', async () => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    try {
      const r = await pluginHost.reload();
      return { ok: true, ...pluginsPayload({ errors: r.errors ?? [] }) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /**
   * 安装插件：选一个含 manifest.json 的目录 → 复制进用户插件目录 → 重载。
   * 以前只能自己在访达里把目录拷进 appSupport/plugins，控制台没有任何入口。
   */
  ipcMain.handle('cde:pluginInstall', async () => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    const r = await dialog.showOpenDialog(win, {
      title: '选择插件目录',
      message: '选一个含 manifest.json 的插件目录，会被复制进用户插件目录（原目录不动）',
      defaultPath: pluginHost.userDir,
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
    try {
      const inst = await pluginHost.install(r.filePaths[0]);
      return { ok: true, ...inst, ...pluginsPayload() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** 新建插件：脚手架 + 构建到用户插件目录（需要源码仓库里的 plugin-toolkit） */
  ipcMain.handle('cde:pluginCreate', async (_e, { id, name } = {}) => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    const tk = await loadToolkit();
    if (!tk) return { ok: false, error: '「新建插件」需要源码仓库环境；打包版请用「安装插件」导入现成目录' };
    const pid = String(id ?? '').trim();
    try {
      const dir = path.join(pluginHost.userDir, pid);
      const made = tk.scaffoldPlugin({ dir, id: pid, name });
      await tk.buildPluginDir(dir, { id: made.id });
      const { errors } = await pluginHost.reload();
      log.info(`已新建插件 ${made.id} 并构建: ${dir}`);
      return { ok: true, id: made.id, name: made.name, dir, ...pluginsPayload({ errors }) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /** main-world 授权：允许 / 拒绝 / 撤销。decision 为 null 表示撤销（回到待授权）。 */
  ipcMain.handle('cde:pluginGrant', async (_e, id, decision) => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    try {
      const r = await pluginHost.setMainWorldGrant(id, decision);
      return { ok: true, ...r, plugins: pluginHost.list(), sources: pluginHost.sources(), grants: pluginHost.grants() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('cde:logs', (_e, n) => tail(n ?? 120));

  ipcMain.handle('cde:revealPlugin', async (_e, dir) => {
    // 只允许打开插件目录 / 回收站，避免渲染进程拿任意路径去开访达
    const allowed = [pluginHost?.trashRoot, ...(pluginHost?.dirs ?? [])].filter(Boolean);
    const target = path.resolve(String(dir ?? ''));
    if (!allowed.some((d) => target === path.resolve(d) || target.startsWith(path.resolve(d) + path.sep))) {
      log.warn(`拒绝打开插件目录之外的路径: ${target}`);
      return { ok: false, error: '只能打开插件目录 / 回收站' };
    }
    // 回收站在第一次删插件之前根本不存在，而 shell.openPath 对不存在的路径只会静默失败 ——
    // 这就是「打开回收站点了没反应」的根因（2026-12-25 真机：appSupport 下只有 plugins/ 没有 plugins-trash/）。
    // 回收站 → 现场建一个空目录再打开，并告诉渲染侧它是空的；插件目录不存在则是真异常，原样报错。
    const isTrash = !!pluginHost?.trashRoot && target === path.resolve(pluginHost.trashRoot);
    if (isTrash) {
      try {
        fs.mkdirSync(target, { recursive: true });
      } catch {
        /* 建不出来就走下面的存在性检查 */
      }
    }
    if (!fs.existsSync(target)) return { ok: false, error: `目录不存在: ${target}` };
    const err = await shell.openPath(target);
    if (err) {
      log.warn(`openPath 失败 ${target}: ${err}`);
      return { ok: false, error: err };
    }
    return { ok: true, empty: isTrash ? fs.readdirSync(target).length === 0 : false };
  });

  /** 通用确认框（危险操作前用）。不掺入「增强模式重启」那套文案。 */
  ipcMain.handle('cde:confirm', async (_e, { title, detail, confirmLabel, danger } = {}) => {
    const r = await dialog.showMessageBox(win, {
      type: danger ? 'warning' : 'question',
      buttons: ['取消', confirmLabel || '确定'],
      defaultId: 0,
      cancelId: 0,
      title: title || '确认',
      message: title || '确认',
      detail: detail ?? '',
    });
    return r.response === 1;
  });

  ipcMain.handle('cde:confirmDanger', async (_e, { title, detail }) => {
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['取消', '继续'],
      defaultId: 0,
      cancelId: 0,
      title,
      message: title,
      detail: `${detail ?? ''}\n\n目标应用会被优雅退出并以增强模式重新打开；若未授权「自动化」权限，将降级为强制退出（可能丢失未保存内容）。`,
    });
    return r.response === 1;
  });

  // —— v4 偏好与系统服务（契约 §6，console 消费）——

  ipcMain.handle('cde:prefsGet', () => loadPrefs());

  ipcMain.handle('cde:prefsSet', (_e, patch) => {
    // savePrefs 内部深合并 + 原子落盘；watchPrefs 里的 applyPrefsSideEffects
    // 会同步 nativeTheme / 登录项，这里不用重复处理
    return savePrefs(patch ?? {});
  });

  ipcMain.handle('cde:setLoginItem', (_e, enabled) => {
    app.setLoginItemSettings({ openAtLogin: !!enabled });
    const actual = app.getLoginItemSettings().openAtLogin;
    // 与 ui-prefs.json 保持同源：下次启动按同一状态恢复
    savePrefs({ openAtLogin: actual });
    return { ok: true, enabled: actual };
  });

  ipcMain.handle('cde:getLoginItem', () => ({ enabled: app.getLoginItemSettings().openAtLogin }));

  ipcMain.handle('cde:appIcon', async (_e, p) => {
    const file = String(p ?? '');
    if (!file) return null;
    if (iconCache.has(file)) return iconCache.get(file);
    try {
      const icon = await app.getFileIcon(file, { size: 'normal' });
      const url = icon.toDataURL();
      iconCache.set(file, url);
      return url;
    } catch (e) {
      log.warn(`getFileIcon 失败 ${file}: ${e.message}`);
      return null;
    }
  });

  ipcMain.handle('cde:logsExport', async (_e, text) => {
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const opts = {
      defaultPath: `cdp-enhancer-logs-${stamp}.txt`,
      filters: [{ name: 'Text', extensions: ['txt'] }],
    };
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(r.filePath, String(text ?? ''), 'utf8');
      return { ok: true, file: r.filePath };
    } catch (e) {
      log.error(`日志导出写入失败: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('cde:revealPath', async (_e, kind) => {
    // 白名单制：渲染进程只能要求打开这两个已知位置，拿任意路径开访达一律拒绝。
    // shared/log.js 目前只有内存环形缓冲、没有文件日志，'logs' 先与 appSupport 同址。
    let target = null;
    if (kind === 'appSupport' || kind === 'logs') target = appSupportDir();
    if (!target) return { ok: false, error: '未知位置' };
    const err = await shell.openPath(target);
    if (err) {
      log.warn(`openPath 失败 ${target}: ${err}`);
      return { ok: false, error: err };
    }
    return { ok: true, target };
  });

  ipcMain.handle('cde:openDocs', () => openDocs());

  ipcMain.handle('cde:openExternal', (_e, url) => {
    let u;
    try {
      u = new URL(String(url ?? ''));
    } catch {
      return false;
    }
    // 只放行 https 与本机调试用的 http —— 防止渲染进程被 XSS 后拉起任意 scheme
    const localHttp =
      u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
    if (u.protocol !== 'https:' && !localHttp) return false;
    shell.openExternal(u.toString());
    return true;
  });

  ipcMain.handle('cde:setTheme', (_e, mode) => {
    if (!['system', 'dark', 'light'].includes(mode)) mode = 'system';
    nativeTheme.themeSource = mode;
    // nativeTheme 的 'system' 对应 prefs 的 'auto'：写回同一份（console.themeMode，v4.1 起
    // 主题归在 console.* 下；写顶层 themeMode 会被 migrateLegacy 删掉、等于没写），重启后主题不漂移
    savePrefs({ console: { themeMode: mode === 'system' ? 'auto' : mode } });
    return nativeTheme.themeSource;
  });

  ipcMain.handle('cde:themeSource', () => nativeTheme.themeSource);

  ipcMain.handle('cde:notify', (_e, { title, body } = {}) => {
    if (loadPrefs().notifications === false) return false;
    const n = new Notification({ title: String(title ?? APP_NAME), body: String(body ?? '') });
    n.on('click', () => {
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });
    n.show();
    return true;
  });
}

app.whenReady().then(async () => {
  control = new ControlPlane();
  pluginHost = new PluginHost({ controlPlane: control });
  sessions = new SessionManager({ controlPlane: control, pluginHost });
  // 任何一条路（控制台 / 控制面 API / CLI）建立起增强会话，都记进「最近使用」（首页快捷入口）
  sessions.onSessionStarted = (app) => {
    try {
      touchRecentApp(app.id);
    } catch (e) {
      log.warn(`记录最近使用失败 ${app.id}: ${e.message}`);
    }
  };

  // 偏好先行：nativeTheme 与登录项要在窗口创建之前就位（契约 §7）。
  // 之后任何 savePrefs（IPC prefsSet / setTheme / setLoginItem、控制面 PUT /api/ui-prefs）
  // 都会经 watchPrefs 自动同步系统侧。
  // prefs 任何写入（控制台 / 注入面板 / CLI）都会经 savePrefs 落盘并触发这里：
  // 系统侧同步 + 向控制台窗口推送。推送是面板 ↔ 控制台主题同步的主通道（瞬时），
  // 控制台自身的 6s 轮询降级为兜底（2026-12-25 真机：面板切深色后控制台停在浅色，
  // 要再手动切一次才跟上——根因是控制台不感知面板的写入）。
  // 主题已与注入面板解耦（v4.1：console.* / panel.* 各自持有），这里只同步系统侧。
  watchPrefs(applyPrefsSideEffects);
  applyPrefsSideEffects(loadPrefs());

  // 偏好变化 → 注入面板实时广播 + 控制台镜像同步。防抖 200ms：拖模糊滑块会连发
  // 一串 savePrefs，合并成一次 evaluate 广播，而不是每个中间值都打一轮 CDP。
  let prefsPushTimer = null;
  watchPrefs((prefs) => {
    clearTimeout(prefsPushTimer);
    prefsPushTimer = setTimeout(() => {
      try {
        sessions?.broadcastPrefs(prefs);
      } catch (e) {
        log.debug(`偏好广播失败: ${e.message}`);
      }
      scheduleConsolePush();
    }, 200);
  });

  // 会话任何摘要变化 → 控制台推送 + 托盘菜单重建（300ms/150ms 各自防抖）
  sessions.onChange = () => {
    scheduleConsolePush();
    scheduleTrayRebuild();
  };

  // main-world 插件的运行时授权询问（R1.1）：系统对话框，允许 / 拒绝都会落盘。
  // 控制台窗口存在时附到窗口上（app-modal）并前置；窗口还没建出来时也照常可弹。
  pluginHost.confirmHook = async (plugin) => {
    const opts = {
      type: 'warning',
      buttons: ['允许（主世界）', '拒绝'],
      defaultId: 1,
      cancelId: 1,
      title: '插件请求主世界权限',
      message: `「${plugin.name}」请求以主世界模式运行`,
      detail:
        `插件 ${plugin.id} v${plugin.version}\n\n` +
        '主世界插件可以读写页面自身的 JS 变量与全局状态，风险高于普通插件（隔离世界）。\n' +
        '稍后可在控制台「插件」页更改此决定。',
    };
    if (win) {
      win.show();
      win.focus();
    }
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    return r.response === 0 ? 'granted' : 'denied';
  };

  control.context = {
    sessions,
    pluginHost,
    scan: () => sessions.scan(),
    emit: (msg) => log.info(`页面事件: ${JSON.stringify(msg).slice(0, 200)}`),
    shutdown: () => app.quit(),
  };

  try {
    await control.start(CONTROL_PORT_DEFAULT);
    log.info(`控制面 ${control.origin}`);
  } catch (e) {
    log.error(`控制面启动失败: ${e.message}`);
  }

  await loadToolkit();
  const { plugins, errors } = await pluginHost.load();
  pluginHost.getSessionsHook = () => sessions.status().sessions;
  // main 侧 live CDP 句柄（契约 §8）：声明 cdp 能力的插件经 ctx.cdp(appId) 取到
  pluginHost.getCdpHook = (appId) => sessions.getCdpHandle(appId);
  control.pluginErrors = errors;
  await pluginHost.startMain();
  sessions.enableHotReload();
  // enableHotReload 已把 pluginHost.onReload 用作「全量重注入」；包一层而不是覆盖，
  // 让插件热重载同时驱动控制台推送与托盘重建（改动立刻可见，不用等轮询兜底）。
  const hotReloadSessions = pluginHost.onReload;
  pluginHost.onReload = () => {
    hotReloadSessions?.();
    scheduleConsolePush();
    scheduleTrayRebuild();
  };
  if (errors.length) log.warn(`插件校验失败: ${errors.join(' | ')}`);
  log.info(`已加载 ${plugins.length} 个插件`);

  // 对账上次崩溃留下的增强态：进程还活着就把注入摘干净并记下来
  try {
    const orphans = await sessions.reconcile();
    if (orphans.length) log.warn(`有 ${orphans.length} 个上次未正常退出的增强需要处理，见控制台`);
  } catch (e) {
    log.error(`增强态对账失败: ${e.message}`);
  }

  registerIpc();
  createTray();
  createWindow();
});

app.on('before-quit', async (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  // 退出时清理注入（不强制重启目标应用，交给用户选择）。
  // 目标应用的 view 可能半死（每次 CDP 调用都要等超时），
  // 串行清理多个 target 会拖到分钟级 —— 给整个清理阶段一个硬性期限，到期强制退出。
  await Promise.race([
    sessions.restoreAll({ relaunch: false }).catch(() => {}),
    new Promise((r) =>
      setTimeout(() => {
        log.warn('退出清理超时（8s），跳过剩余清理强制退出');
        r();
      }, 8000)
    ),
  ]);
  pluginHost?.stopWatch();
  await pluginHost?.stopMain().catch(() => {});
  await control?.stop().catch(() => {});
  app.exit(0);
});

app.on('window-all-closed', () => {
  // Tray 常驻：不退出
});

/**
 * 宿主自监控（性能取证）。
 *
 * 背景：用户反馈「挂机一段时间后 CPU 100%」，但事后进程已退出、现场丢失，
 * 没有任何数据能说明主进程当时在忙什么。这条 60s 心跳给出两类证据：
 *  1. cpuUsage 增量 → 本进程在该窗口内的平均 CPU 占用（超过 20% 单核记 WARN）；
 *  2. 心跳间隔比标称值多出来的部分 → 主进程被同步任务占住的时间（>500ms 记 WARN）。
 * WARN 里顺带带上堆大小：内存持续增长 → GC 抖动也会表现为 CPU 飙高。
 */
let lagT0 = process.hrtime.bigint();
let cpuPrev = process.cpuUsage();
setInterval(() => {
  const t1 = process.hrtime.bigint();
  const lagMs = Number(t1 - lagT0) / 1e6 - 60_000;
  lagT0 = t1;
  if (lagMs > 500) {
    log.warn(`事件循环卡顿 ${lagMs.toFixed(0)}ms（阈值 500ms）——主进程被同步任务占住，检查该时间点附近的高频操作`);
  }

  // process.cpuUsage(prev) 返回相对 prev 的增量；随后重置基线到当前时刻
  const cpuDelta = process.cpuUsage(cpuPrev);
  cpuPrev = process.cpuUsage();
  const totalUs = cpuDelta.user + cpuDelta.system;
  const cpuPct = (totalUs / 1e6 / 60) * 100;
  if (cpuPct > 20) {
    const heapMb = (process.memoryUsage().heapUsed / 1048576).toFixed(1);
    log.warn(
      `宿主主进程 CPU ${cpuPct.toFixed(0)}%（60s 窗口均值，单核）· heap ${heapMb}MB —— ` +
        `持续偏高请抓取 /api/logs 与活动监视器里具体哪个 Helper 在烧`,
    );
  }
}, 60_000).unref?.();

// —— 崩溃兜底（可靠性）——
// 之前的「CPU 100% 后进程没了」没有任何现场：主进程若因未捕获异常退出，
// 内存日志环随之蒸发，事后完全无从排查。这里把每次未捕获异常/拒绝同时
// 落一份到 appSupport/crash-log.ndjson（磁盘）并记进内存环（控制台可见）。
// 注册 uncaughtException 处理器后进程不再默认退出：宁可带着错误继续跑
// （会话与还原链路还在），也不无声消失留下敞开的调试端口。
function appendCrashLog(kind, err) {
  try {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      kind,
      message: String(err?.message ?? err ?? '').slice(0, 500),
      stack: String(err?.stack ?? '').slice(0, 2000),
    });
    fs.appendFileSync(path.join(appSupportDir(), 'crash-log.ndjson'), `${line}\n`);
  } catch {
    /* 落盘失败只保留内存环里的记录 */
  }
}

process.on('unhandledRejection', (reason) => {
  log.error(`未处理的 Promise 拒绝: ${String(reason?.message ?? reason).slice(0, 300)}`);
  appendCrashLog('unhandledRejection', reason);
});

process.on('uncaughtException', (err) => {
  log.error(`未捕获异常（进程保持运行以保全增强会话）: ${String(err?.stack ?? err).slice(0, 500)}`);
  appendCrashLog('uncaughtException', err);
});
