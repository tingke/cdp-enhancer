/**
 * 主题模式与强调色。
 *  - auto：跟随系统（控制台用 nativeTheme，浮层在被注入页里用 matchMedia）
 *  - dark / light：钉死
 */
export const THEME_MODES = ['auto', 'dark', 'light'];

export const ACCENTS = [
  { id: 'violet', label: '紫罗兰', from: '#7c3aed', to: '#6366f1' },
  { id: 'blue', label: '海蓝', from: '#2563eb', to: '#0891b2' },
  { id: 'emerald', label: '翡翠', from: '#059669', to: '#0d9488' },
  { id: 'rose', label: '玫瑰', from: '#e11d48', to: '#db2777' },
  { id: 'amber', label: '琥珀', from: '#d97706', to: '#ea580c' },
  { id: 'mono', label: '石墨', from: '#64748b', to: '#475569' },
];

export const DEFAULT_THEME_MODE = 'auto';
export const DEFAULT_ACCENT = 'violet';

export function normalizeThemeMode(mode) {
  return THEME_MODES.includes(mode) ? mode : DEFAULT_THEME_MODE;
}

export function normalizeAccent(id) {
  return ACCENTS.some((a) => a.id === id) ? id : DEFAULT_ACCENT;
}

/** 把模式解析成实际主题 */
export function resolveTheme(mode, systemPrefersDark) {
  const m = normalizeThemeMode(mode);
  if (m === 'auto') return systemPrefersDark ? 'dark' : 'light';
  return m;
}

export function nextThemeMode(mode) {
  const i = THEME_MODES.indexOf(normalizeThemeMode(mode));
  return THEME_MODES[(i + 1) % THEME_MODES.length];
}

export function systemPrefersDark() {
  try {
    return !!globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
  } catch {
    return false;
  }
}

/** 订阅系统主题变化；非浏览器环境返回空函数 */
export function onSystemThemeChange(cb) {
  try {
    const mq = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq?.addEventListener) return () => {};
    const handler = (e) => cb(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  } catch {
    return () => {};
  }
}

/**
 * 在根元素上应用主题属性：data-cde-theme（解析后的实际主题）+ data-cde-accent。
 * 返回实际主题。
 */
export function applyThemeAttrs(el, { mode, accent, systemDark } = {}) {
  const resolved = resolveTheme(mode, systemDark ?? systemPrefersDark());
  if (el) {
    el.setAttribute('data-cde-theme', resolved);
    el.setAttribute('data-cde-accent', normalizeAccent(accent));
  }
  return resolved;
}
