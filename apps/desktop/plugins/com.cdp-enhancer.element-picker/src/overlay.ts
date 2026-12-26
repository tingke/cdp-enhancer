/**
 * 拾取高亮层 —— 全部视觉样式走 api.css.inject 注入的 OVERLAY_CSS（挂宿主 document.head），
 * DOM 只有一个容器（api.dom.create 建）+ 容器内的图层节点；
 * 图层几何用 CSS 自定义属性（--l/--t/--w/--h）传入，不在 JS 里拼 inline 样式。
 *
 * 盒模型四色与 Chrome DevTools 同款：content 蓝 / padding 绿 / border 黄 / margin 橙。
 * 这里的颜色写在宿主页面（面板 Shadow DOM 之外，拿不到 --cde-* 令牌），
 * 深浅可读性用容器 data-ep-theme 切换两套底色（由 api.theme.resolved 驱动）。
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ChildItem {
  el: Element;
  label: string;
}

const ROOT_ID = 'cde-ep-overlay-root';

export const OVERLAY_CSS = `
#${ROOT_ID} {
  all: initial;
  position: fixed;
  inset: 0;
  z-index: 2147483644;
  pointer-events: none;
  font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', sans-serif;
}
body.cde-ep-picking,
body.cde-ep-picking * { cursor: crosshair !important; }

/* —— 盒模型四层（DevTools 同款配色）—— */
.cde-ep-layer {
  all: initial;
  position: absolute;
  pointer-events: none;
  box-sizing: border-box;
  display: block;
  left: var(--l);
  top: var(--t);
  width: var(--w);
  height: var(--h);
}
.cde-ep-margin  { background: rgba(246, 178, 107, 0.66); outline: 1px solid rgba(246, 178, 107, 0.95); }
.cde-ep-border  { background: rgba(255, 229, 153, 0.66); }
.cde-ep-padding { background: rgba(147, 196, 125, 0.55); }
.cde-ep-content { background: rgba(111, 168, 220, 0.66); }

/* —— 悬停 / 钉住描边 —— */
.cde-ep-hoverline {
  all: initial;
  position: absolute;
  pointer-events: none;
  box-sizing: border-box;
  display: block;
  left: var(--l);
  top: var(--t);
  width: var(--w);
  height: var(--h);
  outline: 1px solid rgba(111, 168, 220, 0.95);
}
.cde-ep-pinline {
  all: initial;
  position: absolute;
  pointer-events: none;
  box-sizing: border-box;
  display: block;
  left: var(--l);
  top: var(--t);
  width: var(--w);
  height: var(--h);
  outline: 2px solid rgba(139, 92, 246, 0.95);
  outline-offset: 1px;
}

/* —— 标签牌 —— */
.cde-ep-label {
  all: initial;
  position: absolute;
  pointer-events: none;
  display: block;
  box-sizing: border-box;
  max-width: 60vw;
  padding: 2px 7px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 1.5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  left: var(--l);
  top: var(--t);
  background: rgba(13, 16, 30, 0.92);
  color: #eef0f8;
  border: 1px solid rgba(139, 92, 246, 0.55);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
}
.cde-ep-label .cde-ep-dim {
  color: #a5adcf;
  margin-left: 8px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
}
.cde-ep-label.is-pin {
  border-color: rgba(139, 92, 246, 0.9);
}
[data-ep-theme='light'] .cde-ep-label {
  background: rgba(255, 255, 255, 0.95);
  color: #141828;
  border-color: rgba(124, 58, 237, 0.5);
  box-shadow: 0 2px 10px rgba(20, 24, 40, 0.18);
}
[data-ep-theme='light'] .cde-ep-label .cde-ep-dim { color: #5a6078; }

/* —— 布局可视化：子项轮廓 —— */
.cde-ep-child {
  all: initial;
  position: absolute;
  pointer-events: none;
  box-sizing: border-box;
  display: block;
  left: var(--l);
  top: var(--t);
  width: var(--w);
  height: var(--h);
  outline: 1px dashed rgba(139, 92, 246, 0.8);
  background: rgba(139, 92, 246, 0.07);
}
.cde-ep-child::after {
  content: attr(data-ep-label);
  position: absolute;
  left: 0;
  top: 0;
  transform: translateY(-100%);
  max-width: 240px;
  padding: 1px 5px;
  border-radius: 3px;
  font-size: 10px;
  line-height: 1.5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  background: rgba(13, 16, 30, 0.88);
  color: #c4b5fd;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
[data-ep-theme='light'] .cde-ep-child::after {
  background: rgba(255, 255, 255, 0.94);
  color: #6d28d9;
  box-shadow: 0 1px 6px rgba(20, 24, 40, 0.15);
}

.is-hidden { display: none !important; }
`;

interface Layer {
  el: HTMLDivElement;
  setBox(b: Box): void;
}

function makeLayer(cls: string): Layer {
  const el = document.createElement('div');
  el.className = cls;
  return {
    el,
    setBox(b: Box) {
      el.style.setProperty('--l', `${b.x}px`);
      el.style.setProperty('--t', `${b.y}px`);
      el.style.setProperty('--w', `${b.w}px`);
      el.style.setProperty('--h', `${b.h}px`);
    },
  };
}

export interface OverlayHandle {
  setTheme(theme: 'dark' | 'light'): void;
  /** 悬停态：盒模型四层 + 标签 */
  showHover(boxes: { margin: Box; border: Box; padding: Box; content: Box }, label: string): void;
  clearHover(): void;
  /** 钉住态：描边 + 标签（随滚动 / 编辑重画） */
  showPinned(box: Box, label: string): void;
  clearPinned(): void;
  /** 布局可视化：子项轮廓 */
  setChildren(items: ChildItem[]): void;
  clearChildren(): void;
  destroy(): void;
}

export function createOverlay(createRoot: (tag: string, parent?: HTMLElement) => HTMLElement): OverlayHandle {
  const root = createRoot('div', document.body);
  root.id = ROOT_ID;
  root.setAttribute('data-ep-theme', 'dark');

  const hoverLayers = [makeLayer('cde-ep-layer cde-ep-margin'), makeLayer('cde-ep-layer cde-ep-border'), makeLayer('cde-ep-layer cde-ep-padding'), makeLayer('cde-ep-layer cde-ep-content')];
  const hoverline = makeLayer('cde-ep-hoverline');
  const pinline = makeLayer('cde-ep-pinline');
  const hoverLabel = document.createElement('div');
  hoverLabel.className = 'cde-ep-label';
  const pinLabel = document.createElement('div');
  pinLabel.className = 'cde-ep-label is-pin';

  const childrenWrap = document.createElement('div');

  for (const l of hoverLayers) root.appendChild(l.el);
  root.appendChild(hoverline.el);
  root.appendChild(hoverLabel);
  root.appendChild(pinline.el);
  root.appendChild(pinLabel);
  root.appendChild(childrenWrap);

  function setLabelPosition(label: HTMLElement, box: Box) {
    const y = box.y > 26 ? box.y - 24 : box.y + box.h + 4;
    const x = Math.max(4, Math.min(box.x, window.innerWidth - 320));
    label.style.setProperty('--l', `${x}px`);
    label.style.setProperty('--t', `${y}px`);
  }

  return {
    setTheme(theme) {
      root.setAttribute('data-ep-theme', theme === 'light' ? 'light' : 'dark');
    },

    showHover(boxes, label) {
      hoverLayers[0].setBox(boxes.margin);
      hoverLayers[1].setBox(boxes.border);
      hoverLayers[2].setBox(boxes.padding);
      hoverLayers[3].setBox(boxes.content);
      hoverline.setBox(boxes.border);
      for (const l of hoverLayers) l.el.classList.remove('is-hidden');
      hoverline.el.classList.remove('is-hidden');
      hoverLabel.innerHTML = '';
      const name = document.createElement('span');
      name.textContent = label;
      const dim = document.createElement('span');
      dim.className = 'cde-ep-dim';
      dim.textContent = `${Math.round(boxes.border.w)}×${Math.round(boxes.border.h)}`;
      hoverLabel.append(name, dim);
      setLabelPosition(hoverLabel, boxes.border);
      hoverLabel.classList.remove('is-hidden');
    },

    clearHover() {
      for (const l of hoverLayers) l.el.classList.add('is-hidden');
      hoverline.el.classList.add('is-hidden');
      hoverLabel.classList.add('is-hidden');
    },

    showPinned(box, label) {
      pinline.setBox(box);
      pinline.el.classList.remove('is-hidden');
      pinLabel.innerHTML = '';
      const name = document.createElement('span');
      name.textContent = label;
      const dim = document.createElement('span');
      dim.className = 'cde-ep-dim';
      dim.textContent = `${Math.round(box.w)}×${Math.round(box.h)}`;
      pinLabel.append(name, dim);
      setLabelPosition(pinLabel, box);
      pinLabel.classList.remove('is-hidden');
    },

    clearPinned() {
      pinline.el.classList.add('is-hidden');
      pinLabel.classList.add('is-hidden');
    },

    setChildren(items) {
      childrenWrap.textContent = '';
      for (const item of items) {
        const rect = item.el.getBoundingClientRect();
        if (!rect.width && !rect.height) continue;
        const layer = makeLayer('cde-ep-child');
        layer.setBox({ x: rect.left, y: rect.top, w: rect.width, h: rect.height });
        layer.el.setAttribute('data-ep-label', item.label);
        childrenWrap.appendChild(layer.el);
      }
    },

    clearChildren() {
      childrenWrap.textContent = '';
    },

    destroy() {
      root.remove();
    },
  };
}

/* ---------------- 度量：盒模型四层坐标（DevTools 同款求法） ---------------- */

function px(v: string | null | undefined): number {
  const n = parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
}

export function rectBox(el: Element): Box {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/** 由 border 盒 + 计算样式推出 margin / border / padding / content 四层 */
export function boxModelBoxes(el: Element): { margin: Box; border: Box; padding: Box; content: Box } {
  const cs = getComputedStyle(el);
  const b = rectBox(el);
  const bt = px(cs.borderTopWidth);
  const br = px(cs.borderRightWidth);
  const bb = px(cs.borderBottomWidth);
  const bl = px(cs.borderLeftWidth);
  const pt = px(cs.paddingTop);
  const pr = px(cs.paddingRight);
  const pb = px(cs.paddingBottom);
  const pl = px(cs.paddingLeft);
  const mt = px(cs.marginTop);
  const mr = px(cs.marginRight);
  const mb = px(cs.marginBottom);
  const ml = px(cs.marginLeft);
  const padding: Box = { x: b.x + bl, y: b.y + bt, w: Math.max(0, b.w - bl - br), h: Math.max(0, b.h - bt - bb) };
  const content: Box = { x: padding.x + pl, y: padding.y + pt, w: Math.max(0, padding.w - pl - pr), h: Math.max(0, padding.h - pt - pb) };
  const margin: Box = { x: b.x - ml, y: b.y - mt, w: b.w + ml + mr, h: b.h + mt + mb };
  return { margin, border: b, padding, content };
}
