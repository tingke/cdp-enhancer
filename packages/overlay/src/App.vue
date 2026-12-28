<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { Icon } from '@cdp-enhancer/ui/vue';
import { resolveIcon } from '@cdp-enhancer/ui';
import { nextThemeMode } from '@cdp-enhancer/ui/themes';
import {
  api,
  applyTheme,
  els,
  refresh,
  reinject,
  savePrefs,
  state,
  toast,
  togglePanel,
} from './bridge.js';

/** 内置页 id：用不可能与插件功能 id 撞车的形式 */
const HOME_TAB = '__home__';
const DIAG_TAB = '__diag__';

/* ----------------------------- 徽标位置 / 面板尺寸 ----------------------------- */

/**
 * 默认钉在窗口右下角：很多应用（VSCode 类、即时设计、Apifox…）把常驻控件也放右下，
 * 浮层占同一侧就把它们的入口盖住了。徽标可拖，拖完位置留在 reactive 上并持久化。
 * 用 right/bottom 而非 left/top 是为了让面板向上生长（不被窗口底边裁）。
 */
const pos = reactive({ right: 16, bottom: 16, left: null, top: null });
/** 面板尺寸：默认 420×600，右下角可拖拽缩放（360–520 × 440–760），结束即持久化 */
const size = reactive({ w: 420, h: 600 });
const MIN_W = 360;
const MAX_W = 520;
const MIN_H = 440;
const MAX_H = 760;
const clampW = (v) => Math.max(MIN_W, Math.min(MAX_W, Math.round(v)));
const clampH = (v) => Math.max(MIN_H, Math.min(MAX_H, Math.round(v)));

const dragging = ref(false);
const resizing = ref(false);
/** 整屏模式：面板撑满视口（看请求详情/长列表），再点还原回持久化的尺寸 */
const maximized = ref(false);
const dragOffset = { x: 0, y: 0 };
const dragSize = { w: 0, h: 0 };
const resizeStart = { x: 0, y: 0, w: 0, h: 0 };
/** 拖拽过程中产生的 click 不应该顺手开合面板 */
let dragMoved = false;

const dockEl = ref(null);

const dockStyle = computed(() => {
  const base =
    pos.right === null
      ? { left: `${pos.left}px`, top: `${pos.top}px` }
      : { right: `${pos.right}px`, bottom: `${pos.bottom}px` };
  // 模糊强度跟随偏好（控制台设置页的滑杆与面板共用一份 prefs）
  const blur = Number(state.prefs.panel.blur);
  if (Number.isFinite(blur) && blur >= 0 && blur !== 18) base['--cde-blur'] = `${blur}px`;
  return base;
});

const panelStyle = computed(() => ({ width: `${size.w}px`, height: `${size.h}px` }));

/* ----------------------------- 导航轨 / 功能页签 ----------------------------- */

const features = ref([]);
const activeId = ref(HOME_TAB);
const paneEl = ref(null);
const mountError = ref(null);
let mountedFeature = null;
let unsubscribeFeatures = null;
let unsubscribeActions = null;

/** 插件注册的功能页 → 导航轨条目（图标优先用注册表图标，旧插件文本原样显示） */
const featureTabs = computed(() =>
  features.value.map((f) => {
    const svg = resolveIcon(f.icon, { size: 16 });
    return {
      id: f.id,
      title: f.title || f.id,
      feature: f,
      iconHtml: svg,
      iconText: svg ? '' : String(f.icon || ''),
    };
  }),
);

const themeIcon = computed(
  () => ({ auto: 'monitor', dark: 'moon', light: 'sun' })[state.prefs.panel.themeMode] ?? 'monitor',
);
const themeLabel = computed(
  () => ({ auto: '跟随系统', dark: '深色', light: '浅色' })[state.prefs.panel.themeMode] ?? '跟随系统',
);

/** 组合键的人类写法：Mod+Shift+E → ⌘⇧E */
const comboLabel = computed(() =>
  String(state.prefs.shortcuts.toggle ?? 'Mod+Shift+E')
    .split('+')
    .map((k) => ({ Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃', Meta: '⌘' })[k] ?? k)
    .join(''),
);

function activate(id) {
  if (activeId.value === id) return;
  activeId.value = id;
  savePrefs({ panel: { activeTab: id } });
}

/** 切页 / 关面板时，先让上一个功能自己收拾干净 */
function unmountActive() {
  if (mountedFeature) {
    try {
      mountedFeature.unmount?.();
    } catch (e) {
      console.warn('[cde] 功能卸载失败:', e);
    }
    mountedFeature = null;
  }
  if (paneEl.value) paneEl.value.textContent = '';
}

async function mountActive() {
  unmountActive();
  mountError.value = null;
  const tab = featureTabs.value.find((t) => t.id === activeId.value);
  if (!tab || !state.open) return;
  await nextTick();
  const el = paneEl.value;
  if (!el) return;
  // nextTick 期间插件可能把它注销了（热重载）
  if (!features.value.some((f) => f.id === tab.id)) return;
  mountedFeature = tab.feature;
  try {
    tab.feature.mount?.(el);
  } catch (e) {
    mountedFeature = null;
    mountError.value = `功能挂载失败: ${e?.message ?? e}`;
  }
}

function onFeatures(next) {
  features.value = Array.isArray(next) ? next : [];
  state.features = features.value;
  // 当前停留的功能被注销或重载掉了 → 退回「首页」，不然面板会空着
  if (
    activeId.value !== HOME_TAB &&
    activeId.value !== DIAG_TAB &&
    !features.value.some((f) => f.id === activeId.value)
  ) {
    activeId.value = HOME_TAB;
  }
}

/* ----------------------------- 快捷操作（首页网格） ----------------------------- */

const quickActions = ref([]);

function onQuickActions(next) {
  quickActions.value = Array.isArray(next) ? next : [];
}

function actionIcon(a) {
  const svg = resolveIcon(a.icon, { size: 16 });
  return { iconHtml: svg, iconText: svg ? '' : String(a.icon || '') };
}

function runAction(a) {
  try {
    a.run?.();
  } catch (e) {
    toast(`操作失败: ${e?.message ?? e}`);
  }
}

/** 面板入口（功能页 + 快捷操作）全空 → 首页显示空态 */
const hasEntry = computed(() => features.value.length > 0 || quickActions.value.length > 0);

/* ----------------------------- 首页：宿主卡 / 插件开关 ----------------------------- */

/** state.appId 取最后一段并友好化（com.example.demoApp → Demo App） */
function friendlyAppId(id) {
  if (!id) return 'CDP Enhancer';
  const last = String(id).split('.').pop() || String(id);
  const spaced = last
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  const titled = spaced.replace(/(^|\s)\S/g, (c) => c.toUpperCase());
  return titled || last;
}

const appName = computed(() => {
  const s = (state.status?.sessions ?? []).find((x) => x.appId === state.appId);
  return s?.name || friendlyAppId(state.appId);
});

const sessions = computed(() => {
  const list = state.status?.sessions ?? [];
  return list.flatMap((s) => s.targets ?? []);
});

const plugins = ref([]);
const pluginsLoaded = ref(false);

async function loadPlugins() {
  // 带上会话标识：控制面按 manifest.match 过滤出「对当前应用有意义」的插件。
  // 不带的话会拿到宿主全量列表——在 WorkBuddy 的面板里看到 trae 插件的开关、
  // 切了也没有功能页出现，正是「match 貌似没生效」的观感来源（v0.1.2 修复）。
  const q = state.targetId
    ? `?targetId=${encodeURIComponent(state.targetId)}`
    : state.appId
      ? `?appId=${encodeURIComponent(state.appId)}`
      : '';
  const data = await api(`/api/plugins${q}`, null, { quiet: true });
  if (data && Array.isArray(data.plugins)) {
    plugins.value = data.plugins
      .filter((p) => p && p.hasPage)
      .slice()
      .sort((a, b) => String(a.name ?? a.id ?? '').localeCompare(String(b.name ?? b.id ?? '')));
  }
  pluginsLoaded.value = true;
}

/**
 * 插件列表轮询（6s，轻量 GET）。控制台的插件页启停写的是同一份状态，
 * 面板只在挂载时读一次的话，功能开关会和控制台漂移（2026-12-25 真机实测）。
 * 本面板自己 toggle 后 loadPlugins() 已刷新，轮询按内容比对避免闪动。
 */
let pluginsPollTimer = null;
function startPluginsPoll() {
  if (pluginsPollTimer) return;
  pluginsPollTimer = setInterval(() => {
    // 本面板正在 toggle 的插件先跳过，避免把 busy 态覆盖掉
    if (plugins.value.some((p) => p.busy)) return;
    loadPlugins();
  }, 6000);
}

function stopPluginsPoll() {
  if (pluginsPollTimer) {
    clearInterval(pluginsPollTimer);
    pluginsPollTimer = null;
  }
}

async function togglePlugin(p) {
  if (p.busy) return;
  p.busy = true;
  const next = p.enabled === false;
  try {
    await api('/api/plugins/setEnabled', { id: p.id, enabled: next });
  } finally {
    p.busy = false;
  }
  await loadPlugins();
}

/* ----------------------------- 拖拽 / 缩放 / 开合 ----------------------------- */

function startDrag(e) {
  if (e.button !== 0) return;
  // 整屏模式下位置由样式居中接管，不允许拖
  if (maximized.value) return;
  // 面板标题栏上的按钮（主题 / 关闭）不能拖；徽标本身就是 button，
  // 按 closest('button') 拦的话徽标永远拖不动（真机实测：只会在原地开合）。
  const onBadge = e.currentTarget?.classList?.contains('badge');
  if (!onBadge && e.target.closest('button')) return;
  const dock = e.currentTarget.closest('.dock');
  if (!dock) return;
  const rect = dock.getBoundingClientRect();
  dragOffset.x = e.clientX - rect.left;
  dragOffset.y = e.clientY - rect.top;
  dragSize.w = rect.width;
  dragSize.h = rect.height;
  dragMoved = false;
  dragging.value = true;
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', stopDrag, { once: true });
}

function onMove(e) {
  if (!dragging.value) return;
  e.preventDefault();
  dragMoved = true;
  // 屏幕坐标：从基于 right/bottom 切换到 left/top 来定位，方便做边界约束
  const w = window.innerWidth;
  const h = window.innerHeight;
  const left = Math.max(4, Math.min(w - dragSize.w - 4, e.clientX - dragOffset.x));
  const top = Math.max(4, Math.min(h - dragSize.h - 4, e.clientY - dragOffset.y));
  pos.left = left;
  pos.top = top;
  pos.right = null;
  pos.bottom = null;
}

/** 拖拽结束：由最终坐标推断四角（prefs.badge.pos）+ left/top 全量持久化 */
function persistBadgePos() {
  const dock = dockEl.value;
  if (!dock) return;
  const r = dock.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const horiz = r.left + r.width / 2 < vw / 2 ? 'l' : 'r';
  const vert = r.top + r.height / 2 < vh / 2 ? 't' : 'b';
  savePrefs({
    badge: {
      pos: `${vert}${horiz}`,
      left: Math.round(r.left),
      top: Math.round(r.top),
      right: Math.round(vw - r.right),
      bottom: Math.round(vh - r.bottom),
    },
  });
}

function stopDrag() {
  dragging.value = false;
  window.removeEventListener('pointermove', onMove);
  if (dragMoved) persistBadgePos();
}

function toggle() {
  if (dragMoved) {
    dragMoved = false;
    return;
  }
  togglePanel();
}

function startResize(e) {
  if (e.button !== 0 || maximized.value) return;
  e.preventDefault();
  resizeStart.x = e.clientX;
  resizeStart.y = e.clientY;
  resizeStart.w = size.w;
  resizeStart.h = size.h;
  resizing.value = true;
  window.addEventListener('pointermove', onResizeMove);
  window.addEventListener('pointerup', stopResize, { once: true });
}

function onResizeMove(e) {
  if (!resizing.value) return;
  e.preventDefault(); // 缩放过程中不选中宿主文本
  size.w = clampW(resizeStart.w + (e.clientX - resizeStart.x));
  size.h = clampH(resizeStart.h + (e.clientY - resizeStart.y));
}

function stopResize() {
  resizing.value = false;
  window.removeEventListener('pointermove', onResizeMove);
  savePrefs({ panel: { width: size.w, height: size.h } });
}

function cycleTheme() {
  savePrefs({ panel: { themeMode: nextThemeMode(state.prefs.panel.themeMode) } });
  applyTheme();
}

/** 插件让它自己那个功能页直接亮出来（api.ui.open()） */
function handleOpenRequest(id) {
  if (id) {
    const hit = featureTabs.value.find(
      (t) => t.id === id || t.id.endsWith(`.${id}`) || t.feature?.pluginId === id,
    );
    if (hit) activate(hit.id);
  }
  state.open = true;
  return true;
}

/* ----------------------------- 偏好恢复（契约 §4.4） ----------------------------- */

function isValidTab(id) {
  return (
    id === HOME_TAB ||
    id === DIAG_TAB ||
    featureTabs.value.some((f) => f.id === id)
  );
}

function restoreFromPrefs() {
  const p = state.prefs;
  // 徽标永久可见：隐藏能力已移除（× 按钮没了），历史遗留的 badge.hidden=true
  // 一律作废 —— 否则老用户「关过一次就永远找不回来」（2026-12-25 真机实测）。
  state.collapsed = false;
  if (typeof p.badge?.left === 'number' && typeof p.badge?.top === 'number') {
    pos.left = p.badge.left;
    pos.top = p.badge.top;
    pos.right = null;
    pos.bottom = null;
  } else {
    pos.right = typeof p.badge?.right === 'number' ? p.badge.right : 16;
    pos.bottom = typeof p.badge?.bottom === 'number' ? p.badge.bottom : 16;
    pos.left = null;
    pos.top = null;
  }
  // 面板尺寸 + 当前页
  if (typeof p.panel?.width === 'number') size.w = clampW(p.panel.width);
  if (typeof p.panel?.height === 'number') size.h = clampH(p.panel.height);
  const tab = p.panel?.activeTab;
  if (tab && isValidTab(tab)) activeId.value = tab;
  // 主题（auto 跟随系统，watchSystemTheme 已装好）
  applyTheme();
}

/* ----------------------------- 生命周期 ----------------------------- */

onMounted(() => {
  els.dock = dockEl.value;
  applyTheme();
  const ui = window.__CDE_UI__;
  if (ui?.on) {
    unsubscribeFeatures = ui.on('features', onFeatures);
    unsubscribeActions = ui.on('quickActions', onQuickActions);
  } else if (ui?.subscribe) {
    unsubscribeFeatures = ui.subscribe(onFeatures);
  }
  if (ui) ui.openHandler = handleOpenRequest;
  refresh();
  loadPlugins();
  startPluginsPoll();
  if (state.prefsLoaded) restoreFromPrefs();
});

onBeforeUnmount(() => {
  stopDrag();
  stopResize();
  // 插件列表轮询随组件销毁停掉：否则每次重注入都会漏一个 6s 定时器，
  // 老实例闭包持有整份插件列表与状态图，持续空转 fetch（挂机数小时的慢性泄漏）
  stopPluginsPoll();
  unsubscribeFeatures?.();
  unsubscribeActions?.();
  unmountActive();
  els.dock = null;
  const ui = window.__CDE_UI__;
  if (ui && ui.openHandler === handleOpenRequest) ui.openHandler = null;
});

watch(
  () => state.prefsLoaded,
  (loaded) => {
    if (loaded) restoreFromPrefs();
  },
);

// 远端改了徽标位置 / 面板尺寸（控制台四角选择器、另一会话拖拽）→ 实时重新应用。
// restoreFromPrefs 幂等；只在 badge/panel 相关键变化时触发，避免每 3s 轮询都闪一次。
watch(
  () => [state.prefs.badge, state.prefs.panel],
  ([b, p], [pb, pp]) => {
    if (!state.prefsLoaded) return;
    if (JSON.stringify(b) !== JSON.stringify(pb) || JSON.stringify(p) !== JSON.stringify(pp)) {
      restoreFromPrefs();
    }
  },
);

watch(() => [state.open, activeId.value], mountActive);

// 面板每次展开都拉新状态（连接 / 插件启停可能刚变过）
watch(
  () => state.open,
  (open) => {
    if (open) {
      refresh();
      loadPlugins();
    }
  },
);
</script>

<template>
  <div
    v-if="state.role === 'main'"
    ref="dockEl"
    class="dock"
    :class="{ dragging, resizing, open: state.open, maximized }"
    :style="dockStyle"
  >
    <!-- 徽标只在面板收起时渲染：面板展开时自己就是右下角，留着徽标只会互相遮挡。
         没有关闭按钮 —— 可拖到窗口任意位置，点一下开合面板 -->
    <button
      v-if="!state.open"
      class="badge"
      type="button"
      title="CDP Enhancer：点击展开功能面板，可拖动"
      @pointerdown="startDrag"
      @click="toggle"
    >
      <span class="dot" :class="state.connected ? 'on' : 'off'"></span>
      <Icon name="zap" :size="12" class="bolt" />
      <span class="lbl">增强</span>
      <span v-if="features.length" class="count">{{ features.length }}</span>
    </button>

    <section v-if="state.open" class="panel" :class="{ maximized }" :style="panelStyle">
      <header class="head" @pointerdown="startDrag">
        <span class="dot" :class="state.connected ? 'on' : 'off'"></span>
        <span class="title">{{ appName }}</span>
        <span class="ver">{{ state.version === 'dev' ? 'dev' : `v${state.version}` }}</span>
        <span class="spacer"></span>
        <button
          class="icon"
          type="button"
          :title="maximized ? '还原面板' : '整屏模式（请求详情 / 长列表需要大视野）'"
          @click="maximized = !maximized"
        >
          <Icon :name="maximized ? 'minimize' : 'maximize'" :size="13" />
        </button>
        <button class="icon" type="button" :title="`关闭（${comboLabel}）`" @click="togglePanel(false)">
          <Icon name="x" :size="13" />
        </button>
      </header>

      <div class="layout">
        <!-- 左侧导航轨：首页 / 各插件功能 / 底部：诊断 · 主题 · 关闭 -->
        <nav class="rail">
          <button
            class="railbtn"
            type="button"
            :class="{ active: activeId === HOME_TAB }"
            title="首页"
            @click="activate(HOME_TAB)"
          >
            <Icon name="home" :size="17" />
          </button>

          <div v-if="featureTabs.length" class="rail-sep"></div>
          <button
            v-for="t in featureTabs"
            :key="t.id"
            class="railbtn"
            type="button"
            :class="{ active: activeId === t.id }"
            :title="t.title"
            @click="activate(t.id)"
          >
            <span v-if="t.iconHtml" class="fico" v-html="t.iconHtml"></span>
            <span v-else-if="t.iconText" class="fico txt">{{ t.iconText }}</span>
            <Icon v-else name="puzzle" :size="15" />
          </button>

          <div class="rail-flex"></div>

          <button
            class="railbtn"
            type="button"
            :class="{ active: activeId === DIAG_TAB }"
            title="诊断"
            @click="activate(DIAG_TAB)"
          >
            <Icon name="activity" :size="17" />
          </button>
          <button
            class="railbtn"
            type="button"
            :title="`主题：${themeLabel}（点击循环切换）`"
            @click="cycleTheme"
          >
            <Icon :name="themeIcon" :size="17" />
          </button>
          <button
            class="railbtn"
            type="button"
            :title="`关闭面板（${comboLabel}）`"
            @click="togglePanel(false)"
          >
            <Icon name="x" :size="17" />
          </button>
        </nav>

        <div class="body">
          <!-- 首页：增强中心 -->
          <div v-if="activeId === HOME_TAB" class="pane home">
            <div class="card">
              <div class="card-head">
                <Icon name="app-window" :size="13" />
                <span class="card-title">宿主</span>
                <span class="conn" :class="state.connected ? 'on' : 'off'">
                  {{ state.connected ? '已连接' : '未连接' }}
                </span>
              </div>
              <div class="row">
                <span class="k">应用</span>
                <span class="v">{{ appName }}</span>
              </div>
              <div class="row">
                <span class="k">连接状态</span>
                <span class="v">{{ state.connected ? '控制面已连接' : '控制面不可达' }}</span>
              </div>
              <div class="row">
                <span class="k">注入版本</span>
                <span class="v mono">
                  {{ state.version }}<template v-if="state.hash"> · {{ state.hash }}</template>
                </span>
              </div>
            </div>

            <!-- 快捷操作网格：来自插件 ui.quickAction，点击 run() -->
            <div v-if="hasEntry" class="card">
              <div class="card-head">
                <Icon name="zap" :size="13" />
                <span class="card-title">快捷操作</span>
              </div>
              <div class="qa-grid">
                <button
                  v-for="a in quickActions"
                  :key="a.id"
                  class="qa"
                  type="button"
                  :title="a.pluginName ? `${a.pluginName} · ${a.title}` : a.title"
                  @click="runAction(a)"
                >
                  <span v-if="actionIcon(a).iconHtml" class="qa-ico" v-html="actionIcon(a).iconHtml"></span>
                  <span v-else-if="actionIcon(a).iconText" class="qa-ico txt">{{ actionIcon(a).iconText }}</span>
                  <Icon v-else name="zap" :size="15" class="qa-ico" />
                  <span class="qa-lbl">{{ a.title }}</span>
                  <span v-if="a.badge" class="qa-badge">{{ a.badge }}</span>
                </button>
              </div>
            </div>

            <!-- 一个功能页与快捷操作都没有 → 空态 -->
            <div v-if="!hasEntry" class="empty">
              <Icon name="inbox" :size="26" />
              <div class="empty-t">还没有插件功能</div>
              <div class="empty-s">启用带界面功能的插件后，功能页与快捷操作会出现在这里</div>
            </div>

            <!-- 功能开关：控制面插件列表（只显示带界面页的插件，按 name 排序） -->
            <div v-if="plugins.length" class="card">
              <div class="card-head">
                <Icon name="puzzle" :size="13" />
                <span class="card-title">功能开关</span>
              </div>
              <div v-for="p in plugins" :key="p.id" class="plug">
                <div class="plug-info">
                  <div class="plug-name">{{ p.name || p.id }}</div>
                  <div class="plug-meta mono">{{ p.version ? `v${p.version}` : p.id }}</div>
                </div>
                <button
                  class="switch"
                  type="button"
                  :class="{ on: p.enabled !== false, busy: p.busy }"
                  :disabled="p.busy"
                  :title="p.enabled !== false ? '停用（会重注入）' : '启用（会重注入）'"
                  @click="togglePlugin(p)"
                >
                  <span class="knob"></span>
                </button>
              </div>
            </div>
          </div>

          <!-- 诊断页：原状态页内容原样搬入 -->
          <div v-else-if="activeId === DIAG_TAB" class="pane">
            <div class="row">
              <span class="k">目标应用</span>
              <span class="v">{{ state.appId ?? '—' }}</span>
            </div>
            <div class="row">
              <span class="k">注入版本</span>
              <span class="v mono">
                {{ state.version }}<template v-if="state.hash"> · {{ state.hash }}</template>
              </span>
            </div>
            <div class="row">
              <span class="k">已附着页面</span>
              <span class="v">{{ sessions.length }} 个</span>
            </div>
            <div class="row">
              <span class="k">已注册功能</span>
              <span class="v">{{ features.length }} 个</span>
            </div>

            <ul v-if="sessions.length" class="sessions">
              <li v-for="s in sessions" :key="s.id">
                <span class="sid mono">{{ s.id.slice(-8) }}</span>
                <span class="url">{{ s.url || '(about:blank)' }}</span>
              </li>
            </ul>

            <div class="actions">
              <button class="btn" type="button" @click="refresh">刷新状态</button>
              <button class="btn ghost" type="button" @click="reinject">重新注入</button>
            </div>

            <div v-if="state.lastError" class="err">{{ state.lastError }}</div>

            <div v-if="state.events.length" class="events">
              <div class="events-head">最近消息</div>
              <div v-for="(e, i) in state.events" :key="i" class="event">
                <span class="mono">{{ e.at }}</span>
                <span class="etext">{{ e.text }}</span>
              </div>
            </div>

            <div class="hint">
              {{ comboLabel }} 开合面板 · 拖拽标题栏移动 · 拖右下角缩放 · 徽标可拖到窗口任意位置
            </div>
          </div>

          <!-- 插件功能页：容器与挂载逻辑不变 -->
          <div v-else class="pane pane-feature" ref="paneEl"></div>

          <div v-if="mountError" class="err pane-err">{{ mountError }}</div>
        </div>
      </div>

      <!-- 右下角拖拽缩放 -->
      <div
        v-if="!maximized"
        class="rz"
        title="拖拽缩放面板"
        @pointerdown="startResize"
      ></div>
    </section>

    <div v-if="state.toast && !maximized" class="toast">{{ state.toast.text }}</div>
  </div>
</template>
