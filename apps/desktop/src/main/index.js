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
import { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, dialog, shell } from 'electron';

import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { APP_NAME, APP_VERSION, CONTROL_PORT_DEFAULT } from '../shared/constants.js';
import { createLogger, tail } from '../shared/log.js';
import { ControlPlane } from './control-plane.js';
import { SessionManager } from './session.js';
import { PluginHost } from './plugin-host.js';

const log = createLogger('electron');
const HERE = path.dirname(fileURLToPath(import.meta.url));
// dev: apps/desktop/resources ；打包后：app/resources（被 electron-builder 的 files 收进 asar）
const RESOURCES = path.join(app.getAppPath(), 'resources');
const isDev = !!process.env.CDE_DEV;

let win = null;
let tray = null;
let control = null;
let sessions = null;
let pluginHost = null;
let quitting = false;

// 关键硬约束：不能开 App Sandbox，否则无法 spawn 其他应用 / 监听本地端口。
// electron-builder 配置里同样要保持关闭。
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess');

function createWindow() {
  win = new BrowserWindow({
    width: 880,
    height: 640,
    minWidth: 720,
    minHeight: 520,
    title: `${APP_NAME} v${APP_VERSION}`,
    backgroundColor: '#0d0d0d',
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

function createTray() {
  // 16x16 模板图：一个简单的方框 + 加号，避免引入二进制资源
  const icon = nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAmUlEQVQ4je2SsQ3CMBBFn5MUkAiQApIaJRugO0gBSQekgKSGpICkBiQDpICo3LwYyXJHfpK7u/9+O/yYxTym7QHnwLvA+7W2bojv+QO8C7xPa+vG+J4/AO/Cu7S2bozv+QPwLrxLa+vG+J4/As/Du7S2bozv+QPwLrxLchoAAABJRU5ErkJggg==',
  );
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip(`${APP_NAME} v${APP_VERSION}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开控制台', click: () => (win ? (win.show(), win.focus()) : createWindow()) },
      { type: 'separator' },
      {
        label: '退出并还原全部增强',
        click: async () => {
          quitting = true;
          await sessions.restoreAll({ relaunch: true }).catch(() => {});
          app.quit();
        },
      },
    ]),
  );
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

  ipcMain.handle('cde:plugins', async () => {
    if (!pluginHost) return { plugins: [], errors: [] };
    const { errors } = await pluginHost.load();
    // list() 而不是 load() 的返回值：元数据里不含插件源码/产物，别让几十 KB 的
    // 模块内容每轮轮询都过一次 IPC。
    return { plugins: pluginHost.list(), errors, trashDir: pluginHost.trashRoot };
  });

  ipcMain.handle('cde:pluginSetEnabled', async (_e, id, enabled) => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    try {
      const r = await pluginHost.setEnabled(id, enabled);
      return { ok: true, ...r, plugins: pluginHost.list() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('cde:pluginRemove', async (_e, id) => {
    if (!pluginHost) return { ok: false, error: '插件宿主未就绪' };
    try {
      const r = await pluginHost.remove(id);
      return { ok: true, ...r, plugins: pluginHost.list() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('cde:logs', (_e, n) => tail(n ?? 120));

  ipcMain.handle('cde:revealPlugin', (_e, dir) => {
    // 只允许打开插件目录 / 回收站，避免渲染进程拿任意路径去开访达
    const allowed = [pluginHost?.trashRoot, ...(pluginHost?.dirs ?? [])].filter(Boolean);
    const target = path.resolve(String(dir ?? ''));
    if (!allowed.some((d) => target === path.resolve(d) || target.startsWith(path.resolve(d) + path.sep))) {
      log.warn(`拒绝打开插件目录之外的路径: ${target}`);
      return false;
    }
    shell.openPath(target);
    return true;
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
}

app.whenReady().then(async () => {
  control = new ControlPlane();
  pluginHost = new PluginHost({ controlPlane: control });
  sessions = new SessionManager({ controlPlane: control, pluginHost });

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

  const { plugins, errors } = await pluginHost.load();
  pluginHost.getSessionsHook = () => sessions.status().sessions;
  await pluginHost.startMain();
  sessions.enableHotReload();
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
