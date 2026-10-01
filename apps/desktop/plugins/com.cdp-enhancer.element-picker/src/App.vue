<script setup lang="ts">
import { onUnmounted, ref } from 'vue';
import { useApi } from '@cdp-enhancer/plugin-sdk';

const api = useApi().api;

const active = ref(false);
const picked = ref('');
const pickedDesc = ref('');

/* ---------- 页面侧高亮（page.dom 的活儿，作用在被增强页面本体） ---------- */
const HL_ATTR = 'data-cde-picker-highlight';
let highlight: HTMLElement | null = null;
let label: HTMLElement | null = null;
let handlers: Array<[EventTarget, string, EventListenerOrEventListenerObject, boolean]> | null = null;

function selectorOf(el: Element): string {
  if (!el || el.nodeType !== 1) return '';
  if ((el as HTMLElement).id && /^[A-Za-z][\w-]*$/.test((el as HTMLElement).id)) return `#${(el as HTMLElement).id}`;
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node.nodeType === 1 && node !== document.documentElement) {
    let part = node.tagName.toLowerCase();
    const cls = (node.getAttribute('class') || '')
      .trim()
      .split(/\s+/)
      .filter((c) => c && !c.startsWith('cde-'))
      .slice(0, 2);
    if (cls.length) part += `.${cls.join('.')}`;
    const parent = node.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
    }
    parts.unshift(part);
    node = node.parentElement;
  }
  return parts.join(' > ');
}

function describe(el: Element): string {
  const rect = el.getBoundingClientRect();
  return `${el.tagName.toLowerCase()} · ${Math.round(rect.width)}×${Math.round(rect.height)}`;
}

function paint(el: Element) {
  const rect = el.getBoundingClientRect();
  if (!highlight) {
    highlight = document.createElement('div');
    highlight.setAttribute(HL_ATTR, '1');
    highlight.style.cssText =
      'position:fixed;z-index:2147483644;pointer-events:none;border:1px solid #c084fc;' +
      'background:rgba(192,132,252,.14);border-radius:2px;';
    label = document.createElement('div');
    label.setAttribute(HL_ATTR, '1');
    label.style.cssText =
      'position:fixed;z-index:2147483644;pointer-events:none;background:rgba(124,58,237,.95);' +
      'color:#fff;border-radius:4px;padding:1px 6px;font:10px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;' +
      'white-space:nowrap;';
    document.body.append(highlight, label);
  }
  highlight.style.left = `${rect.left}px`;
  highlight.style.top = `${rect.top}px`;
  highlight.style.width = `${rect.width}px`;
  highlight.style.height = `${rect.height}px`;
  label!.textContent = describe(el);
  label!.style.left = `${Math.max(0, rect.left)}px`;
  label!.style.top = `${Math.max(2, rect.top - 18)}px`;
}

function clearHighlight() {
  highlight?.remove();
  label?.remove();
  highlight = null;
  label = null;
}

/** 事件来自浮层自身 shadow DOM 时要放过，否则点功能面板也会被当成拾取 */
function fromOverlay(e: Event): boolean {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
  return path.some((n) => n instanceof Element && (n as Element).classList?.contains('cde-root'));
}

function onMove(e: MouseEvent) {
  if (fromOverlay(e)) return;
  const el = e.target as Element | null;
  if (el && el.nodeType === 1) paint(el);
}

function onClick(e: MouseEvent) {
  if (fromOverlay(e)) return;
  e.preventDefault(); // 拾取期间页面自己的点击必须被吞掉
  e.stopPropagation();
  const el = e.target as Element;
  picked.value = selectorOf(el);
  pickedDesc.value = describe(el);
  stop();
  if (picked.value) api.ui.toast?.('已拾取: ' + picked.value.slice(0, 48), 2400);
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') stop();
}

function onScroll() {
  clearHighlight();
}

function start() {
  if (active.value) return;
  active.value = true;
  handlers = [
    [window, 'mousemove', onMove as EventListener, true],
    [window, 'click', onClick as EventListener, true],
    [window, 'scroll', onScroll as EventListener, true],
    [document, 'keydown', onKey as EventListener, true],
  ];
  for (const [t, type, fn, cap] of handlers!) t.addEventListener(type, fn, cap);
  api.ui.toast?.('开始拾取元素（Esc 取消）', 1600);
}

function stop() {
  if (!active.value) return;
  active.value = false;
  for (const [t, type, fn, cap] of handlers ?? []) t.removeEventListener(type, fn, cap);
  handlers = null;
  clearHighlight();
}

async function copy() {
  if (!picked.value) return;
  try {
    await navigator.clipboard?.writeText(picked.value);
    api.ui.toast?.('已复制: ' + picked.value.slice(0, 48), 2000);
  } catch {
    api.ui.toast?.('复制失败，请手动选中', 2000);
  }
}

api.onUnload(stop);
onUnmounted(stop);
</script>

<template>
  <div class="pk-root">
    <div class="pk-hint">点「开始拾取」，再把鼠标移到页面上点选元素（Esc 取消）。</div>
    <button type="button" class="pk-btn" :class="{ 'is-on': active }" @click="active ? stop() : start()">
      {{ active ? '停止拾取' : '开始拾取' }}
    </button>
    <div v-if="picked" class="pk-result">
      <div class="pk-tag">{{ pickedDesc }}</div>
      <div class="pk-sel">{{ picked }}</div>
    </div>
    <button v-if="picked" type="button" class="pk-copy" @click="copy">复制选择器</button>
  </div>
</template>

<style scoped>
.pk-root {
  font-size: 12px;
}
.pk-hint {
  font-size: 11px;
  color: #94a3b8;
  margin-bottom: 8px;
}
.pk-btn {
  display: block;
  width: 100%;
  padding: 6px 8px;
  border-radius: 7px;
  cursor: pointer;
  font-size: 11px;
  font-weight: 600;
  border: none;
  color: #fff;
  background: linear-gradient(135deg, #c084fc, #7c3aed);
}
.pk-btn.is-on {
  background: rgba(239, 68, 68, 0.85);
}
.pk-result {
  margin-top: 8px;
  padding: 8px;
  border-radius: 7px;
  background: rgba(124, 58, 237, 0.1);
  border: 1px solid rgba(124, 58, 237, 0.25);
}
.pk-tag {
  font-size: 10px;
  color: #94a3b8;
  margin-bottom: 4px;
}
.pk-sel {
  font: 10px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #e9d5ff;
  word-break: break-all;
}
.pk-copy {
  display: block;
  margin-top: 8px;
  width: 100%;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 11px;
  background: rgba(124, 58, 237, 0.18);
  color: #d8c8ff;
  border: 1px solid rgba(124, 58, 237, 0.4);
}
</style>
