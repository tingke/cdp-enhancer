/**
 * 偏好持久化（契约 SPEC-v4-api §5，F4）。
 *
 * 落盘 `appSupport/ui-prefs.json`（0600），面板与控制台读写同一份：
 * 浮层走控制面 `GET/PUT /api/ui-prefs`，控制台走 IPC `cde:prefsGet/Set`，
 * 两边最终都汇到本模块的 loadPrefs / savePrefs。
 *
 * 落盘风格与附录 F 的 plugin-grants.json 一致：与 state.json 同级、JSON、
 * 写失败不致命；额外做原子写（tmp + rename）与 0600，偏好里可能有徽标位置
 * 这类不敏感但也无必要公开的数据，收紧权限只有好处没有成本。
 *
 * 目录解析顺序：显式参数 > 环境变量 CDE_PREFS_DIR > 系统默认
 * （与 main/util.js 的 appSupportDir() 同一定位；测试用前两者注入临时目录）。
 */
import fs from 'node:fs';
import path from 'node:path';
import platform from '../main/platform/index.js';

export const PREFS_DEFAULTS = {
  // 控制台自有外观（v4.1 起与面板解耦：各自控制各自的深浅与强调色）
  // lastTab / pinnedApps / recentApps 是控制台的「桌面态」：上次停留页、置顶应用、最近使用。
  console: {
    lastTab: 'home',
    themeMode: 'auto', // 'auto' | 'dark' | 'light'
    accent: 'violet',
    blur: 18, // 0..30
    /** 应用页置顶的 appId（按置顶先后，新的在前） */
    pinnedApps: [],
    /** 最近以增强模式打开的应用 [{ id, at }]，最新在前 */
    recentApps: [],
  },
  // 注入面板自有外观与几何
  panel: {
    width: 420,
    height: 600,
    activeTab: null,
    themeMode: 'auto',
    accent: 'violet',
    blur: 18,
    collapsed: false,
  },
  badge: { pos: 'br', left: null, top: null, right: 16, bottom: 16, hidden: false },
  shortcuts: { toggle: 'Mod+Shift+E' },
  notifications: true,
  openAtLogin: false,
};

/** 「最近使用」最多记多少个应用（首页快捷入口只取前几个，多留一些给排序用） */
export const RECENT_APPS_MAX = 12;

const watchers = new Set();

/** 偏好目录：显式参数 > CDE_PREFS_DIR > 与 appSupportDir() 相同的系统默认 */
export function prefsDir(explicit) {
  if (explicit) return explicit;
  if (process.env.CDE_PREFS_DIR) return process.env.CDE_PREFS_DIR;
  // 系统默认收口到平台层（darwin: ~/Library/Application Support；
  // win32: %APPDATA%；linux: XDG_CONFIG_HOME || ~/.config），与 main/util.js 同源
  return path.join(platform.appDataRoot(), 'cdp-enhancer');
}

export function prefsFile(explicit) {
  return path.join(prefsDir(explicit), 'ui-prefs.json');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 深合并（契约 §5：对象键合并、数组替换）。
 * 跳过 `__proto__` / `constructor` / `prototype`，偏好文件理论上只有本应用写，
 * 但 JSON.parse 不做原型净化，别把这条通道留给攻击面。
 */
export function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(PREFS_DEFAULTS));
}

/** 读原始 JSON；文件不存在 / 损坏 / 不是对象 → null（调用方回默认） */
function readRaw(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 读取偏好，与默认值深合并（补齐新增键；文件损坏回默认）。 */
/**
 * 旧 schema（顶层 themeMode / accent / blur）→ 新 schema（console.* / panel.* 各自持有）。
 * 迁移语义：旧值同时播种到两侧（当时的主题两边一致），之后各写各的、互不覆盖。
 */
function migrateLegacy(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (raw.themeMode === undefined && raw.accent === undefined && raw.blur === undefined) return raw;
  raw.console = { ...raw.console };
  raw.panel = { ...raw.panel };
  if (raw.console.themeMode === undefined) raw.console.themeMode = raw.themeMode;
  if (raw.console.accent === undefined) raw.console.accent = raw.accent;
  if (raw.console.blur === undefined) raw.console.blur = raw.blur;
  if (raw.panel.themeMode === undefined) raw.panel.themeMode = raw.themeMode;
  if (raw.panel.accent === undefined) raw.panel.accent = raw.accent;
  if (raw.panel.blur === undefined) raw.panel.blur = raw.blur;
  delete raw.themeMode;
  delete raw.accent;
  delete raw.blur;
  return raw;
}

export function loadPrefs(opts = {}) {
  const raw = migrateLegacy(readRaw(prefsFile(opts.dir)));
  if (!raw) return cloneDefaults();
  return sanitizeConsoleLists(deepMerge(cloneDefaults(), raw));
}

/**
 * 清洗控制台的两个列表字段。
 * 它们是整个偏好里仅有的数组：面板侧 PUT /api/ui-prefs 做深合并时数组整体替换，
 * 任何一方写坏形状（字符串、对象套数组…）都不该让控制台的「置顶 / 最近使用」整页崩掉。
 */
function sanitizeConsoleLists(prefs) {
  const c = prefs.console ?? (prefs.console = {});
  c.pinnedApps = [
    ...new Set(
      (Array.isArray(c.pinnedApps) ? c.pinnedApps : [])
        .filter((id) => typeof id === 'string' && id)
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
  c.recentApps = (Array.isArray(c.recentApps) ? c.recentApps : [])
    .filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && r.id)
    .map((r) => ({ id: r.id, at: typeof r.at === 'string' ? r.at : null }))
    // 同一应用只保留一条（取最新的那条：列表本身最新在前）
    .filter((r, i, all) => all.findIndex((x) => x.id === r.id) === i)
    .slice(0, RECENT_APPS_MAX);
  return prefs;
}

/**
 * 记一笔「最近使用」：该应用置顶去重、最新在前、超出上限截断。
 * 由宿主在增强会话建立时调用（控制台 IPC / 控制面 API / CLI 三条路都汇到这里），
 * 返回保存后的完整偏好。
 */
export function touchRecentApp(appId, opts = {}) {
  const id = typeof appId === 'string' ? appId.trim() : '';
  if (!id) return loadPrefs(opts);
  const cur = loadPrefs(opts).console.recentApps;
  const next = [
    { id, at: new Date().toISOString() },
    ...cur.filter((r) => r.id !== id),
  ].slice(0, RECENT_APPS_MAX);
  return savePrefs({ console: { recentApps: next } }, opts);
}

/**
 * 保存偏好：与当前值深合并 → 原子写（tmp + rename，0600）→ 通知观察者。
 * 返回合并后的完整值（GET/PUT /api/ui-prefs 与 cde:prefsSet 的响应体直接用它）。
 */
export function savePrefs(patch, opts = {}) {
  if (patch != null && !isPlainObject(patch)) throw new Error('prefs patch 必须是对象');
  const file = prefsFile(opts.dir);
  const next = deepMerge(loadPrefs(opts), patch ?? {});
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 原子写：先写同目录临时文件再 rename。中途崩溃最坏留下一个 tmp，不会留下半个 JSON。
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* 个别文件系统不支持 chmod，忽略 */
    }
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 忽略 */
    }
    throw e;
  }
  for (const cb of [...watchers]) {
    try {
      cb(next);
    } catch {
      /* 观察者异常不影响保存本身 */
    }
  }
  return next;
}

/**
 * 订阅保存事件（契约 §5：供主进程在保存后同步 nativeTheme / 登录项）。
 * 只在 savePrefs 成功后触发；返回注销函数。
 */
export function watchPrefs(cb) {
  if (typeof cb !== 'function') return () => {};
  watchers.add(cb);
  return () => watchers.delete(cb);
}
