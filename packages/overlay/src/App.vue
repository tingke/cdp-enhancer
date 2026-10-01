<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { refresh, reinject, state, toggleCollapsed, togglePanel } from './bridge.js';

/** 功能注册表所在的全局名（与 constants.js 的 OVERLAY.uiGlobal 一致） */
const UI_GLOBAL = '__CDE_UI__';
/** 内置的「状态」页，id 用不可能与插件 id 撞车的形式 */
const STATUS_TAB = '__status__';

/**
 * 默认钉在窗口右下角：很多应用（VSCode 类、即时设计、Apifox…）把常驻控件也放右下，
 * 浮层占同一侧就把它们的入口盖住了。徽标可拖，拖完位置留在 reactive 上。
 * 用 right/bottom 而非 left/top 是为了让面板向上生长（不被窗口底边裁）。
 */
const pos = reactive({ right: 16, bottom: 16 });
const dragging = ref(false);
/** 整屏模式：面板撑满视口（看请求详情/长列表），再点还原回 750×667 */
const maximized = ref(false);
const dragOffset = { x: 0, y: 0 };
const dragSize = { w: 0, h: 0 };
/** 拖拽过程中产生的 click 不应该顺手开合面板 */
let dragMoved = false;

const dockStyle = computed(() =>
  pos.right === null
    ? { left: `${pos.left}px`, top: `${pos.top}px` }
    : { right: `${pos.right}px`, bottom: `${pos.bottom}px` },
);

/* ----------------------------- 功能页签 ----------------------------- */

const features = ref([]);
const activeId = ref(STATUS_TAB);
const paneEl = ref(null);
const mountError = ref(null);
let mountedFeature = null;
let unsubscribe = null;

const tabs = computed(() => [
  { id: STATUS_TAB, title: '状态', icon: '◉', builtin: true },
  ...features.value.map((f) => ({
    id: f.id,
    title: f.title || f.id,
    icon: f.icon || '✦',
    feature: f,
    builtin: false,
  })),
]);

function activate(id) {
  activeId.value = id;
}

/** 切页签 / 关面板时，先让上一个功能自己收拾干净 */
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
  const tab = tabs.value.find((t) => t.id === activeId.value);
  if (!tab || tab.builtin || !state.open) return;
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
  features.value = next;
  state.features = next;
  // 当前停留的功能被注销或重载掉了 → 退回「状态」，不然面板会空着
  if (activeId.value !== STATUS_TAB && !next.some((f) => f.id === activeId.value)) {
    activeId.value = STATUS_TAB;
  }
}

/* ----------------------------- 拖拽 / 开合 ----------------------------- */

function startDrag(e) {
  if (e.button !== 0) return;
  // 整屏模式下位置由样式居中接管，不允许拖
  if (maximized.value) return;
  // 徽标要能拖；标题栏里的按钮（关面板、隐藏徽标）不能拖
  if (e.target.closest('button.icon,button.collapse')) return;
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

function stopDrag() {
  dragging.value = false;
  window.removeEventListener('pointermove', onMove);
}

function toggle() {
  if (dragMoved) {
    dragMoved = false;
    return;
  }
  togglePanel();
}

function onCollapseClick(e) {
  // 彻底隐藏徽标（连小圆点都不留）——面板同时合上。
  // 呼回途径：⌘⇧E（onKey 里恢复徽标并展开面板）。
  togglePanel(false);
  toggleCollapsed(true);
  e.stopPropagation();
}

function onKey(e) {
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'e') {
    e.preventDefault();
    e.stopPropagation();
    if (state.collapsed) toggleCollapsed(false);
    togglePanel();
  }
}

/* ----------------------------- 状态页数据 ----------------------------- */

const sessions = computed(() => {
  const list = state.status?.sessions ?? [];
  return list.flatMap((s) => s.targets ?? []);
});

/** 插件让它自己那个功能页直接亮出来（api.ui.open()） */
function handleOpenRequest(id) {
  if (id) {
    const hit = tabs.value.find(
      (t) => t.id === id || t.id.endsWith(`.${id}`) || t.feature?.pluginId === id,
    );
    if (hit) activeId.value = hit.id;
  }
  state.open = true;
  return true;
}

onMounted(() => {
  window.addEventListener('keydown', onKey, true);
  const ui = window[UI_GLOBAL];
  if (ui?.subscribe) unsubscribe = ui.subscribe(onFeatures);
  if (ui) ui.openHandler = handleOpenRequest;
  refresh();
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true);
  stopDrag();
  unsubscribe?.();
  unmountActive();
  const ui = window[UI_GLOBAL];
  if (ui && ui.openHandler === handleOpenRequest) ui.openHandler = null;
});

watch(() => [state.open, activeId.value], mountActive);
</script>

<template>
  <div
    v-if="state.role === 'main'"
    class="dock"
    :class="{ dragging, open: state.open, collapsed: state.collapsed, maximized }"
    :style="dockStyle"
  >
    <!-- 徽标只在「未隐藏且面板收起」时渲染：面板展开时自己就是右下角，
         留着徽标只会挤在一起互相遮挡；隐藏后 ⌘⇧E 随时呼回 -->
    <button
      v-if="!state.collapsed && !state.open"
      class="badge"
      type="button"
      title="CDP Enhancer：点击展开功能面板，可拖动"
      @pointerdown="startDrag"
      @click="toggle"
    >
      <span class="dot" :class="state.connected ? 'on' : 'off'"></span>
      <span class="bolt">⚡</span>
      <span class="lbl">增强</span>
      <span v-if="features.length" class="count">{{ features.length }}</span>
      <button
        class="collapse"
        type="button"
        title="隐藏徽标（⌘⇧E 随时呼回）"
        @pointerdown.stop
        @click.stop="onCollapseClick"
      >×</button>
    </button>

    <section v-if="state.open && !state.collapsed" class="panel" :class="{ maximized }">
      <header class="head" @pointerdown="startDrag">
        <span class="dot" :class="state.connected ? 'on' : 'off'"></span>
        <span class="title">CDP Enhancer</span>
        <span class="ver">v{{ state.version }}</span>
        <button
          class="icon"
          type="button"
          :title="maximized ? '还原面板（750×667）' : '整屏（请求详情 / 长列表需要大视野）'"
          @click="maximized = !maximized"
        >{{ maximized ? '⤡' : '⛶' }}</button>
        <button class="icon" type="button" title="关闭（⌘⇧E）" @click="togglePanel(false)">×</button>
      </header>

      <nav class="tabs">
        <button
          v-for="t in tabs"
          :key="t.id"
          class="tab"
          type="button"
          :class="{ active: t.id === activeId }"
          @click="activate(t.id)"
        >
          <span class="ico">{{ t.icon }}</span>
          <span class="lbl">{{ t.title }}</span>
        </button>
      </nav>

      <div class="body">
        <div v-if="activeId === STATUS_TAB" class="pane">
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

          <div class="hint">⌘⇧E 开合面板 · 拖拽标题栏移动 · 徽标 × 隐藏（⌘⇧E 呼回）</div>
        </div>

        <div v-else class="pane pane-feature" ref="paneEl"></div>

        <div v-if="mountError" class="err">{{ mountError }}</div>
      </div>
    </section>
  </div>
</template>
