<!--
  网络请求监听 —— 页面侧 UI（script setup 新链路，构建期编译）。
  原为 page.js 命令式拼 DOM（api.dom.create + cssText），迁移后由 SFC 模板声明式渲染；
  布局（v2.2.3）：参考 Chrome DevTools Network 面板 ——
    工具栏 → 过滤栏 → 左右分栏：左侧列表（列头：名称/状态/类型/时间 + 斑马纹行）
    右侧请求详情（页签：头信息 / 响应体），详情内容可选中可复制（覆盖浮层全局 user-select:none）。
-->
<template>
  <div class="nm-root">
    <!-- 工具栏：连接状态 + 操作 -->
    <div class="nm-toolbar">
      <span class="nm-dot" :style="{ background: dotColor }"></span>
      <span class="nm-status">{{ statusText }}</span>
      <button type="button" class="nm-btn" @click="togglePause">{{ pauseLabel }}</button>
      <button type="button" class="nm-btn" @click="clearAll">清空</button>
      <button type="button" class="nm-btn" @click="rescan">重扫</button>
    </div>

    <!-- 过滤栏（DevTools Filter） -->
    <div class="nm-filter">
      <input v-model="filter" class="nm-filter-input" placeholder="过滤（URL 包含…，支持 method:/status: 前缀）" />
      <input id="netmon-hdr" type="checkbox" :checked="captureHeaders" @change="onHdrChange" />
      <label class="nm-hdr-label" for="netmon-hdr">记头</label>
    </div>

    <!-- 左右容器（详情悬浮定位，不挤压列表） -->
    <div class="nm-main">
      <!-- 左列：列表头 + 行列表 -->
      <div class="nm-left">
        <div class="nm-thead">
          <div class="nm-th nm-th-name">名称</div>
          <div class="nm-th nm-th-status">状态</div>
          <div class="nm-th nm-th-type">类型</div>
          <div class="nm-th nm-th-time">时间</div>
        </div>
        <div ref="listEl" class="nm-list">
          <div v-if="!state" class="nm-empty nm-empty-loading">加载中…</div>
          <template v-else>
            <div v-if="!viewRows.length" class="nm-empty">{{ emptyText }}</div>
            <div
              v-for="r in viewRows"
              :key="r.id"
              class="nm-row"
              :class="{ 'is-selected': r.id === selectedId }"
              @click="select(r.id)"
            >
              <div class="nm-cell-name">
                <span class="nm-method" :style="{ color: methodColor(r.method) }">{{ r.method }}</span>
                <span class="nm-name" :title="r.url">{{ shortName(r.url) }}</span>
              </div>
              <div
                class="nm-cell-status"
                :title="r.error ? `错误: ${r.error}` : r.status != null ? `${r.status}` : ''"
                :style="{ color: statusColor(r) }"
              >
                {{ r.error ? '✕' : (r.status ?? '…') }}
              </div>
              <div class="nm-cell-type" :title="r.mime || ''">{{ typeOf(r) }}</div>
              <div class="nm-cell-time" :title="typeof r.time === 'string' ? `开始于 ${r.time.slice(11, 19)}` : ''">
                {{ r.error ? '' : r.durationMs != null ? `${r.durationMs}ms` : '' }}
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- 右侧请求详情（悬浮定位，不占列表宽度） -->
      <div v-if="sel" class="nm-detail">
        <div class="nm-tabs">
          <button type="button" class="nm-tab" :class="{ 'is-active': activeTab === 'headers' }" @click="activeTab = 'headers'">头信息</button>
          <button type="button" class="nm-tab" :class="{ 'is-active': activeTab === 'body' }" @click="activeTab = 'body'">响应体</button>
          <span class="nm-tab-spacer"></span>
          <button type="button" class="nm-close" title="关闭详情" @click="closeDetail">✕</button>
        </div>
        <div class="nm-detail-body">
          <!-- 头信息页签：常规 + 请求头 + 响应头 -->
          <template v-if="activeTab === 'headers'">
            <div class="nm-gen">{{ genText }}</div>
            <div class="nm-sec-title">请求头</div>
            <div class="nm-headers" :class="{ 'is-none': !hasHeaders(sel.reqHeaders) }">{{ headersText(sel.reqHeaders) }}</div>
            <div class="nm-sec-title">响应头</div>
            <div class="nm-headers" :class="{ 'is-none': !hasHeaders(sel.resHeaders) }">{{ headersText(sel.resHeaders) }}</div>
          </template>
          <!-- 响应体页签：懒加载 + 缓存 -->
          <template v-else>
            <div class="nm-pre" :class="bodyState.cls" :data-meta="bodyState.meta">{{ bodyState.text }}</div>
          </template>
        </div>
      </div>
    </div>

    <!-- 日志（仅出错/操作时可见） -->
    <div v-if="logs.length" ref="logEl" class="nm-log">
      <div v-for="l in logs" :key="l.id">· {{ l.text }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
import { useApi, useCall, useInterval } from '@cdp-enhancer/plugin-sdk';

const api = useApi().api;
const call = useCall();

/* ----------------------------- 状态（原 buildUi 闭包变量的响应式映射） ----------------------------- */

const state = ref<any>(null);
const filter = ref('');
const selectedId = ref<number | null>(null); // DevTools 式：选中行 + 右侧详情
const activeTab = ref<'headers' | 'body'>('headers');
const captureHeaders = ref(true);
const bodyCache = reactive(new Map<number, any>()); // 记录 id → /body 结果（含错误），避免轮询反复拉取
const bodyLoading = new Set<number>(); // 防同一 id 并发重复请求（非响应式）
let lastCount = -1; // 判断是否有新记录 → 自动吸底
const logs = ref<{ id: number; text: string }[]>([]);
let logSeq = 0;

const listEl = ref<HTMLElement | null>(null);
const logEl = ref<HTMLElement | null>(null);

/* ----------------------------- 工具函数（与原 page.js 一致） ----------------------------- */

/** 详情内容可选中/可复制：浮层全局 user-select:none，详情区内强制恢复（SELECTABLE 已并入 .nm-gen/.nm-headers/.nm-pre/.nm-detail-body） */

function statusColor(r: any) {
  if (r.error) return '#f28b82';
  if (r.status == null) return '#9aa0a6';
  if (r.status < 300) return '#81c995';
  if (r.status < 400) return '#fdd663';
  return '#f28b82';
}

function methodColor(m: string) {
  const c: Record<string, string> = { GET: '#8ab4f8', POST: '#c58af9', PUT: '#fdd663', DELETE: '#f28b82', PATCH: '#fdd663' };
  return c[m] || '#9aa0a6';
}

/** 短名：路径最后一段（DevTools 风格的 Name 列），完整 URL 放 title */
function shortName(url: string) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop() || '/';
    return seg + (u.search || '');
  } catch {
    return url;
  }
}

function typeOf(r: any) {
  if (r.type) return r.type;
  const m = (r.mime || '').split(';')[0];
  if (m.includes('json')) return 'json';
  if (m.includes('html')) return 'doc';
  if (m.includes('css')) return 'css';
  if (m.includes('javascript')) return 'js';
  if (m.startsWith('image/')) return 'img';
  if (m.includes('font')) return 'font';
  return m || '';
}

function hasHeaders(headers: any) {
  return !!headers && Object.keys(headers).length > 0;
}

function headersText(headers: any) {
  if (!hasHeaders(headers)) return '（未记录）';
  return Object.entries(headers)
    .map(([k, v]) => (k === '__truncated__' ? '…（头过多已截断）' : `${k}: ${v}`))
    .join('\n');
}

/* ----------------------------- 派生状态 ----------------------------- */

const conns = computed(() => state.value?.connections || []);
const dotColor = computed(() => {
  if (!state.value) return '#64748b'; // 连接中（原初始色）
  return conns.value.length ? '#81c995' : '#fdd663';
});
const statusText = computed(() => {
  if (!state.value) return '正在连接…';
  const apps = [...new Set(conns.value.map((c: any) => c.app))];
  return conns.value.length
    ? `监听中: ${apps.join(', ')}（${conns.value.length} 页）· 共 ${state.value.total} 条`
    : '没有活动会话 —— 打开一个被增强的应用即自动开始';
});
const pauseLabel = computed(() => (state.value?.settings?.paused ? '继续' : '暂停'));

function matchesFilter(r: any) {
  const raw = filter.value.trim();
  if (!raw) return true;
  // DevTools 风格前缀：method:xxx / status:xxx，否则按 URL 子串
  const m = raw.match(/^(method|status):(\S*)$/i);
  if (m) {
    const v = m[2].toLowerCase();
    if (m[1] === 'method') return (r.method || '').toLowerCase().includes(v);
    return String(r.status ?? '').includes(v);
  }
  return r.url.toLowerCase().includes(raw.toLowerCase());
}

const filteredRows = computed(() => (state.value?.requests || []).filter(matchesFilter));
// 列表（最新在上；上限 160 行防卡顿）
const viewRows = computed(() => filteredRows.value.slice(0, 160));

const emptyText = computed(() =>
  state.value
    ? state.value.total
      ? '没有匹配的请求'
      : '暂无请求记录（应用主进程直接发出的请求不经渲染进程，CDP 看不到）'
    : '',
);

const sel = computed(() => (state.value?.requests || []).find((x: any) => x.id === selectedId.value) ?? null);

/** 头信息页签的常规信息块（URL/方法/状态码/类型/MIME/开始时间/耗时） */
const genText = computed(() => {
  const r = sel.value;
  if (!r) return '';
  const rows = [
    ['URL', r.url],
    ['方法', r.method],
    ['状态码', r.error ? `✕ ${r.error}` : r.status ?? '（进行中…）'],
    ['类型', typeOf(r) || '—'],
    ['MIME', r.mime || '—'],
    ['开始时间', typeof r.time === 'string' ? r.time.slice(11, 19) : r.time],
    ['耗时', r.durationMs != null ? `${r.durationMs} ms` : '—'],
  ];
  if (r.note) rows.push(['备注', r.note]);
  return rows.map(([k, v]) => `${k}: ${v ?? ''}`).join('\n');
});

/** 响应体页签的展示状态：读取中 / 错误 / 二进制 / 正文 */
const bodyState = computed(() => {
  const r = sel.value;
  if (!r) return { text: '', cls: '', meta: undefined as string | undefined };
  const d = bodyCache.get(r.id);
  if (!d) return { text: '读取中…', cls: 'is-loading', meta: undefined };
  if (!d.ok) return { text: `（${d.error}）`, cls: 'is-muted', meta: undefined };
  if (d.binary)
    return { text: `（二进制内容，${d.mime || '未知类型'}，${d.size} 字节 —— 不展示）`, cls: 'is-muted', meta: undefined };
  const label = d.truncated ? ' · 已截断' : '';
  return { text: d.body || '（空响应体）', cls: '', meta: `${d.size} 字节 · ${d.mime || ''}${label}` };
});

/* ----------------------------- 行为（与原 page.js 逐个对应） ----------------------------- */

function log(msg: string) {
  logs.value.push({ id: ++logSeq, text: msg });
  while (logs.value.length > 20) logs.value.shift();
  nextTick(() => {
    if (logEl.value) logEl.value.scrollTop = logEl.value.scrollHeight;
  });
}

function toast(msg: string) {
  api.ui.toast?.(msg, 2000);
  log(msg);
}

async function togglePause() {
  const paused = !state.value?.settings?.paused;
  await call('/settings', 'POST', { settings: { paused } });
  toast(paused ? '已暂停记录' : '继续记录');
  refresh();
}

async function clearAll() {
  await call('/clear', 'POST', {});
  selectedId.value = null;
  bodyCache.clear();
  bodyLoading.clear();
  lastCount = -1;
  toast('已清空');
  refresh();
}

async function rescan() {
  const r = await call<any>('/rescan', 'POST', {});
  toast(`重扫完成，监听 ${r.connections} 个页面`);
  refresh();
}

function onHdrChange(e: Event) {
  call('/settings', 'POST', { settings: { captureHeaders: (e.target as HTMLInputElement).checked } });
}

function select(id: number) {
  selectedId.value = id;
}

function closeDetail() {
  selectedId.value = null;
}

/** 响应体懒加载：选中行切到「响应体」页签且无缓存时拉一次 */
watch([sel, activeTab], ([r, tab]) => {
  if (!r || tab !== 'body') return;
  if (bodyCache.has(r.id) || bodyLoading.has(r.id)) return;
  bodyLoading.add(r.id);
  call<any>(`/body?id=${r.id}`)
    .then((d) => bodyCache.set(r.id, d))
    .catch((e: any) => bodyCache.set(r.id, { ok: false, error: e.message || String(e) }))
    .finally(() => bodyLoading.delete(r.id));
});

async function refresh() {
  try {
    const data = await call<any>('/state');
    // 滚动位置保持：无新记录还原原位置；有新记录且原本在底部则吸底
    const hadNew = (data.requests || []).length !== lastCount;
    const before = listEl.value;
    const keepScroll = before?.scrollTop ?? 0;
    const nearBottom = !!before && before.scrollTop + before.clientHeight >= before.scrollHeight - 8;

    state.value = data;
    captureHeaders.value = data.settings?.captureHeaders !== false;
    await nextTick();

    const el = listEl.value;
    const nowHasRows = viewRows.value.length > 0;
    if (el && nowHasRows) {
      if (hadNew && nearBottom) el.scrollTop = el.scrollHeight;
      else el.scrollTop = Math.min(keepScroll, el.scrollHeight);
    }
    lastCount = nowHasRows ? (data.requests || []).length : -1;
  } catch (e: any) {
    log('刷新失败: ' + (e.message || e));
  }
}

// 3s 轮询（useInterval 在 setup 顶层同步调用，随组件卸载自动清理）
useInterval(() => refresh(), 3000);

onMounted(() => {
  refresh();
});
</script>

<style scoped>
  /* 根：原样式打在功能页容器（.pane-feature）上，迁移后由组件根元素承载（布局语义不变） */
  .nm-root {
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  /* 工具栏（状态 + 操作） */
  .nm-toolbar {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 6px;
    font-size: 10px;
    color: #9aa0a6;
  }
  .nm-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex: 0 0 auto;
    background: #64748b;
  }
  .nm-status {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .nm-btn {
    flex: 0 0 auto;
    padding: 2px 8px;
    border-radius: 5px;
    cursor: pointer;
    font-size: 10px;
    background: rgba(124, 58, 237, 0.16);
    color: #d8c8ff;
    border: 1px solid rgba(124, 58, 237, 0.35);
  }

  /* 过滤栏（DevTools Filter） */
  .nm-filter {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-bottom: 6px;
  }
  .nm-filter-input {
    flex: 1;
    min-width: 0;
    background: #1c1c1e;
    color: #e6e6ea;
    border: 1px solid rgba(124, 58, 237, 0.35);
    border-radius: 5px;
    padding: 3px 8px;
    font-size: 11px;
    outline: none;
  }
  .nm-hdr-label {
    font-size: 10px;
    color: #cbd5e1;
    cursor: pointer;
    flex: 0 0 auto;
  }

  /* 左右容器（详情悬浮定位，不挤压列表） */
  .nm-main {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    gap: 6px;
    align-items: stretch;
    position: relative;
  }
  /* 左列：列表头 + 行列表（始终占满全宽，详情打开时悬浮覆盖其右半部分） */
  .nm-left {
    flex: 1 1 100%;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .nm-thead {
    display: flex;
    align-items: center;
    height: 20px;
    flex: 0 0 auto;
    font-size: 9px;
    font-weight: 600;
    color: #8b93a1;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    background: rgba(124, 58, 237, 0.1);
    border-bottom: 1px solid rgba(124, 58, 237, 0.25);
    border-radius: 4px 4px 0 0;
  }
  .nm-th-name {
    flex: 1 1 0;
    min-width: 0;
    text-align: left;
    padding-left: 8px;
  }
  .nm-th-status {
    flex: 0 0 34px;
    min-width: 34px;
    text-align: center;
  }
  .nm-th-type {
    flex: 0 0 42px;
    min-width: 42px;
    text-align: center;
  }
  .nm-th-time {
    flex: 0 0 58px;
    min-width: 58px;
    text-align: right;
    padding-right: 6px;
  }
  .nm-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    border: 1px solid rgba(124, 58, 237, 0.22);
    border-top: none;
    border-radius: 0 0 4px 4px;
    background: rgba(0, 0, 0, 0.18);
  }
  .nm-empty {
    font-size: 11px;
    color: #94a3b8;
    text-align: center;
    padding: 10px 0;
    line-height: 1.6;
  }
  .nm-empty-loading {
    padding: 8px 0;
  }

  /* 请求行：斑马纹 + 悬停 + 选中（选中行不参与悬停变色，同原 mouseenter 判定） */
  .nm-row {
    display: flex;
    align-items: center;
    height: 22px;
    cursor: pointer;
    flex: 0 0 auto;
  }
  .nm-row:nth-child(even) {
    background: rgba(255, 255, 255, 0.025);
  }
  .nm-row:hover:not(.is-selected) {
    background: rgba(124, 58, 237, 0.14);
  }
  .nm-row.is-selected {
    background: rgba(124, 58, 237, 0.3);
    box-shadow: inset 2px 0 0 #a78bfa;
  }
  .nm-cell-name {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 5px;
    padding-left: 8px;
    overflow: hidden;
    white-space: nowrap;
  }
  .nm-method {
    flex: 0 0 auto;
    font-size: 9px;
    font-weight: 700;
  }
  .nm-name {
    flex: 1;
    min-width: 0;
    font-size: 11px;
    color: #e2e4ea;
    overflow: hidden;
    text-overflow: ellipsis;
    direction: rtl;
    text-align: left;
  }
  .nm-cell-status {
    flex: 0 0 34px;
    min-width: 34px;
    text-align: center;
    font-size: 10px;
    font-weight: 600;
  }
  .nm-cell-type {
    flex: 0 0 42px;
    min-width: 42px;
    text-align: center;
    font-size: 9px;
    color: #9aa0a6;
    white-space: nowrap;
    overflow: hidden;
  }
  .nm-cell-time {
    flex: 0 0 58px;
    min-width: 58px;
    text-align: right;
    padding-right: 6px;
    font-size: 9px;
    color: #6b7280;
  }

  /* 右侧请求详情（悬浮定位，不占列表宽度） */
  .nm-detail {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: 56%;
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 0;
    z-index: 5;
    border: 1px solid rgba(124, 58, 237, 0.35);
    border-radius: 6px;
    background: #161618;
    overflow: hidden;
    box-shadow: -6px 0 18px rgba(0, 0, 0, 0.45);
  }
  .nm-tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: 0 0 auto;
    padding: 0 4px;
    height: 26px;
    border-bottom: 1px solid rgba(124, 58, 237, 0.22);
    background: rgba(124, 58, 237, 0.08);
    user-select: none;
  }
  .nm-tab {
    padding: 3px 10px;
    border: none;
    background: transparent;
    color: #9aa0a6;
    cursor: pointer;
    font-size: 10px;
    border-radius: 4px 4px 0 0;
    font-weight: 400;
  }
  .nm-tab.is-active {
    background: rgba(124, 58, 237, 0.32);
    color: #e9defe;
    font-weight: 600;
  }
  .nm-tab-spacer {
    flex: 1;
  }
  .nm-close {
    padding: 1px 7px;
    border: none;
    background: transparent;
    color: #64748b;
    cursor: pointer;
    font-size: 11px;
  }
  /* 详情内容：可选中可复制（覆盖浮层全局 user-select:none） */
  .nm-detail-body {
    user-select: text;
    -webkit-user-select: text;
    cursor: text;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 6px 8px;
  }
  .nm-gen {
    user-select: text;
    -webkit-user-select: text;
    cursor: text;
    font-size: 10px;
    line-height: 1.7;
    color: #c8cdd6;
    background: rgba(0, 0, 0, 0.35);
    border-radius: 5px;
    padding: 6px 8px;
    margin-bottom: 4px;
    word-break: break-all;
  }
  .nm-sec-title {
    font-size: 10px;
    color: #a78bfa;
    margin: 6px 0 3px;
    font-weight: 600;
    user-select: none;
  }
  .nm-headers {
    user-select: text;
    -webkit-user-select: text;
    cursor: text;
    font-size: 10px;
    line-height: 1.55;
    color: #c8cdd6;
    background: rgba(0, 0, 0, 0.4);
    border-radius: 5px;
    padding: 5px 7px;
    overflow: auto;
    max-height: 150px;
    white-space: pre-wrap;
    word-break: break-all;
  }
  .nm-headers.is-none {
    background: none;
    padding: 0;
    overflow: visible;
    max-height: none;
    color: #64748b;
    cursor: default;
  }
  .nm-pre {
    user-select: text;
    -webkit-user-select: text;
    cursor: text;
    font-size: 10px;
    line-height: 1.55;
    color: #c8cdd6;
    background: rgba(0, 0, 0, 0.4);
    border-radius: 5px;
    padding: 6px 8px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }
  .nm-pre.is-loading {
    color: #64748b;
  }
  .nm-pre.is-muted {
    color: #94a3b8;
  }

  /* 日志（仅出错/操作时可见，v-if 控制 display） */
  .nm-log {
    flex: 0 0 auto;
    font-size: 10px;
    line-height: 1.5;
    color: #94a3b8;
    max-height: 44px;
    overflow: auto;
    border-top: 1px solid rgba(124, 58, 237, 0.25);
    padding-top: 4px;
    margin-top: 6px;
  }
</style>
