/**
 * 元素检查服务 —— 模块级单例（功能页组件之外存活）。
 *
 * 为什么不用 useStorage / useInterval：覆盖重放的生命周期必须长于功能页 ——
 * 用户可以只用快捷键 / 快捷操作拾取而从不打开面板页；重放轮询在 setup（注入时）启动，
 * 面板页开关不影响它。持久化走原始 api.storage（键与形状与 useStorage 用法一致：
 * 'overrides' → { [appId]: Entry[] }，'replay' → { [appId]: boolean }），写入 250ms 防抖。
 *
 * 状态引用直接导出，App.vue 引入即获得响应式视图。
 */
import { ref, type Ref } from 'vue';
import type { PageApi } from '@cdp-enhancer/plugin-sdk';
import {
  bestCandidate,
  buildSelectors,
  elementLabel,
  idOf,
  jsSnippetFor,
  stableClasses,
  tagOf,
  type Candidate,
} from './selector';
import { OVERLAY_CSS, boxModelBoxes, createOverlay, rectBox, type OverlayHandle } from './overlay';

export interface OverrideEntry {
  selector: string;
  prop: string;
  value: string;
  disabled: boolean;
}

export interface ChainNode {
  el: Element;
  label: string;
}

export interface AttrRow {
  name: string;
  value: string;
}

export interface StyleRow {
  prop: string;
  value: string;
  group: string;
  /** 该属性在当前元素上已有覆盖编辑 */
  edited: boolean;
}

export interface PinnedState {
  el: Element;
  label: string;
  size: string;
  chain: ChainNode[];
  attrs: AttrRow[];
  candidates: Candidate[];
  xpath: string;
  testid: string | null;
  /** 覆盖持久化用的最短唯一候选（可执行 CSS） */
  selector: string;
  display: string;
  isFlexGrid: boolean;
}

export interface HoverState {
  label: string;
  size: string;
}

/* --------------------------- 计算样式分组（PLAN §6.1） --------------------------- */

export const STYLE_GROUPS: Array<{ title: string; props: string[] }> = [
  {
    title: '布局与盒',
    props: [
      'display', 'position', 'top', 'right', 'bottom', 'left', 'width', 'height',
      'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
      'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
      'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
      'gap', 'row-gap', 'column-gap',
      'grid-template-columns', 'grid-template-rows',
    ],
  },
  {
    title: '字体',
    props: ['font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'color'],
  },
  {
    title: '颜色与背景',
    props: ['background-color', 'background-image', 'opacity', 'box-shadow'],
  },
  {
    title: 'Flex · Grid',
    props: [
      'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis',
      'align-items', 'align-content', 'align-self', 'justify-content', 'justify-items',
      'grid-auto-flow', 'grid-auto-rows', 'grid-auto-columns', 'grid-column', 'grid-row', 'place-items',
    ],
  },
];

const PICK_COMBO = 'Mod+Shift+I';

/* --------------------------- 响应式状态（App.vue 直接引入） --------------------------- */

export const picking = ref(false);
export const hover = ref<HoverState | null>(null);
export const pinned = ref<PinnedState | null>(null);
export const styleRows = ref<StyleRow[]>([]);
export const overrides = ref<Record<string, OverrideEntry[]>>({});
export const replayOn = ref(false);
export const childOutline = ref(false);
export const appId = ref('unknown');

/** 各应用的「重放覆盖」总开关（'replay' 存储键的内存视图） */
const replayMap: Record<string, boolean> = {};

/* --------------------------- 单例 --------------------------- */

let svc: ElementService | null = null;

export function getService(api: PageApi): ElementService {
  if (!svc) svc = new ElementService();
  svc.rebind(api);
  return svc;
}

export class ElementService {
  private api: PageApi | null = null;
  private overlay: OverlayHandle | null = null;
  private cssHandle: { update(css: string): void; remove(): void } | null = null;
  private hoverEl: Element | null = null;
  private rafId = 0;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private replayTimer: ReturnType<typeof setInterval> | null = null;
  private replayDebounce: ReturnType<typeof setTimeout> | null = null;
  private observer: MutationObserver | null = null;
  private themeUnsub: (() => void) | null = null;
  private qaOff: (() => void) | null = null;
  private disposed = false;
  private listeners: Array<[EventTarget, string, EventListener]> = [];

  rebind(api: PageApi) {
    const first = !this.api;
    this.api = api;
    appId.value = String((window as any).__CDE_CONFIG__?.appId || 'unknown');
    if (first) {
      this.disposed = false;
      replayOn.value = replayMap[appId.value] === true;
      void this.loadStorage();
      this.startReplayLoop();
      this.themeUnsub = api.theme.onChange((t) => {
        this.overlay?.setTheme(t.resolved);
      });
      api.onUnload(() => this.dispose());
    }
    this.refreshQuickAction();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPicking();
    this.overlay?.destroy();
    this.overlay = null;
    this.cssHandle = null;
    if (this.replayTimer) clearInterval(this.replayTimer);
    if (this.replayDebounce) clearTimeout(this.replayDebounce);
    this.observer?.disconnect();
    this.observer = null;
    this.themeUnsub?.();
    try {
      this.qaOff?.();
    } catch {
      /* 忽略 */
    }
    this.qaOff = null;
    svc = null;
  }

  private toast(msg: string, ms?: number) {
    try {
      this.api?.ui?.toast?.(msg, ms);
    } catch {
      /* ui.toast 需要 ui.panel capability，未声明时静默 */
    }
  }

  /* ------------------------------ 持久化 ------------------------------ */

  private async loadStorage() {
    const storage = this.api?.storage;
    if (!storage) return;
    try {
      const ov = (await storage.get('overrides')) as Record<string, OverrideEntry[]> | null;
      if (ov && typeof ov === 'object' && !Array.isArray(ov)) {
        overrides.value = ov;
      }
      const rp = (await storage.get('replay')) as Record<string, boolean> | null;
      if (rp && typeof rp === 'object' && !Array.isArray(rp)) {
        for (const [k, v] of Object.entries(rp)) replayMap[k] = v === true;
        replayOn.value = replayMap[appId.value] === true;
      }
    } catch {
      /* 存储不可用时全部用默认值 */
    }
    if (replayOn.value) this.applyReplay();
  }

  private persist() {
    const storage = this.api?.storage;
    if (!storage) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void storage.set('overrides', JSON.parse(JSON.stringify(overrides.value))).catch(() => {});
    }, 250);
  }

  private persistReplay() {
    const storage = this.api?.storage;
    if (!storage) return;
    replayMap[appId.value] = replayOn.value;
    void storage.set('replay', JSON.parse(JSON.stringify(replayMap))).catch(() => {});
  }

  private list(): OverrideEntry[] {
    if (!Array.isArray(overrides.value[appId.value])) overrides.value[appId.value] = [];
    return overrides.value[appId.value];
  }

  /* ------------------------------ 覆盖编辑 ------------------------------ */

  entriesFor(selector: string): OverrideEntry[] {
    return this.list().filter((e) => e.selector === selector);
  }

  private upsertEntry(selector: string, prop: string, value: string) {
    if (!selector) return;
    const list = this.list();
    const found = list.find((e) => e.selector === selector && e.prop === prop);
    if (found) found.value = value;
    else list.push({ selector, prop, value, disabled: false });
  }

  private removeEntry(selector: string, prop: string) {
    const list = this.list();
    const i = list.findIndex((e) => e.selector === selector && e.prop === prop);
    if (i >= 0) list.splice(i, 1);
  }

  deleteEntryAt(index: number) {
    const list = this.list();
    const entry = list[index];
    if (!entry) return;
    // 该覆盖若正作用在钉住元素上，同步撤销内联样式
    const p = pinned.value;
    if (p && p.selector === entry.selector) {
      try {
        (p.el as HTMLElement).style.removeProperty(entry.prop);
      } catch {
        /* 忽略 */
      }
    }
    list.splice(index, 1);
    this.persist();
    this.refreshStyleRows();
    this.redrawPinned();
  }

  setEntryDisabledAt(index: number, disabled: boolean) {
    const entry = this.list()[index];
    if (!entry) return;
    entry.disabled = disabled;
    this.persist();
  }

  clearEntries() {
    const p = pinned.value;
    if (p) this.revertInline(p);
    this.list().splice(0);
    this.persist();
    this.refreshStyleRows();
    this.redrawPinned();
  }

  setReplay(on: boolean) {
    replayOn.value = on;
    this.persistReplay();
    if (on) this.applyReplay();
  }

  /** 对 document 重放当前应用的全部启用覆盖 */
  applyReplay() {
    if (!replayOn.value || typeof document === 'undefined') return;
    for (const entry of this.list()) {
      if (entry.disabled || !entry.selector || !entry.prop) continue;
      let els: Element[];
      try {
        els = Array.from(document.querySelectorAll(entry.selector));
      } catch {
        continue; // 选择器在当前文档失效（DOM 变化），跳过不致命
      }
      for (const el of els) {
        try {
          (el as HTMLElement).style.setProperty(entry.prop, entry.value, 'important');
        } catch {
          /* 忽略 */
        }
      }
    }
  }

  private startReplayLoop() {
    if (typeof document === 'undefined') return;
    // 5s 轮询：覆盖「导航 / 刷新后重挂」的场景
    this.replayTimer = setInterval(() => this.applyReplay(), 5000);
    // SPA 导航的节点增删 → 800ms 节流重放；只监 childList，
    // 自己 setProperty 写的是 attribute，不会自触发造成死循环
    try {
      this.observer = new MutationObserver(() => {
        if (this.replayDebounce) return;
        this.replayDebounce = setTimeout(() => {
          this.replayDebounce = null;
          this.applyReplay();
        }, 800);
      });
      this.observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch {
      /* 观察器不可用时有轮询兜底 */
    }
  }

  /* ------------------------------ 拾取模式 ------------------------------ */

  togglePicking() {
    if (picking.value) this.stopPicking();
    else this.startPicking();
  }

  startPicking() {
    if (picking.value || this.disposed || typeof document === 'undefined') return;
    this.ensureOverlay();
    picking.value = true;
    try {
      document.body?.classList.add('cde-ep-picking');
    } catch {
      /* 忽略 */
    }
    const on = (target: EventTarget, type: string, fn: EventListener) => {
      target.addEventListener(type, fn, true);
      this.listeners.push([target, type, fn]);
    };
    on(window, 'mousemove', this.onMouseMove);
    on(window, 'click', this.onClick);
    on(window, 'keydown', this.onKeyDown);
    on(window, 'scroll', this.onScrollResize);
    on(window, 'resize', this.onScrollResize);
    this.toast('开始拾取：点击选中元素，Esc / 快捷键退出', 2200);
    this.refreshQuickAction();
  }

  stopPicking() {
    if (!picking.value) return;
    picking.value = false;
    for (const [t, type, fn] of this.listeners) {
      try {
        t.removeEventListener(type, fn, true);
      } catch {
        /* 忽略 */
      }
    }
    this.listeners = [];
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.hoverEl = null;
    hover.value = null;
    try {
      document.body?.classList.remove('cde-ep-picking');
    } catch {
      /* 忽略 */
    }
    // 验收④：退出拾取且没有钉住元素时，高亮层与注入样式整层摘除，宿主 <head> 无残留；
    // 有钉住元素时保留（钉住查看 / 改值后高亮同步需要它），最终随 onUnload / 重注入清理
    if (!pinned.value) {
      this.overlay?.destroy();
      this.overlay = null;
      try {
        this.cssHandle?.remove();
      } catch {
        /* 忽略 */
      }
      this.cssHandle = null;
    } else {
      this.overlay?.clearHover();
    }
    this.refreshQuickAction();
  }

  private ensureOverlay() {
    const api = this.api;
    if (!api || this.overlay) return;
    this.cssHandle = api.css ? api.css.inject(OVERLAY_CSS, { id: 'overlay' }) : null;
    const createRoot = (tag: string, parent?: HTMLElement) =>
      api.dom ? api.dom.create(tag, '', parent) : document.createElement(tag);
    this.overlay = createOverlay(createRoot);
    this.overlay.setTheme(api.theme.resolved);
  }

  /** 事件来自浮层面板（封闭 Shadow DOM）时不拾取 */
  private fromOverlay(e: Event): boolean {
    const path = typeof (e as any).composedPath === 'function' ? (e as any).composedPath() : [];
    return path.some((n: any) => n instanceof Element && (n as Element).classList?.contains('cde-root'));
  }

  private onMouseMove = (e: Event) => {
    const me = e as MouseEvent;
    if (this.fromOverlay(e)) return;
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      if (!picking.value || !this.overlay) return;
      const el = me.target as Element | null;
      if (!el || el.nodeType !== 1) return;
      this.hoverEl = el;
      const boxes = boxModelBoxes(el);
      this.overlay.showHover(boxes, elementLabel(el));
      hover.value = {
        label: elementLabel(el),
        size: `${Math.round(boxes.border.w)}×${Math.round(boxes.border.h)}`,
      };
    });
  };

  private onClick = (e: Event) => {
    if (this.fromOverlay(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.target as Element | null;
    this.stopPicking();
    if (el && el.nodeType === 1) {
      this.pinElement(el);
      this.toast('已钉住：' + elementLabel(el).slice(0, 48), 1800);
    }
  };

  private onKeyDown = (e: Event) => {
    if ((e as KeyboardEvent).key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.stopPicking();
    }
  };

  private onScrollResize = () => {
    if (!this.overlay) return;
    // 视口坐标失效，重画钉住层与悬停层
    if (picking.value && this.hoverEl && this.hoverEl.isConnected) {
      const boxes = boxModelBoxes(this.hoverEl);
      this.overlay.showHover(boxes, elementLabel(this.hoverEl));
    } else {
      this.overlay.clearHover();
    }
    this.redrawPinned();
    if (childOutline.value) this.drawChildOutlines();
  };

  /* ------------------------------ 钉住 / 面包屑 ------------------------------ */

  pinElement(el: Element) {
    if (!el || el.nodeType !== 1 || this.disposed) return;
    this.ensureOverlay();
    const res = buildSelectors(el, document);
    const best = bestCandidate(res.css);
    const cs = getComputedStyle(el);
    const chain: ChainNode[] = [];
    let node: Element | null = el;
    let guard = 0;
    while (node && guard < 32) {
      guard += 1;
      chain.unshift({ el: node, label: chainLabel(node) });
      if (tagOf(node) === 'html') break;
      node = node.parentElement;
    }
    pinned.value = {
      el,
      label: elementLabel(el),
      size: '',
      chain,
      attrs: attrsOf(el),
      candidates: res.css,
      xpath: res.xpath,
      testid: res.testid,
      selector: best?.selector ?? '',
      display: cs.display,
      isFlexGrid: /flex|grid/.test(cs.display),
    };
    this.refreshStyleRows();
    this.redrawPinned();
    if (childOutline.value) this.drawChildOutlines();
  }

  /** 面包屑点击：选中该祖先并重算 */
  selectElement(el: Element) {
    this.stopPicking();
    this.pinElement(el);
  }

  private redrawPinned() {
    const p = pinned.value;
    if (!p || !this.overlay) return;
    if (!p.el.isConnected) {
      pinned.value = null;
      this.overlay.clearPinned();
      this.overlay.clearChildren();
      return;
    }
    const box = rectBox(p.el);
    p.size = `${Math.round(box.w)}×${Math.round(box.h)}`;
    this.overlay.showPinned(box, p.label);
  }

  /* ------------------------------ 属性 / 计算样式 ------------------------------ */

  refreshStyleRows() {
    const p = pinned.value;
    if (!p || !p.el.isConnected) {
      styleRows.value = [];
      return;
    }
    let cs: CSSStyleDeclaration;
    try {
      cs = getComputedStyle(p.el);
    } catch {
      styleRows.value = [];
      return;
    }
    const editedProps = new Set(this.entriesFor(p.selector).map((e) => e.prop));
    const rows: StyleRow[] = [];
    for (const group of STYLE_GROUPS) {
      for (const prop of group.props) {
        let value = '';
        try {
          value = cs.getPropertyValue(prop).trim();
        } catch {
          value = '';
        }
        rows.push({ prop, value, group: group.title, edited: editedProps.has(prop) });
      }
    }
    styleRows.value = rows;
  }

  /** 改值：写入 element.style（important）+ 记覆盖 + 重画 */
  applyStyle(prop: string, value: string) {
    const p = pinned.value;
    if (!p || !prop) return;
    try {
      (p.el as HTMLElement).style.setProperty(prop, value, 'important');
    } catch {
      return;
    }
    this.upsertEntry(p.selector, prop, value);
    this.persist();
    this.refreshStyleRows();
    this.redrawPinned();
    if (childOutline.value) this.drawChildOutlines();
  }

  /** 撤销单条：removeProperty + 删覆盖 */
  resetStyle(prop: string) {
    const p = pinned.value;
    if (!p) return;
    try {
      (p.el as HTMLElement).style.removeProperty(prop);
    } catch {
      /* 忽略 */
    }
    this.removeEntry(p.selector, prop);
    this.persist();
    this.refreshStyleRows();
    this.redrawPinned();
  }

  /** 行开关：勾掉 = 设为 initial（记录覆盖），勾回 = 撤销 */
  toggleInitial(prop: string, off: boolean) {
    if (off) this.applyStyle(prop, 'initial');
    else this.resetStyle(prop);
  }

  private revertInline(p: PinnedState) {
    for (const e of this.entriesFor(p.selector)) {
      try {
        (p.el as HTMLElement).style.removeProperty(e.prop);
      } catch {
        /* 忽略 */
      }
    }
  }

  /** 撤销当前元素全部编辑 */
  revertAll() {
    const p = pinned.value;
    if (!p) return;
    this.revertInline(p);
    const list = this.list();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].selector === p.selector) list.splice(i, 1);
    }
    this.persist();
    this.refreshStyleRows();
    this.redrawPinned();
  }

  copyAsCss(): string {
    const p = pinned.value;
    if (!p) return '';
    const entries = this.entriesFor(p.selector);
    if (!entries.length) return '';
    const lines = entries.map((e) => `  ${e.prop}: ${e.value} !important;`);
    return `${p.selector} {\n${lines.join('\n')}\n}`;
  }

  jsSnippet(c: Candidate): string {
    return jsSnippetFor(c);
  }

  /* ------------------------------ 布局可视化 ------------------------------ */

  toggleChildOutline(on: boolean) {
    childOutline.value = on;
    if (on) this.drawChildOutlines();
    else this.overlay?.clearChildren();
  }

  childInfo(): string {
    const p = pinned.value;
    if (!p) return '';
    try {
      const cs = getComputedStyle(p.el);
      return /grid/.test(cs.display)
        ? `grid · 列: ${cs.gridTemplateColumns}`
        : `flex · gap: ${cs.gap || '0'}`;
    } catch {
      return '';
    }
  }

  private drawChildOutlines() {
    const p = pinned.value;
    if (!p || !this.overlay) return;
    const items = Array.from(p.el.children).map((c, i) => ({
      el: c,
      label: `${i + 1}. ${elementLabel(c)}`,
    }));
    this.overlay.setChildren(items);
  }

  /* ------------------------------ 快捷键 / 快捷操作 ------------------------------ */

  /** 冲突时 console.warn + toast，不影响其他功能（v4 F1 语义） */
  registerShortcut() {
    const sc = this.api?.shortcut;
    if (!sc) return;
    try {
      sc.unregister(PICK_COMBO); // HMR 重挂时同组合键幂等重注册
    } catch {
      /* 忽略 */
    }
    try {
      sc.register(PICK_COMBO, () => this.togglePicking());
    } catch (err) {
      console.warn(`[cde:${this.api?.id}] 快捷键 ${PICK_COMBO} 注册失败:`, err);
      this.toast(`快捷键 ${PICK_COMBO} 已被占用，仍可用面板按钮拾取`);
    }
  }

  private refreshQuickAction() {
    const ui = this.api?.ui;
    if (!ui?.quickAction) return;
    try {
      this.qaOff?.();
    } catch {
      /* 忽略 */
    }
    try {
      this.qaOff = ui.quickAction({
        id: 'toggle',
        title: '拾取元素',
        icon: 'mouse-pointer',
        run: () => this.togglePicking(),
        badge: picking.value ? 'ON' : undefined,
        order: 10,
      });
    } catch (err) {
      console.warn(`[cde:${this.api?.id}] 注册快捷操作失败:`, err);
    }
  }
}

/* ------------------------------ 小工具 ------------------------------ */

function chainLabel(el: Element): string {
  const parts = [tagOf(el)];
  const id = idOf(el);
  if (id) parts.push('#' + id);
  else {
    const cls = stableClasses(el);
    if (cls.length) parts.push('.' + cls[0]);
  }
  return parts.join('');
}

function attrsOf(el: Element): AttrRow[] {
  const out: AttrRow[] = [];
  try {
    for (const attr of Array.from(el.attributes)) out.push({ name: attr.name, value: attr.value });
  } catch {
    /* 忽略 */
  }
  return out;
}
