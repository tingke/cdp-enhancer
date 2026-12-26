<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { Icon } from '@cdp-enhancer/ui/vue';
import { useApi } from '@cdp-enhancer/plugin-sdk';
import {
  STYLE_GROUPS,
  appId,
  childOutline,
  getService,
  hover,
  overrides,
  pinned,
  picking,
  replayOn,
  styleRows,
  type StyleRow,
} from './service';

const api = useApi().api;
const svc = getService(api);

/* ------------------------------ 拾取 ------------------------------ */

const statusText = computed(() => {
  if (picking.value) {
    return hover.value ? `${hover.value.label} · ${hover.value.size}` : '拾取中：移动鼠标选中，Esc 退出';
  }
  if (pinned.value) return `已钉住 ${pinned.value.label} · ${pinned.value.size}`;
  return '点击拾取或按 ⌘⇧I 开始';
});

function togglePick() {
  svc.togglePicking();
}

/* ------------------------------ 面包屑 / 属性 ------------------------------ */

function selectChain(el: Element) {
  svc.selectElement(el);
}

async function copy(text: string, label = '已复制') {
  if (!text) return;
  try {
    await navigator.clipboard?.writeText(text);
    api.ui?.toast?.(label, 1600);
  } catch {
    api.ui?.toast?.('复制失败，请手动选中', 1600);
  }
}

/* ------------------------------ 选择器候选 ------------------------------ */

const STRATEGY_LABEL: Record<string, string> = {
  id: 'ID',
  testid: 'TESTID',
  data: 'DATA',
  aria: 'ARIA',
  text: 'TEXT',
  path: 'PATH',
};

function matchesLabel(c: { unique: boolean; matches: number }): string {
  if (c.matches === -1) return '未知';
  if (c.unique) return '唯一';
  return `匹配 ${c.matches} 个`;
}

/* ------------------------------ 计算样式 ------------------------------ */

const styleFilter = ref('');
const editing = ref<{ prop: string; value: string } | null>(null);
const editRef = ref<HTMLInputElement | null>(null);

const groupedStyles = computed(() => {
  const kw = styleFilter.value.trim().toLowerCase();
  const rows = kw
    ? styleRows.value.filter(
        (r) => r.prop.toLowerCase().includes(kw) || r.value.toLowerCase().includes(kw),
      )
    : styleRows.value;
  return STYLE_GROUPS.map((g) => ({ title: g.title, rows: rows.filter((r) => r.group === g.title) })).filter(
    (g) => g.rows.length,
  );
});

function startEdit(row: StyleRow) {
  editing.value = { prop: row.prop, value: row.value };
  void nextTick(() => {
    editRef.value?.focus();
    editRef.value?.select();
  });
}

function commitEdit() {
  if (!editing.value) return;
  const v = editing.value.value.trim();
  if (v) svc.applyStyle(editing.value.prop, v);
  editing.value = null;
}

function cancelEdit() {
  editing.value = null;
}

function isInitialled(prop: string): boolean {
  const p = pinned.value;
  if (!p) return false;
  return svc.entriesFor(p.selector).some((e) => e.prop === prop && e.value === 'initial');
}

/* ------------------------------ 布局可视化 ------------------------------ */

const layoutInfo = computed(() => (pinned.value?.isFlexGrid ? svc.childInfo() : ''));

function toggleOutline() {
  svc.toggleChildOutline(!childOutline.value);
}

/* ------------------------------ 覆盖持久化 ------------------------------ */

const entries = computed(() => overrides.value[appId.value] ?? []);

function toggleReplay() {
  svc.setReplay(!replayOn.value);
}

function removeEntry(i: number) {
  svc.deleteEntryAt(i);
}

function clearEntries() {
  svc.clearEntries();
  api.ui?.toast?.('已清空当前应用的覆盖', 1800);
}

function copyAsCss() {
  const css = svc.copyAsCss();
  if (!css) {
    api.ui?.toast?.('当前元素还没有可复制的改动', 1600);
    return;
  }
  void copy(css, '已复制为 CSS');
}
</script>

<template>
  <div class="ep-root">
    <!-- 拾取工具条 -->
    <div class="ep-toolbar">
      <button type="button" class="ep-btn ep-pick" :class="{ 'is-on': picking }" @click="togglePick">
        <Icon name="mouse-pointer" :size="13" />
        <span>{{ picking ? '停止拾取' : '拾取元素' }}</span>
      </button>
      <span class="ep-kbd">⌘⇧I</span>
      <span class="ep-status" :title="statusText">{{ statusText }}</span>
    </div>

    <!-- 空态提示 -->
    <div v-if="!pinned" class="ep-card ep-hint">
      <Icon name="eye" :size="15" />
      <div>
        <div class="ep-hint-t">在任何被增强的应用里检查元素</div>
        <div class="ep-hint-s">拾取 → 盒模型高亮 → 点选钉住 → 改样式可持久化为覆盖，导航后自动重放。</div>
      </div>
    </div>

    <template v-if="pinned">
      <!-- 面包屑 + 基本信息 -->
      <div class="ep-card">
        <div class="ep-crumb">
          <template v-for="(n, i) in pinned.chain" :key="i">
            <span v-if="i" class="ep-crumb-sep">›</span>
            <button
              type="button"
              class="ep-crumb-item"
              :class="{ 'is-target': i === pinned.chain.length - 1 }"
              :title="n.label"
              @click="selectChain(n.el)"
            >
              {{ n.label }}
            </button>
          </template>
        </div>
        <div class="ep-meta">
          <span class="ep-meta-tag">{{ pinned.label }}</span>
          <span class="ep-meta-dim">{{ pinned.size }}</span>
          <span v-if="pinned.testid" class="ep-chip ep-chip-ok">testid: {{ pinned.testid }}</span>
        </div>
      </div>

      <!-- 属性表 -->
      <div v-if="pinned.attrs.length" class="ep-card">
        <div class="ep-card-head">
          <Icon name="list" :size="12" />
          <span>属性</span>
          <span class="ep-count">{{ pinned.attrs.length }}</span>
        </div>
        <div class="ep-table">
          <div v-for="a in pinned.attrs" :key="a.name" class="ep-row">
            <span class="ep-cell ep-attr-name" :title="a.name">{{ a.name }}</span>
            <span class="ep-cell ep-mono ep-attr-value" :title="a.value">{{ a.value || '—' }}</span>
            <button type="button" class="ep-icon-btn" :title="`复制 ${a.name}`" @click="copy(a.value, `已复制 ${a.name}`)">
              <Icon name="copy" :size="12" />
            </button>
          </div>
        </div>
      </div>

      <!-- 选择器候选 -->
      <div class="ep-card">
        <div class="ep-card-head">
          <Icon name="code" :size="12" />
          <span>选择器</span>
        </div>
        <div class="ep-row ep-xpath">
          <span class="ep-badge ep-badge-path">XPATH</span>
          <span class="ep-cell ep-mono ep-sel-text" :title="pinned.xpath">{{ pinned.xpath }}</span>
          <button type="button" class="ep-icon-btn" title="复制 XPath" @click="copy(pinned.xpath, '已复制 XPath')">
            <Icon name="copy" :size="12" />
          </button>
        </div>
        <div v-for="c in pinned.candidates" :key="c.strategy + c.selector" class="ep-row ep-cand">
          <span class="ep-badge" :class="`ep-badge-${c.strategy}`">{{ STRATEGY_LABEL[c.strategy] || c.strategy }}</span>
          <span
            class="ep-cell ep-mono ep-sel-text"
            :title="c.strategy === 'text' ? '文本选择器（Playwright 语义）：用下方 JS 片段执行' : c.selector"
          >
            {{ c.selector }}
          </span>
          <span class="ep-chip" :class="c.unique ? 'ep-chip-ok' : c.matches === 0 ? 'ep-chip-err' : 'ep-chip-warn'">
            {{ matchesLabel(c) }}
          </span>
          <button
            type="button"
            class="ep-icon-btn"
            :title="c.strategy === 'text' ? '复制等价 JS 片段' : '复制 document.querySelector 片段'"
            @click="copy(svc.jsSnippet(c), '已复制 JS 片段')"
          >
            <Icon name="terminal" :size="12" />
          </button>
          <button type="button" class="ep-icon-btn" title="复制选择器" @click="copy(c.selector, '已复制选择器')">
            <Icon name="copy" :size="12" />
          </button>
        </div>
      </div>

      <!-- 布局可视化 -->
      <div v-if="pinned.isFlexGrid" class="ep-row ep-card ep-layout">
        <Icon name="grid" :size="13" />
        <span class="ep-cell" :title="layoutInfo">{{ layoutInfo || 'flex / grid 容器' }}</span>
        <button type="button" class="ep-switch" :class="{ on: childOutline }" title="显示子项轮廓" @click="toggleOutline">
          <span class="ep-knob"></span>
        </button>
      </div>

      <!-- 计算样式 -->
      <div class="ep-card">
        <div class="ep-card-head">
          <Icon name="settings" :size="12" />
          <span>计算样式</span>
          <span class="ep-head-actions">
            <button type="button" class="ep-mini-btn" title="复制当前元素的改动为 CSS" @click="copyAsCss">复制为 CSS</button>
            <button type="button" class="ep-mini-btn" title="撤销当前元素的全部改动" @click="svc.revertAll()">撤销全部</button>
          </span>
        </div>
        <div class="ep-filter">
          <Icon name="filter" :size="12" />
          <input v-model="styleFilter" type="text" class="ep-input" placeholder="过滤属性或值…" spellcheck="false" />
        </div>
        <template v-for="g in groupedStyles" :key="g.title">
          <div class="ep-group">{{ g.title }}</div>
          <div v-for="row in g.rows" :key="row.prop" class="ep-row ep-style-row" :class="{ 'is-edited': row.edited }">
            <span class="ep-cell ep-attr-name" :title="row.prop">{{ row.prop }}</span>
            <input
              v-if="editing && editing.prop === row.prop"
              ref="editRef"
              v-model="editing.value"
              type="text"
              class="ep-input ep-mono ep-edit"
              spellcheck="false"
              @keydown.enter.prevent="commitEdit"
              @keydown.esc.prevent="cancelEdit"
              @blur="cancelEdit"
            />
            <span v-else class="ep-cell ep-mono ep-attr-value" :title="`${row.prop}: ${row.value}`" @dblclick="startEdit(row)">
              {{ row.value || '—' }}
            </span>
            <span v-if="row.edited" class="ep-chip ep-chip-accent">已改</span>
            <button
              type="button"
              class="ep-icon-btn"
              :title="row.edited ? '撤销此属性' : '改值（回车生效）'"
              @click="row.edited ? svc.resetStyle(row.prop) : startEdit(row)"
            >
              <Icon :name="row.edited ? 'rotate-ccw' : 'sliders'" :size="12" />
            </button>
            <button
              type="button"
              class="ep-switch ep-switch-sm"
              :class="{ on: !isInitialled(row.prop) }"
              :title="isInitialled(row.prop) ? '恢复此属性（撤销 initial）' : '设为 initial'"
              @click="svc.toggleInitial(row.prop, !isInitialled(row.prop))"
            >
              <span class="ep-knob"></span>
            </button>
          </div>
        </template>
        <div v-if="!groupedStyles.length" class="ep-empty">无匹配的属性</div>
      </div>
    </template>

    <!-- 覆盖持久化 -->
    <div class="ep-card">
      <div class="ep-card-head">
        <Icon name="layers" :size="12" />
        <span>覆盖</span>
        <span class="ep-count">{{ entries.length }}</span>
        <span class="ep-head-actions">
          <button
            v-if="entries.length"
            type="button"
            class="ep-mini-btn"
            title="清空当前应用的全部覆盖并撤销内联样式"
            @click="clearEntries"
          >
            清空
          </button>
        </span>
      </div>
      <div class="ep-row ep-replay">
        <span class="ep-cell" title="开启后：导航 / 刷新 / DOM 变化时自动重新应用下方覆盖">重放覆盖</span>
        <button
          type="button"
          class="ep-switch"
          :class="{ on: replayOn }"
          :title="replayOn ? '关闭重放' : '开启重放'"
          @click="toggleReplay"
        >
          <span class="ep-knob"></span>
        </button>
      </div>
      <div v-for="(e, i) in entries" :key="e.selector + e.prop" class="ep-row ep-cand">
        <span class="ep-cell ep-mono ep-sel-text" :title="`${e.selector} → ${e.prop}: ${e.value}`">
          {{ e.prop }}: {{ e.value }}
          <span class="ep-sel-sub">{{ e.selector }}</span>
        </span>
        <span class="ep-chip" :class="e.disabled ? 'ep-chip-warn' : 'ep-chip-ok'">{{ e.disabled ? '停用' : '生效' }}</span>
        <button type="button" class="ep-icon-btn" :title="e.disabled ? '启用此条' : '停用此条'" @click="svc.setEntryDisabledAt(i, !e.disabled)">
          <Icon :name="e.disabled ? 'play' : 'pause'" :size="12" />
        </button>
        <button type="button" class="ep-icon-btn" title="删除此条" @click="removeEntry(i)">
          <Icon name="trash" :size="12" />
        </button>
      </div>
      <div v-if="!entries.length" class="ep-empty">改过的样式会按「选择器 + 属性」存在这里，可跨导航重放</div>
    </div>
  </div>
</template>

<style scoped>
.ep-root {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  font-size: var(--cde-fs-sm);
  color: var(--cde-text);
  line-height: 1.5;
}

.ep-root :deep(.cde-icon) {
  color: var(--cde-text-2);
}

/* ---------------- 工具条 ---------------- */
.ep-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ep-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: var(--cde-radius-3);
  border: 1px solid var(--cde-accent-border);
  background: var(--cde-accent-soft);
  color: var(--cde-accent-text);
  font-size: var(--cde-fs-xs);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: filter var(--cde-motion) var(--cde-ease);
}
.ep-btn:hover {
  filter: brightness(1.12);
}
.ep-btn.is-on {
  background: rgba(var(--cde-err-rgb) / 0.16);
  border-color: rgba(var(--cde-err-rgb) / 0.45);
  color: var(--cde-err);
}
.ep-kbd {
  flex: none;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid var(--cde-border);
  background: var(--cde-surface);
  color: var(--cde-text-2);
  font-family: var(--cde-mono);
  font-size: var(--cde-fs-xs);
}
.ep-status {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--cde-fs-xs);
  color: var(--cde-text-2);
}

/* ---------------- 卡片 ---------------- */
.ep-card {
  min-width: 0;
  padding: 8px;
  border-radius: var(--cde-radius-2);
  border: 1px solid var(--cde-border);
  background: var(--cde-surface);
}
.ep-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  font-size: var(--cde-fs-xs);
  font-weight: 600;
  color: var(--cde-text-2);
}
.ep-count {
  padding: 0 6px;
  border-radius: 8px;
  background: var(--cde-surface-2);
  color: var(--cde-text-2);
  font-size: var(--cde-fs-xs);
  font-weight: 400;
}
.ep-head-actions {
  margin-left: auto;
  display: inline-flex;
  gap: 6px;
}
.ep-mini-btn {
  padding: 2px 8px;
  border-radius: 4px;
  border: 1px solid var(--cde-border);
  background: var(--cde-surface-2);
  color: var(--cde-text-2);
  font-size: var(--cde-fs-xs);
  cursor: pointer;
  white-space: nowrap;
}
.ep-mini-btn:hover {
  color: var(--cde-accent-text);
  border-color: var(--cde-accent-border);
}

.ep-hint {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}
.ep-hint-t {
  font-size: var(--cde-fs-sm);
  font-weight: 600;
}
.ep-hint-s {
  font-size: var(--cde-fs-xs);
  color: var(--cde-text-2);
}

/* ---------------- 表格行 ---------------- */
.ep-table,
.ep-table .ep-row {
  min-width: 0;
}
.ep-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  min-width: 0;
  padding: 1px 0;
}
.ep-row + .ep-row {
  border-top: 1px solid var(--cde-border);
}
.ep-cell {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--cde-fs-xs);
}
.ep-attr-name {
  flex: 0 0 auto;
  max-width: 128px;
  color: var(--cde-text-2);
}
.ep-attr-value {
  flex: 1 1 0;
}
.ep-mono {
  font-family: var(--cde-mono);
}

/* ---------------- 面包屑 ---------------- */
.ep-crumb {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  min-width: 0;
  margin-bottom: 6px;
  font-family: var(--cde-mono);
  font-size: var(--cde-fs-xs);
}
.ep-crumb-sep {
  color: var(--cde-text-3);
}
.ep-crumb-item {
  padding: 1px 4px;
  border-radius: 4px;
  border: none;
  background: transparent;
  color: var(--cde-text-2);
  font-family: inherit;
  font-size: var(--cde-fs-xs);
  cursor: pointer;
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ep-crumb-item:hover {
  background: var(--cde-surface-2);
  color: var(--cde-accent-text);
}
.ep-crumb-item.is-target {
  color: var(--cde-accent-text);
  font-weight: 600;
}
.ep-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.ep-meta-tag {
  font-family: var(--cde-mono);
  font-size: var(--cde-fs-xs);
  color: var(--cde-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ep-meta-dim {
  flex: none;
  font-family: var(--cde-mono);
  font-size: var(--cde-fs-xs);
  color: var(--cde-text-3);
}

/* ---------------- 徽标与芯片 ---------------- */
.ep-badge {
  flex: none;
  min-width: 46px;
  text-align: center;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: var(--cde-fs-xs);
  font-weight: 600;
  letter-spacing: 0.4px;
  background: var(--cde-surface-2);
  color: var(--cde-text-3);
}
.ep-badge-id {
  background: var(--cde-accent-soft);
  color: var(--cde-accent-text);
}
.ep-badge-testid {
  background: rgba(var(--cde-ok-rgb) / 0.14);
  color: var(--cde-ok);
}
.ep-badge-data {
  background: rgba(var(--cde-info-rgb) / 0.14);
  color: var(--cde-info);
}
.ep-badge-aria {
  background: rgba(var(--cde-warn-rgb) / 0.14);
  color: var(--cde-warn);
}
.ep-badge-text {
  background: rgba(var(--cde-err-rgb) / 0.14);
  color: var(--cde-err);
}
.ep-chip {
  flex: none;
  padding: 1px 6px;
  border-radius: 8px;
  font-size: var(--cde-fs-xs);
  background: var(--cde-surface-2);
  color: var(--cde-text-2);
  white-space: nowrap;
}
.ep-chip-ok {
  background: rgba(var(--cde-ok-rgb) / 0.14);
  color: var(--cde-ok);
}
.ep-chip-warn {
  background: rgba(var(--cde-warn-rgb) / 0.14);
  color: var(--cde-warn);
}
.ep-chip-err {
  background: rgba(var(--cde-err-rgb) / 0.14);
  color: var(--cde-err);
}
.ep-chip-accent {
  background: var(--cde-accent-soft);
  color: var(--cde-accent-text);
}

/* ---------------- 选择器行 ---------------- */
.ep-sel-text {
  flex: 1 1 0;
  font-size: var(--cde-fs-xs);
}
.ep-sel-sub {
  display: block;
  color: var(--cde-text-3);
  font-size: var(--cde-fs-xs);
  overflow: hidden;
  text-overflow: ellipsis;
}
.ep-xpath {
  border-bottom: 1px solid var(--cde-border);
}

/* ---------------- 开关 ---------------- */
.ep-switch {
  flex: none;
  position: relative;
  width: 30px;
  height: 16px;
  border-radius: 8px;
  border: 1px solid var(--cde-border-2);
  background: var(--cde-surface-2);
  cursor: pointer;
  transition: background var(--cde-motion) var(--cde-ease), border-color var(--cde-motion) var(--cde-ease);
}
.ep-switch-sm {
  width: 24px;
  height: 13px;
  border-radius: 7px;
}
.ep-knob {
  position: absolute;
  top: 1px;
  left: 1px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--cde-text-3);
  transition: transform var(--cde-motion) var(--cde-ease), background var(--cde-motion) var(--cde-ease);
}
.ep-switch-sm .ep-knob {
  width: 9px;
  height: 9px;
}
.ep-switch.on {
  background: var(--cde-accent-soft);
  border-color: var(--cde-accent-border);
}
.ep-switch.on .ep-knob {
  transform: translateX(14px);
  background: var(--cde-accent-text);
}
.ep-switch-sm.on .ep-knob {
  transform: translateX(11px);
}

/* ---------------- 计算样式 ---------------- */
.ep-filter {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 6px 0;
}
.ep-input {
  flex: 1;
  min-width: 0;
  padding: 3px 8px;
  border-radius: var(--cde-radius-3);
  border: 1px solid var(--cde-border);
  background: var(--cde-surface-2);
  color: var(--cde-text);
  font-size: var(--cde-fs-xs);
  outline: none;
}
.ep-input:focus {
  border-color: var(--cde-accent-border);
}
.ep-group {
  min-height: 26px;
  display: flex;
  align-items: center;
  font-size: var(--cde-fs-xs);
  font-weight: 600;
  color: var(--cde-text-3);
  letter-spacing: 0.5px;
  border-bottom: 1px solid var(--cde-border);
}
.ep-style-row.is-edited .ep-attr-name {
  color: var(--cde-accent-text);
}
.ep-edit {
  flex: 1 1 0;
  padding: 2px 6px;
}

/* ---------------- 布局可视化 / 覆盖 ---------------- */
.ep-layout {
  border: 1px solid var(--cde-border);
}
.ep-replay {
  border-bottom: 1px solid var(--cde-border);
}
.ep-empty {
  padding: 6px 0;
  font-size: var(--cde-fs-xs);
  color: var(--cde-text-3);
  text-align: center;
}

/* ---------------- 图标按钮 ---------------- */
.ep-icon-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 4px;
  border: none;
  background: transparent;
  color: var(--cde-text-3);
  cursor: pointer;
}
.ep-icon-btn:hover {
  background: var(--cde-surface-2);
  color: var(--cde-accent-text);
}
</style>
