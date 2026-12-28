<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Icon } from '@cdp-enhancer/ui/vue';
import { resolveIcon } from '@cdp-enhancer/ui/icons';
import { ACCENTS } from '@cdp-enhancer/ui/themes';
import { useStore } from './store.js';

const store = useStore();

/* ============================== 导航（location.hash 深链） ============================== */

const PAGES = [
  { id: 'home', label: '首页', icon: 'home' },
  { id: 'apps', label: '应用', icon: 'app-window' },
  { id: 'plugins', label: '插件', icon: 'puzzle' },
  { id: 'theme', label: '主题', icon: 'palette' },
  { id: 'settings', label: '设置', icon: 'settings' },
  { id: 'logs', label: '日志', icon: 'scroll-text' },
];
const PAGE_SET = new Set(PAGES.map((p) => p.id));

function tabFromHash() {
  const h = location.hash.replace(/^#/, '');
  return PAGE_SET.has(h) ? h : 'home';
}
const tab = ref(tabFromHash());
const onHash = () => {
  tab.value = tabFromHash();
};
function go(id) {
  if (location.hash === `#${id}`) tab.value = id;
  else location.hash = `#${id}`;
}

/* 无 hash 时恢复上次停留的页（prefs.console.lastTab，契约 §5） */
onMounted(() => {
  store.start();
  if (!location.hash) {
    const last = store.prefs.console?.lastTab;
    if (PAGE_SET.has(last)) location.hash = `#${last}`;
  }
});
watch(tab, (id) => {
  if (store.prefs.console?.lastTab !== id) store.setPrefs({ console: { lastTab: id } });
});
onBeforeUnmount(() => {
  window.removeEventListener('hashchange', onHash);
  window.removeEventListener('keydown', onKeydown);
  store.stop();
});
window.addEventListener('hashchange', onHash);

/* Esc 关闭弹层（目前只有「新建插件」表单） */
function onKeydown(e) {
  if (e.key === 'Escape' && newPlugin.value) closeNewPlugin();
}
window.addEventListener('keydown', onKeydown);

const pageMeta = computed(() => {
  const meta = {
    home: { title: '首页', sub: '增强概览' },
    apps: { title: '应用', sub: '扫描到的 Chromium / Electron 应用' },
    plugins: { title: '插件', sub: '内置目录 + 用户目录，装完即生效' },
    theme: { title: '主题', sub: '外观即时生效并持久化' },
    settings: { title: '设置', sub: '系统行为与数据' },
    logs: { title: '日志', sub: '宿主运行日志（内存缓冲）' },
  };
  return meta[tab.value];
});

/* ============================== toast ============================== */

const toast = ref(null);
let toastTimer = null;
function showToast(msg, kind = 'info', ms = 3600) {
  toast.value = { msg, kind };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = null), ms);
}

/* ============================== 通用映射 ============================== */

/* 能力芯片文案（契约 SPEC §9）：字母翻译成人话 + 风险色 low=ok / mid=info / high=err */
const CAP_CHIP = {
  'page.dom': ['读写页面 DOM', 'mid'],
  'page.main': ['主世界执行', 'high'],
  'page.css': ['注入页面样式', 'mid'],
  'ui.panel': ['独立浮层 / 提示', 'low'],
  'ui.menu': ['功能面板页 / 快捷操作', 'low'],
  shortcut: ['注册快捷键', 'low'],
  storage: ['插件私有存储', 'low'],
  net: ['网络请求', 'mid'],
  cdp: ['驱动宿主 CDP', 'high'],
  fs: ['访问文件系统', 'high'],
};
function capChips(caps) {
  return (caps ?? []).map((c) => ({ cap: c, label: CAP_CHIP[c]?.[0] ?? c, risk: CAP_CHIP[c]?.[1] ?? 'mid' }));
}

/** manifest.match → 人类可读的注入范围标签；未声明（空对象=任意应用）返回空数组不展示 */
function matchChips(p) {
  const m = p.match ?? {};
  const out = [];
  if (m.bundleId) out.push(`bundleId≈${m.bundleId}`);
  if (m.name) out.push(`name≈${m.name}`);
  if (m.host) out.push(`host≈${m.host}`);
  return out;
}

/* 等级 → 人话徽标（DESIGN §3.1；字母与 reason 放 tooltip） */
const GRADE_BADGE = {
  B: '已开调试端口 · 零重启',
  A: '可增强',
  C: '不支持',
};
function gradeBadge(a) {
  return GRADE_BADGE[a?.grade] ?? '不支持';
}

function kernelLabel(a) {
  if (!a) return '';
  if (a.electron) return `Electron ${a.electron}`;
  if (a.kernel === 'chromium') return `Chromium ${a.chromium ?? ''}`;
  if (a.kernel === 'cef') return `CEF ${a.chromium ?? ''}`;
  if (a.kernel === 'nwjs') return 'NW.js';
  return a.kernel ?? '';
}

/* 面板快捷键的展示形态：Mod+Shift+E → ⌘⇧E */
function prettyCombo(combo) {
  return String(combo ?? '')
    .split('+')
    .map((k) => ({ Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃' })[k] ?? k)
    .join('');
}

/* ============================== 首页 ============================== */

const statControl = computed(() => store.status.control?.origin ?? null);

const enhancedCards = computed(() =>
  store.sessions.map((s) => ({ ...s, app: store.apps.find((a) => a.id === s.appId) ?? null })),
);

/** 相对时间：刚刚 / 5 分钟前 / 3 小时前 / 2 天前 / 12-20 */
function relTime(at) {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return '';
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} 天前`;
  return new Date(t).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

const RECENT_LIMIT = 6;
/**
 * 首页快捷入口：最近以增强模式打开过的应用（宿主在会话建立时记进 prefs.console.recentApps），
 * 再补上置顶但不在最近里的；两者都没有时退回「前 4 个可增强应用」。
 * 应用被卸载（扫描不到了）的记录直接跳过，不显示死条目。
 */
const quickEntries = computed(() => {
  const recentRecs = store.prefs.console.recentApps ?? [];
  const pinnedIds = store.prefs.console.pinnedApps ?? [];
  const byId = new Map(store.apps.map((a) => [a.id, a]));
  const ok = (a) => !!a && !a.isSelf;
  const recent = recentRecs
    .filter((r) => ok(byId.get(r.id)))
    .map((r) => ({ app: byId.get(r.id), at: r.at, recent: true, pinned: pinnedIds.includes(r.id) }));
  const pinnedExtras = pinnedIds
    .filter((id) => ok(byId.get(id)) && !recentRecs.some((r) => r.id === id))
    .map((id) => ({ app: byId.get(id), at: null, recent: false, pinned: true }));
  const list = [...recent, ...pinnedExtras].slice(0, RECENT_LIMIT);
  if (list.length) return list;
  // 没有任何记录：退回旧行为（前 4 个可增强应用）
  return store.apps
    .filter((a) => (a.grade === 'A' || a.grade === 'B') && !a.isSelf && !store.enhanced(a.id))
    .slice(0, 4)
    .map((a) => ({ app: a, at: null, recent: false, pinned: pinnedIds.includes(a.id) }));
});
const quickTitle = computed(() => {
  if (quickEntries.value.some((e) => e.recent)) return '最近使用';
  return quickEntries.value.some((e) => e.pinned) ? '已置顶' : '可增强';
});

/** 点快捷卡：增强中 → 提示怎么开面板；不支持 → 去应用页看原因；其余 → 直接走增强流程（含确认框） */
async function openQuick(e) {
  const a = e.app;
  if (store.enhanced(a.id)) {
    const s = store.sessions.find((x) => x.appId === a.id);
    if (s) openPanelHint(s);
    return;
  }
  if (a.grade === 'C') {
    go('apps');
    return;
  }
  await enhanceApp(a);
}

function openPanelHint(s) {
  showToast(`在「${s.name}」窗口右下角点击徽标，或按 ${prettyCombo(store.prefs.shortcuts?.toggle)} 呼出增强面板`);
}

/**
 * 「打开面板」：直接在目标应用里展开功能面板（宿主先激活应用，再经 CDP
 * 调页面里的注册表 open()）。失败才退回旧的指引提示 —— 面板可能在那个
 * 应用里根本没注入成功，用户得知道去哪点。
 */
async function openSessionPanel(s) {
  const r = await store.openPanel(s.appId);
  if (r?.ok) {
    showToast(`已在「${s.name}」展开功能面板`);
    return;
  }
  openPanelHint(s);
  if (r?.error) showToast(r.error, 'warn', 6000);
}

async function reinjectSession(s) {
  store.busy = s.appId;
  try {
    const r = await store.reinject(s.appId);
    // 失败必须带上第一条真实原因 —— 之前只有一个光秃秃的「失败」，
    // 用户无从判断是断连、节流还是页面本身的问题。
    const firstErr = (r?.results ?? []).map((x) => x.error).find(Boolean) ?? r?.error ?? null;
    showToast(
      r?.ok ? `已重新注入 ${s.name}（${s.targets.length} 个页面）` : `重注入 ${s.name} 失败${firstErr ? `：${firstErr}` : ''}`,
      r?.ok ? 'ok' : 'err',
      r?.ok ? 3600 : 8000,
    );
  } catch (e) {
    showToast(`重注入失败：${e.message}`, 'err');
  }
  store.busy = null;
}

async function restoreSession(s) {
  store.busy = s.appId;
  await store.restore(s.appId);
  store.busy = null;
  showToast(`已还原 ${s.name} 为普通模式`);
}

async function restoreOrphan(o) {
  store.busy = o.appId;
  await store.restore(o.appId);
  store.busy = null;
  showToast(`已还原 ${o.name} 为普通模式`);
}

/* ============================== 应用页 ============================== */

const keyword = ref('');
const expanded = ref(null);
function toggleExpand(id) {
  expanded.value = expanded.value === id ? null : id;
}

const filteredApps = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  const list = store.apps.filter(
    (a) =>
      !kw ||
      a.name.toLowerCase().includes(kw) ||
      (a.bundleId ?? '').toLowerCase().includes(kw) ||
      (a.electron ?? '').toString().includes(kw),
  );
  // 置顶的排最前（按置顶先后，新的在前），其余保持扫描顺序（B → A → C，再按名称）。
  // 用 1e9 而不是 Infinity：Infinity - Infinity = NaN 会让未置顶项之间的比较失效。
  const pinned = store.prefs.console.pinnedApps ?? [];
  const rank = (id) => {
    const i = pinned.indexOf(id);
    return i === -1 ? 1e9 : i;
  };
  return [...list].sort((x, y) => rank(x.id) - rank(y.id));
});

async function scanApps() {
  await store.scan();
  showToast(`扫描完成：${store.apps.length} 个应用`);
}

async function enhanceApp(a) {
  const ok = await window.cde.confirmDanger(
    `以增强模式打开 ${a.name}`,
    a.browser
      ? `${a.name} 将被优雅退出并以调试参数重新打开。\n\n注意：这是浏览器，重启后会带着你的全部登录态、扩展与已打开的标签页；调试端口没有任何鉴权，本机任意进程都能接管这个实例。`
      : `${a.name} 将被优雅退出并以调试参数重新打开。`,
  );
  if (!ok) return;
  store.busy = a.id;
  await store.enhance(a.id);
  store.busy = null;
  showToast(`已增强 ${a.name}`);
}

async function restoreApp(a) {
  store.busy = a.id;
  await store.restore(a.id);
  store.busy = null;
  showToast(`已还原 ${a.name} 为普通模式`);
}

async function togglePin(a) {
  const on = await store.togglePin(a.id);
  showToast(on ? `已置顶 ${a.name}：应用页排到最前，首页快捷入口也会带上它` : `已取消置顶 ${a.name}`);
}

/* ============================== 插件页 ============================== */

/* manifest 的 feature.icon / icon：图标名或内联 SVG；都没有 → puzzle */
function pluginIconSvg(p) {
  return resolveIcon(p.feature?.icon ?? p.icon);
}

const pluginStats = computed(() => ({
  total: store.plugins.length,
  on: store.pluginCount,
  off: store.plugins.length - store.pluginCount,
}));

/**
 * 按来源分组：用户目录的在前（这是用户自己能增删的那批），内置的在后。
 * 之前是一股脑平铺、只靠一枚「内置」小标签区分，看不出「插件从两个目录来」这件事。
 */
const pluginGroups = computed(() => {
  const groups = [
    {
      id: 'user',
      title: '我的插件',
      note: '用户目录 · 可增删',
      items: [],
      empty: '还没有自己的插件：「安装插件」导入一个现成的插件目录，或「新建插件」生成骨架。',
    },
    { id: 'builtin', title: '内置插件', note: '随应用分发 · 同名 id 时优先', items: [], empty: null },
  ];
  for (const p of store.plugins) (p.source === 'builtin' ? groups[1] : groups[0]).items.push(p);
  return groups.filter((g) => g.items.length || g.empty);
});

async function togglePlugin(p) {
  const r = await store.setPluginEnabled(p, !p.enabled);
  showToast(r?.ok ? `${r.enabled ? '已启用' : '已停用'} ${p.name}（已推送到活动会话）` : `操作失败${r?.error ? `：${r.error}` : ''}`, r?.ok ? 'ok' : 'err');
}

async function grantPlugin(p, decision) {
  const r = await store.setPluginGrant(p, decision);
  if (r?.ok) {
    const label = decision === 'granted' ? '已允许主世界' : decision === 'denied' ? '已拒绝主世界' : '已撤销主世界决定';
    showToast(`${p.name}：${label}`);
  }
}

/** 开发文档：宿主先探活文档站，不可达（仓库还没发布 / 离线）时回退到仓库内的本地文档 */
async function openDocs() {
  const r = await window.cde.openDocs?.();
  if (r?.how === 'remote') showToast('已在浏览器打开开发文档');
  else if (r?.how === 'local') showToast(`文档站暂不可达，已打开仓库内的 ${r.target.split('/').pop()}`, 'warn', 5000);
  else showToast(r?.error ?? '打开开发文档失败', 'err', 6000);
}

/** 打开回收站：目录在第一次删插件前并不存在，宿主会现场建一个空的并告诉我们 */
async function openTrash() {
  const r = await store.revealTrash();
  if (!r?.ok) showToast(`打开回收站失败：${r?.error ?? '未知错误'}`, 'err');
  else if (r.empty) showToast('回收站是空的（还没删过插件）');
}

async function revealDir(dir) {
  if (!dir) return;
  const r = await store.reveal(dir);
  if (!r?.ok) showToast(`打开目录失败：${r?.error ?? '未知错误'}`, 'err');
}

/** 安装插件：宿主弹目录选择框，取消不提示 */
async function installPlugin() {
  const r = await store.installPlugin();
  if (!r || r.canceled) return;
  if (!r.ok) {
    showToast(`安装失败：${r.error}`, 'err', 6000);
    return;
  }
  const tail = r.replaced ? '（旧版已移入回收站）' : '';
  if (r.errors?.length) showToast(`已安装「${r.name}」${tail}，但有校验问题：${r.errors[0]}`, 'warn', 7000);
  else showToast(`已安装「${r.name}」${tail}`, 'ok');
}

async function reloadPlugins() {
  const r = await store.reloadPlugins();
  showToast(r?.ok ? `已重扫：${store.plugins.length} 个插件` : `重扫失败：${r?.error ?? ''}`, r?.ok ? 'ok' : 'err');
}

/* 新建插件（脚手架 + 构建，需要源码仓库里的 plugin-toolkit） */
const newPlugin = ref(null); // { id, name, error, busy }
const pluginIdInput = ref(null);
const NEW_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]*$/i;
async function openNewPlugin() {
  newPlugin.value = { id: '', name: '', error: null, busy: false };
  await nextTick();
  pluginIdInput.value?.focus();
}
function closeNewPlugin() {
  if (newPlugin.value && !newPlugin.value.busy) newPlugin.value = null;
}
async function submitNewPlugin() {
  const f = newPlugin.value;
  if (!f || f.busy) return;
  const id = f.id.trim();
  if (!NEW_PLUGIN_ID_RE.test(id)) {
    f.error = 'id 只能含字母、数字、点和连字符，且以字母或数字开头，例如 com.example.my-plugin';
    return;
  }
  f.busy = true;
  f.error = null;
  try {
    const r = await store.createPlugin(id, f.name.trim() || undefined);
    if (r?.ok) {
      newPlugin.value = null;
      showToast(`已创建并构建「${r.name}」：${r.dir}`, 'ok', 7000);
      if (r.errors?.length) showToast(`注意：${r.errors[0]}`, 'warn', 6000);
    } else {
      f.error = r?.error ?? '创建失败';
    }
  } finally {
    if (newPlugin.value) newPlugin.value.busy = false;
  }
}

/* ============================== 主题页 ============================== */

const THEME_MODES = [
  { id: 'auto', label: '跟随系统', icon: 'monitor', note: '随系统外观自动切换' },
  { id: 'dark', label: '深色', icon: 'moon', note: '始终深色' },
  { id: 'light', label: '浅色', icon: 'sun', note: '始终浅色' },
];
const resolved = computed(() => store.resolvedTheme());

async function pickMode(id) {
  if (store.prefs.console.themeMode === id) return;
  await store.setTheme(id);
  showToast(`主题已切换为${THEME_MODES.find((m) => m.id === id)?.label}`);
}

async function pickAccent(a) {
  if (store.prefs.console.accent === a.id) return;
  // 键在 console.accent 下（v4.1 起控制台与面板各持一份）。之前写成顶层 accent：
  // 宿主深合并后 console.accent 原样返回，UI 回显不变 —— 看起来就是「点了没反应」。
  await store.setPrefs({ console: { accent: a.id } });
  showToast(`强调色已切换为${a.label}`);
}

/** 拖动中只改本地草稿（不落盘）；松手 change 才持久化 —— 之前每个 input 事件都写一次文件 */
const blurDraft = ref(null);
const blurValue = computed(() => blurDraft.value ?? store.prefs.console.blur ?? 18);
function clampBlur(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(30, Math.round(n))) : 18;
}
function onBlurInput(e) {
  blurDraft.value = clampBlur(e.target.value);
  store.applyBlur(blurDraft.value);
}
async function onBlurCommit(e) {
  const n = clampBlur(e.target.value);
  blurDraft.value = null;
  await store.setPrefs({ console: { blur: n } });
}

/* ============================== 设置页 ============================== */

async function toggleLoginItem() {
  const next = !(store.loginItem ?? store.prefs.openAtLogin);
  const r = await store.setLoginItem(next);
  showToast(r?.ok ? (r.enabled ? '已开启开机启动' : '已关闭开机启动') : '设置失败', r?.ok ? 'ok' : 'err');
}

async function toggleNotifications() {
  await store.setPrefs({ notifications: !store.prefs.notifications });
}

async function testNotify() {
  let r = false;
  try {
    r = await window.cde.notify('CDP Enhancer', '这是一条测试通知');
  } catch {
    /* ignore */
  }
  showToast(r === false ? '系统通知当前已关闭，先打开开关再测试' : '测试通知已发送', r === false ? 'warn' : 'ok');
}

const BADGE_POS = [
  { id: 'tl', label: '左上' },
  { id: 'tr', label: '右上' },
  { id: 'bl', label: '左下' },
  { id: 'br', label: '右下' },
];
function setBadgePos(pos) {
  // 必须同时清空拖拽坐标：面板恢复位置时 left/top 数字优先于四角，
  // 只写 pos 的话陈旧的拖拽坐标会一直赢，四角设置看起来无效（2026-12-25 真机实测）。
  store.setPrefs({ badge: { pos, left: null, top: null } });
}

async function revealAppSupport() {
  const r = await window.cde.revealPath('appSupport');
  if (r && r.ok === false) showToast(`打开数据目录失败：${r.error ?? '未知错误'}`, 'err');
}

/* ============================== 日志页 ============================== */

const LOG_LEVELS = [
  { id: 'all', label: '全部' },
  { id: 'info', label: 'INFO' },
  { id: 'warn', label: 'WARN' },
  { id: 'error', label: 'ERROR' },
];
const logLevel = ref('all');
const logKeyword = ref('');

const filteredLogs = computed(() => {
  const kw = logKeyword.value.trim().toLowerCase();
  return store.logs.filter(
    (l) =>
      (logLevel.value === 'all' || l.level === logLevel.value) &&
      (!kw || `${l.text} ${l.scope}`.toLowerCase().includes(kw)),
  );
});

/** 清空视图：只清本地数组，不动宿主的环形缓冲 */
function clearLogView() {
  store.logs = [];
  showToast('已清空视图（宿主日志缓冲不受影响）');
}

async function exportLogs() {
  const text =
    store.logs.map((l) => `${l.at}  ${l.level.toUpperCase().padEnd(5)} [${l.scope}] ${l.text}`).join('\n') + '\n';
  try {
    const r = await window.cde.logsExport(text);
    if (r?.ok) showToast(`已导出到 ${r.file}`, 'ok');
    else if (r && r.ok === false && r.error) showToast(`导出失败：${r.error}`, 'err');
    /* canceled → 静默 */
  } catch {
    /* 取消 / 异常不报错 */
  }
}
</script>

<template>
  <div class="shell">
    <!-- ============================== 侧栏 ============================== -->
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark"><Icon name="zap" :size="15" :stroke="2.2" /></span>
        <span class="brand-text">
          <span class="brand-name">CDP Enhancer</span>
          <span class="brand-ver mono">v{{ store.status.version ?? '…' }}</span>
        </span>
      </div>

      <nav class="nav">
        <button
          v-for="p in PAGES"
          :key="p.id"
          class="nav-item"
          :class="{ active: tab === p.id }"
          @click="go(p.id)"
        >
          <Icon :name="p.icon" :size="15" />
          <span class="ni-label">{{ p.label }}</span>
          <span v-if="p.id === 'plugins' && store.pluginCount" class="nav-pill">{{ store.pluginCount }}</span>
        </button>
      </nav>

      <div class="sidebar-foot mono">
        <div class="foot-line">
          <span class="dot" :class="store.connected ? 'on' : 'off'"></span>
          <span>{{ store.connected ? '控制面已连接' : '控制面未连接' }}</span>
        </div>
        <div class="foot-line dim">会话 {{ store.sessions.length }} · 插件 {{ store.pluginCount }}</div>
      </div>
    </aside>

    <!-- ============================== 内容区 ============================== -->
    <div class="content">
      <header class="page-head">
        <div class="ph-text">
          <span class="ph-title">{{ pageMeta.title }}</span>
          <span class="ph-sub">{{ pageMeta.sub }}</span>
        </div>
        <span class="spacer"></span>

        <!-- 应用页工具 -->
        <template v-if="tab === 'apps'">
          <div class="searchbox">
            <Icon name="search" :size="13" />
            <input v-model="keyword" class="input bare" placeholder="按名称 / bundleId 过滤…" />
          </div>
          <button class="btn sm" :disabled="store.loading" @click="scanApps">
            <Icon name="refresh" :size="13" />重新扫描
          </button>
        </template>

        <!-- 插件页工具 -->
        <template v-else-if="tab === 'plugins'">
          <span class="mono head-hint">
            共 {{ pluginStats.total }} 个 · 启用 {{ pluginStats.on }}<template v-if="pluginStats.off"> · 停用 {{ pluginStats.off }}</template>
          </span>
          <button class="btn sm ghost" @click="openDocs"><Icon name="external" :size="13" />开发文档</button>
          <button v-if="store.pluginTrash" class="btn sm ghost" @click="openTrash">
            <Icon name="trash" :size="13" />打开回收站
          </button>
        </template>

        <!-- 日志页工具 -->
        <template v-else-if="tab === 'logs'">
          <div class="seg">
            <button
              v-for="l in LOG_LEVELS"
              :key="l.id"
              :class="{ active: logLevel === l.id }"
              @click="logLevel = l.id"
            >
              {{ l.label }}
            </button>
          </div>
          <div class="searchbox">
            <Icon name="filter" :size="13" />
            <input v-model="logKeyword" class="input bare" placeholder="过滤关键字…" />
          </div>
          <button class="btn sm ghost" @click="clearLogView"><Icon name="x" :size="13" />清空视图</button>
          <button class="btn sm" @click="exportLogs"><Icon name="download" :size="13" />导出</button>
        </template>
      </header>

      <main class="page-body">
        <!-- ============ 首页 ============ -->
        <section v-if="tab === 'home'" class="pane">
          <!-- 状态条 -->
          <div class="statbar">
            <div class="stat">
              <span class="k">控制面</span>
              <span class="v">
                <span class="dot" :class="store.connected ? 'on' : 'off'"></span>
                <span class="mono" :title="statControl ?? ''">{{ statControl ?? '未连接' }}</span>
              </span>
            </div>
            <div class="stat">
              <span class="k">增强会话</span>
              <span class="v">{{ store.sessions.length }} <span class="unit">个应用</span></span>
            </div>
            <div class="stat">
              <span class="k">插件</span>
              <span class="v">{{ store.pluginCount }} <span class="unit">/ {{ store.plugins.length }} 已启用</span></span>
            </div>
          </div>

          <!-- 已增强应用 -->
          <div class="sec-title">已增强应用 <span v-if="!enhancedCards.length" class="dim">（暂无）</span></div>
          <div v-if="enhancedCards.length" class="stack">
            <div v-for="s in enhancedCards" :key="s.appId" class="card enh-card">
              <span class="appicon">
                <img v-if="store.appIconOf(s.app)" :src="store.appIconOf(s.app)" alt="" />
                <template v-else>{{ (s.name ?? '?').slice(0, 1) }}</template>
              </span>
              <div class="enh-info">
                <div class="line1">
                  <span class="name">{{ s.name }}</span>
                  <span class="tag mono">{{ s.targets.length }} 页</span>
                  <span class="tag debug mono">端口 {{ s.port }}</span>
                </div>
                <div class="meta mono">{{ kernelLabel(s) }} · 注入于 {{ new Date(s.startedAt).toLocaleTimeString('zh-CN', { hour12: false }) }}</div>
              </div>
              <span class="spacer"></span>
              <div class="ops">
                <button class="btn sm primary" @click="openSessionPanel(s)"><Icon name="external" :size="13" />打开面板</button>
                <button class="btn sm ghost" :disabled="store.busy === s.appId" @click="reinjectSession(s)">
                  <Icon name="rotate-ccw" :size="13" />重新注入
                </button>
                <button class="btn sm danger" :disabled="store.busy === s.appId" @click="restoreSession(s)">
                  <Icon name="power" :size="13" />还原
                </button>
              </div>
            </div>
          </div>
          <div v-else class="card emptycard">
            <Icon name="inbox" :size="18" />
            还没有增强中的应用 —— 到「应用」页选择一个，点「以增强模式打开」。
          </div>

          <!-- 快捷入口：最近使用 ∪ 置顶；没有记录时退回「可增强」 -->
          <template v-if="quickEntries.length">
            <div class="sec-title">
              {{ quickTitle }}
              <span v-if="quickTitle === '最近使用'" class="sec-note">最近以增强模式打开的应用 · 点击直接打开 · 悬停可移除</span>
            </div>
            <div class="quick-grid">
              <div
                v-for="e in quickEntries"
                :key="e.app.id"
                class="quick-card"
                :class="{ 'is-enhanced': store.enhanced(e.app.id) }"
                role="button"
                tabindex="0"
                :title="store.enhanced(e.app.id) ? '增强中：点击查看如何打开面板' : `${e.app.grade} · ${e.app.reason ?? ''}`"
                @click="openQuick(e)"
                @keydown.enter.prevent="openQuick(e)"
              >
                <span class="appicon sm">
                  <img v-if="store.appIconOf(e.app)" :src="store.appIconOf(e.app)" alt="" />
                  <template v-else>{{ e.app.name.slice(0, 1) }}</template>
                </span>
                <span class="qc-text">
                  <span class="name">
                    {{ e.app.name }}
                    <Icon v-if="e.pinned" class="qc-pin" name="pin" :size="10" />
                  </span>
                  <span class="qc-sub">
                    <span v-if="store.enhanced(e.app.id)" class="gbadge g-b">增强中</span>
                    <span v-else class="gbadge" :class="`g-${e.app.grade.toLowerCase()}`">{{ gradeBadge(e.app) }}</span>
                    <span v-if="e.recent && relTime(e.at)" class="qc-time">{{ relTime(e.at) }}</span>
                  </span>
                </span>
                <button
                  v-if="e.recent"
                  class="qc-remove"
                  title="从最近使用移除（不影响置顶和应用本身）"
                  @click.stop="store.removeRecent(e.app.id)"
                >
                  <Icon name="x" :size="12" />
                </button>
                <Icon v-else name="chevron-right" :size="14" />
              </div>
            </div>
          </template>

          <!-- 上次异常遗留（DESIGN 附录 B.5：启动对账后仍在增强模式跑着的进程） -->
          <template v-if="store.orphans.length">
            <div class="sec-title warn">上次未正常退出</div>
            <div class="card warnbox">
              <div class="wb-head">
                <Icon name="alert" :size="15" />
                <span>这些应用仍在增强模式下运行，调试端口敞着。注入已自动清理，进程状态没有擅自改动。</span>
              </div>
              <div v-for="o in store.orphans" :key="o.appId" class="wb-row">
                <span class="name">{{ o.name }}</span>
                <span class="tag debug mono">端口 {{ o.port }}</span>
                <span class="meta">{{ o.note }}</span>
                <span class="spacer"></span>
                <button class="btn sm danger" :disabled="store.busy === o.appId" @click="restoreOrphan(o)">
                  还原为普通模式
                </button>
              </div>
            </div>
          </template>
        </section>

        <!-- ============ 应用 ============ -->
        <section v-else-if="tab === 'apps'" class="pane">
          <div v-if="store.loading" class="empty"><Icon name="refresh" :size="16" /> 扫描中…</div>
          <div v-else class="app-grid">
            <div
              v-for="a in filteredApps"
              :key="a.id"
              class="card app-card"
              :class="{ 'is-c': a.grade === 'C', self: a.isSelf, open: expanded === a.id, pinned: store.isPinned(a.id) }"
              @click="toggleExpand(a.id)"
            >
              <div class="ac-head">
                <span class="appicon">
                  <img v-if="store.appIconOf(a)" :src="store.appIconOf(a)" alt="" />
                  <template v-else>{{ a.name.slice(0, 1) }}</template>
                </span>
                <div class="ac-title">
                  <span class="name" :title="a.path">{{ a.name }}</span>
                  <span class="gbadge" :class="`g-${a.grade.toLowerCase()}`" :title="`${a.grade} 级 · ${a.reason ?? ''}`">
                    {{ gradeBadge(a) }}
                  </span>
                </div>
                <button
                  v-if="a.grade !== 'C' && !a.isSelf"
                  class="iconbtn pin"
                  :class="{ on: store.isPinned(a.id) }"
                  :title="store.isPinned(a.id) ? '取消置顶' : '置顶：排到应用页最前，并出现在首页快捷入口'"
                  @click.stop="togglePin(a)"
                >
                  <Icon name="pin" :size="13" />
                </button>
                <Icon class="ac-chev" :name="expanded === a.id ? 'chevron-down' : 'chevron-right'" :size="14" />
              </div>

              <div class="ac-tags">
                <span v-if="kernelLabel(a)" class="tag mono">{{ kernelLabel(a) }}</span>
                <span v-if="a.running" class="tag live">运行中</span>
                <span v-if="a.debugPort" class="tag debug mono">调试端口 {{ a.debugPort }}</span>
                <span v-if="a.browser" class="tag warn">浏览器</span>
                <span v-if="a.isSelf" class="tag">自身</span>
              </div>

              <!-- 证据行：路径 / 内核 / 原因 -->
              <div v-if="expanded === a.id" class="evidence mono">
                <div class="ev-row"><span class="ev-k">路径</span><span class="ev-v">{{ a.path }}</span></div>
                <div class="ev-row"><span class="ev-k">内核</span><span class="ev-v">{{ kernelLabel(a) || '—' }}</span></div>
                <div class="ev-row"><span class="ev-k">原因</span><span class="ev-v">{{ a.reason ?? '—' }}</span></div>
              </div>

              <div class="ac-ops" @click.stop>
                <button
                  v-if="!a.isSelf && a.grade !== 'C'"
                  class="btn sm primary"
                  :disabled="store.busy === a.id"
                  @click="enhanceApp(a)"
                >
                  {{ store.busy === a.id ? '处理中…' : '以增强模式打开' }}
                </button>
                <span v-else-if="a.isSelf" class="selftag">本工具自身，不可注入</span>
                <span v-else class="selftag" :title="a.reason">不可注入</span>
                <span class="spacer"></span>
                <button
                  v-if="store.enhanced(a.id) || store.orphan(a.id)"
                  class="btn sm danger"
                  :disabled="store.busy === a.id"
                  @click="restoreApp(a)"
                >
                  还原
                </button>
              </div>
            </div>
            <div v-if="!filteredApps.length" class="empty"><Icon name="search" :size="16" /> 没有匹配的应用</div>
          </div>
        </section>

        <!-- ============ 插件 ============ -->
        <section v-else-if="tab === 'plugins'" class="pane">
          <!-- 工具条：装进来 / 新建 / 重扫 -->
          <div class="plugin-toolbar">
            <button class="btn sm primary" :disabled="store.pluginOpBusy" @click="installPlugin">
              <Icon name="folder-plus" :size="13" />安装插件…
            </button>
            <button v-if="store.canCreate" class="btn sm" :disabled="store.pluginOpBusy" title="在用户目录生成骨架并立即构建（需要源码仓库环境）" @click="openNewPlugin">
              <Icon name="plus" :size="13" />新建插件
            </button>
            <button class="btn sm ghost" :disabled="store.pluginOpBusy" title="手动往目录里拷了插件、或改完源码重新构建后点这里" @click="reloadPlugins">
              <Icon name="refresh" :size="13" />重扫
            </button>
            <span class="spacer"></span>
            <span class="mono dim toolbar-hint">「安装插件」= 选一个含 manifest.json 的目录，复制进用户目录</span>
          </div>

          <!-- 来源说明：插件来自两个目录，这是用户最常问的问题，直接摊开写 -->
          <div v-if="store.pluginSources" class="card src-card">
            <div class="src-title">插件从哪来</div>
            <div class="src-row">
              <span class="tag">内置</span>
              <div class="src-text">
                <span class="src-k">内置目录<span class="dim"> · 随应用分发，升级会被覆盖，别手动改</span></span>
                <span class="mono src-path" :title="store.pluginSources.builtin">{{ store.pluginSources.builtin }}</span>
              </div>
              <button class="btn sm ghost" @click="revealDir(store.pluginSources.builtin)"><Icon name="folder" :size="13" />打开目录</button>
            </div>
            <div class="src-row">
              <span class="tag debug">用户</span>
              <div class="src-text">
                <span class="src-k">用户目录<span class="dim"> · 自己 / 第三方的插件放这里，「安装插件」也复制到这里</span></span>
                <span class="mono src-path" :title="store.pluginSources.user">{{ store.pluginSources.user }}</span>
              </div>
              <button class="btn sm ghost" @click="revealDir(store.pluginSources.user)"><Icon name="folder" :size="13" />打开目录</button>
            </div>
            <div class="src-note">两个目录的加载逻辑完全一样；同 id 冲突时内置目录先扫描、用户目录里的会被忽略并记入下方错误。删除 = 移入回收站，不物理抹掉。</div>
          </div>

          <div v-if="store.pluginErrors.length" class="card errbox">
            <div v-for="e in store.pluginErrors" :key="e" class="err-line">
              <Icon name="alert" :size="14" />{{ e }}
            </div>
          </div>

          <!-- 按来源分组：我的插件在前，内置在后 -->
          <template v-for="g in pluginGroups" :key="g.id">
          <div class="sec-title">
            {{ g.title }}<span class="dim"> · {{ g.note }} · {{ g.items.length }}</span>
          </div>
          <div v-if="g.items.length" class="stack">
            <div v-for="p in g.items" :key="p.id" class="card plugin-card" :class="{ off: !p.enabled }">
              <div class="pc-head">
                <span class="picon">
                  <span v-if="pluginIconSvg(p)" class="picon-svg" v-html="pluginIconSvg(p)"></span>
                  <Icon v-else name="puzzle" :size="17" />
                </span>
                <div class="pc-title">
                  <span class="line1">
                    <span class="name">{{ p.name }}</span>
                    <span class="tag mono">v{{ p.version }}</span>
                    <span v-if="p.hasPage" class="tag">page</span>
                    <span v-if="p.hasMain" class="tag">main</span>
                    <span
                      v-if="p.module"
                      class="badge"
                      :class="{ 'is-dev': p.module === 'dev', 'is-stale': p.module === 'stale' }"
                      :title="p.module === 'dev' ? '开发模式：从 dev server 加载（HMR）' : p.module === 'stale' ? 'src 比 dist 新，建议 pnpm plugin:build' : '预构建产物'"
                    >
                      {{ p.module === 'dev' ? 'DEV' : p.module === 'stale' ? 'STALE' : 'BUILT' }}
                    </span>
                  </span>
                  <span class="meta">{{ p.description || '（无描述）' }}</span>
                </div>
                <button
                  class="switch"
                  :class="{ on: p.enabled }"
                  role="switch"
                  :aria-checked="p.enabled"
                  :title="p.enabled ? '停用（推送到活动会话）' : '启用'"
                  :disabled="store.pluginBusy === p.id"
                  @click="togglePlugin(p)"
                ></button>
              </div>

              <!-- 能力芯片：人话 + 风险色 -->
              <div v-if="capChips(p.caps).length" class="chips">
                <span
                  v-for="c in capChips(p.caps)"
                  :key="c.cap"
                  class="chip"
                  :class="`risk-${c.risk}`"
                  :title="`${c.cap} · 风险${c.risk === 'low' ? '低' : c.risk === 'mid' ? '中' : '高'}`"
                >
                  {{ c.label }}
                </span>
              </div>

              <!-- match 范围：声明了才显示。功能页只在命中的增强目标里注入；
                   Node 侧（main）始终宿主级运行，不受 match 约束 -->
              <div v-if="matchChips(p).length" class="mw-row">
                <span
                  class="tag mono"
                  title="manifest.match：功能页仅在命中的增强目标里注入（OR 子串匹配，不分大小写）"
                >
                  注入范围：{{ matchChips(p).join(' · ') }}
                </span>
              </div>

              <!-- 主世界三态 -->
              <div v-if="p.mainWorld || p.world === 'main'" class="mw-row">
                <span v-if="p.mainWorld === 'granted'" class="tag live" title="用户已授权该插件在主世界运行">主世界已授权</span>
                <span v-else-if="p.mainWorld === 'denied'" class="tag warn" title="用户已拒绝该插件的主世界请求：不进注入载荷">主世界已拒绝</span>
                <span v-else-if="p.mainWorld === 'pending'" class="tag danger" title="等待用户授权：在给出决定前不会注入">主世界待授权</span>
                <span v-else class="tag mono" title="插件声明在主世界运行">world: main</span>
                <span class="spacer"></span>
                <template v-if="p.mainWorld">
                  <button
                    v-if="p.mainWorld !== 'granted'"
                    class="btn sm"
                    :disabled="store.pluginBusy === p.id"
                    title="允许该插件在主世界运行（可读写页面自身 JS 变量）"
                    @click="grantPlugin(p, 'granted')"
                  >
                    允许
                  </button>
                  <button
                    v-if="p.mainWorld !== 'denied'"
                    class="btn sm ghost"
                    :disabled="store.pluginBusy === p.id"
                    title="拒绝该插件进入主世界"
                    @click="grantPlugin(p, 'denied')"
                  >
                    拒绝
                  </button>
                  <button
                    v-else
                    class="btn sm ghost"
                    :disabled="store.pluginBusy === p.id"
                    title="撤销拒绝决定，回到待授权状态"
                    @click="grantPlugin(p, null)"
                  >
                    撤销决定
                  </button>
                </template>
              </div>

              <div class="pc-ops">
                <button class="btn sm ghost" @click="revealDir(p.dir)"><Icon name="folder" :size="13" />打开目录</button>
                <button
                  class="btn sm ghost danger"
                  :disabled="store.pluginBusy === p.id"
                  @click="store.removePlugin(p)"
                >
                  <Icon name="trash" :size="13" />删除
                </button>
                <span class="spacer"></span>
                <span class="meta mono" :title="p.dir">{{ p.id }}</span>
              </div>
            </div>
          </div>
          <div v-else class="card emptycard"><Icon name="puzzle" :size="16" />{{ g.empty }}</div>
          </template>
        </section>

        <!-- ============ 主题 ============ -->
        <section v-else-if="tab === 'theme'" class="pane narrow">
          <div class="card tcard">
            <div class="tc-title">外观模式</div>
            <div class="mode-grid">
              <button
                v-for="m in THEME_MODES"
                :key="m.id"
                class="mode-card"
                :class="{ active: store.prefs.console.themeMode === m.id }"
                @click="pickMode(m.id)"
              >
                <Icon :name="m.icon" :size="18" />
                <span class="mc-label">{{ m.label }}</span>
                <span class="mc-note">{{ m.note }}</span>
              </button>
            </div>
            <div class="tc-note">当前实际主题：{{ resolved === 'dark' ? '深色' : '浅色' }}（跟随系统时随 macOS 外观自动切换。此设置只影响控制台；注入面板在面板内自行切换，两者互相独立）</div>
          </div>

          <div class="card tcard">
            <div class="tc-title">强调色</div>
            <div class="accent-row">
              <button
                v-for="a in ACCENTS"
                :key="a.id"
                class="accent-swatch"
                :class="{ active: store.prefs.console.accent === a.id }"
                :title="a.label"
                @click="pickAccent(a)"
              >
                <span class="sw-fill" :style="{ background: `linear-gradient(135deg, ${a.from}, ${a.to})` }">
                  <Icon v-if="store.prefs.console.accent === a.id" name="check" :size="13" :stroke="2.6" />
                </span>
                <span class="sw-label">{{ a.label }}</span>
              </button>
            </div>
          </div>

          <div class="card tcard">
            <div class="tc-title">模糊强度</div>
            <div class="blur-row">
              <input class="range" type="range" min="0" max="30" step="1" :value="blurValue" @input="onBlurInput" @change="onBlurCommit" />
              <span class="mono blur-val">{{ blurValue }} px</span>
            </div>
            <div class="tc-note">当前影响控制台的玻璃质感。0 为关闭模糊。（注入面板的模糊在其偏好里独立设置）</div>
          </div>
        </section>

        <!-- ============ 设置 ============ -->
        <section v-else-if="tab === 'settings'" class="pane narrow">
          <div class="card setcard">
            <!-- 开机启动 -->
            <div class="set-row">
              <span class="set-icon"><Icon name="power" :size="15" /></span>
              <div class="set-text">
                <span class="set-name">开机启动</span>
                <span class="set-note">登录时在后台启动 CDP Enhancer{{ store.loginItem === null ? '' : store.loginItem ? '（当前：已开启）' : '（当前：已关闭）' }}</span>
              </div>
              <button
                class="switch"
                :class="{ on: store.loginItem ?? store.prefs.openAtLogin }"
                role="switch"
                :aria-checked="store.loginItem ?? store.prefs.openAtLogin"
                @click="toggleLoginItem"
              ></button>
            </div>

            <!-- 系统通知 -->
            <div class="set-row">
              <span class="set-icon"><Icon name="bell" :size="15" /></span>
              <div class="set-text">
                <span class="set-name">系统通知</span>
                <span class="set-note">注入完成、异常遗留等事件用系统通知提醒</span>
              </div>
              <span class="set-ctrl">
                <button class="btn sm ghost" @click="testNotify">测试</button>
                <button
                  class="switch"
                  :class="{ on: store.prefs.notifications }"
                  role="switch"
                  :aria-checked="store.prefs.notifications"
                  @click="toggleNotifications"
                ></button>
              </span>
            </div>

            <!-- 面板快捷键（本轮只读） -->
            <div class="set-row">
              <span class="set-icon"><Icon name="keyboard" :size="15" /></span>
              <div class="set-text">
                <span class="set-name">面板快捷键</span>
                <span class="set-note">在已增强应用内按此快捷键呼回增强面板（本轮不支持修改）</span>
              </div>
              <kbd class="kbd mono">{{ prettyCombo(store.prefs.shortcuts?.toggle) }}</kbd>
            </div>

            <!-- 徽标默认位置 -->
            <div class="set-row">
              <span class="set-icon"><Icon name="layout" :size="15" /></span>
              <div class="set-text">
                <span class="set-name">徽标默认位置</span>
                <span class="set-note">新注入的应用里，增强徽标首次出现的位置</span>
              </div>
              <div class="seg">
                <button
                  v-for="b in BADGE_POS"
                  :key="b.id"
                  :class="{ active: (store.prefs.badge?.pos ?? 'br') === b.id }"
                  @click="setBadgePos(b.id)"
                >
                  {{ b.label }}
                </button>
              </div>
            </div>

            <!-- 数据目录 -->
            <div class="set-row">
              <span class="set-icon"><Icon name="folder" :size="15" /></span>
              <div class="set-text">
                <span class="set-name">数据目录</span>
                <span class="set-note">偏好、插件与增强状态都存这里</span>
              </div>
              <button class="btn sm" @click="revealAppSupport"><Icon name="external" :size="13" />在访达中显示</button>
            </div>

            <!-- 版本 -->
            <div class="set-row last">
              <span class="set-icon"><Icon name="info" :size="15" /></span>
              <div class="set-text">
                <span class="set-name">版本</span>
                <span class="set-note">CDP Enhancer</span>
              </div>
              <span class="mono set-ver">v{{ store.status.version ?? '…' }}</span>
            </div>
          </div>
        </section>

        <!-- ============ 日志 ============ -->
        <section v-else-if="tab === 'logs'" class="pane">
          <div class="logbox mono">
            <div v-for="(l, i) in filteredLogs" :key="`${l.at}-${i}`" class="log" :class="l.level">
              <span class="t">{{ l.at }}</span>
              <span class="lv">{{ l.level.toUpperCase().padEnd(5) }}</span>
              <span class="sc">[{{ l.scope }}]</span>
              <span class="tx" :title="l.text">{{ l.text }}</span>
            </div>
            <div v-if="!filteredLogs.length" class="empty">
              <Icon name="scroll-text" :size="16" /> 暂无{{ logLevel === 'all' ? '' : '该等级' }}日志
            </div>
          </div>
          <div class="log-foot mono">
            显示 {{ filteredLogs.length }} / {{ store.logs.length }} 条 · 缓冲上限 120 · 「清空视图」只清本地显示，不影响宿主缓冲
          </div>
        </section>
      </main>
    </div>

    <!-- 新建插件弹层 -->
    <Transition name="modal">
      <div v-if="newPlugin" class="modal-mask" @click.self="closeNewPlugin">
        <form class="modal" @submit.prevent="submitNewPlugin">
          <div class="modal-title">新建插件</div>
          <div class="modal-sub">
            在用户插件目录生成骨架（manifest.json + src/page.ts + App.vue）并立即构建；
            之后以增强模式打开任意应用，就能在面板的功能页里看到它。
          </div>
          <label class="field">
            <span class="field-k">插件 id</span>
            <input
              ref="pluginIdInput"
              v-model="newPlugin.id"
              class="input mono"
              :disabled="newPlugin.busy"
              placeholder="com.example.my-plugin"
              spellcheck="false"
            />
          </label>
          <label class="field">
            <span class="field-k">显示名<span class="dim">（可选，默认取 id 末段）</span></span>
            <input v-model="newPlugin.name" class="input" :disabled="newPlugin.busy" placeholder="我的插件" />
          </label>
          <div v-if="store.pluginSources" class="field-hint mono">
            源码将落在 {{ store.pluginSources.user }}/<span class="ph">{{ newPlugin.id.trim() || '<id>' }}</span>
          </div>
          <div v-if="newPlugin.error" class="modal-err"><Icon name="alert" :size="13" />{{ newPlugin.error }}</div>
          <div class="modal-ops">
            <button type="button" class="btn sm ghost" :disabled="newPlugin.busy" @click="closeNewPlugin">取消</button>
            <button type="submit" class="btn sm primary" :disabled="newPlugin.busy">
              {{ newPlugin.busy ? '创建并构建中…' : '创建并构建' }}
            </button>
          </div>
        </form>
      </div>
    </Transition>

    <!-- toast -->
    <Transition name="toast">
      <div v-if="toast" class="toast" :class="toast.kind">
        <Icon :name="toast.kind === 'err' ? 'alert' : toast.kind === 'warn' ? 'alert' : 'check'" :size="14" />
        <span>{{ toast.msg }}</span>
      </div>
    </Transition>
  </div>
</template>
