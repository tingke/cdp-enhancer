/**
 * 选择器引擎 —— 纯函数、无浏览器全局依赖（doc 可注入，Node 下可直接单测）。
 *
 * 设计要点（docs/archive/PLAN-v4.md §6.1）：
 *  - 策略优先级：#id → data-testid / data-test / data-id → 其他稳定 data-*
 *    → [aria-label] / [name] / [placeholder] → 文本（仅 a/button）→ 结构路径
 *  - 生成类名（css-1abc2d / sc-… / Mui… / Styled… / _3xk2l…）与纯状态类一律剔除
 *  - 唯一性由注入 doc 的 querySelectorAll 桩判定（matches === 1 即 unique）
 *  - 结构路径优先锚定在带稳定属性的祖先（#id / data-testid / 稳定 data-*），否则走到 html/body
 *  - XPath 四种形态：//tag[@id='x'] / //tag[@data-testid='x'] / //tag[normalize-space()='…'] / 逐级 /html/body/tag[n]
 *
 * 语法约束：本文件会被 Node 24 `--experimental-strip-types` 直接执行（见 test/selector.test.mjs），
 * 因此只使用可擦除语法（interface / type / 泛型），不用 enum / namespace / 参数属性。
 */

export type Strategy = 'id' | 'testid' | 'data' | 'aria' | 'text' | 'path';

export interface Candidate {
  selector: string;
  /** matches === 1（由注入 doc 判定） */
  unique: boolean;
  score: number;
  strategy: Strategy;
  /** 桩返回的匹配数；doc 缺失或选择器无法求值时为 -1 */
  matches: number;
}

export interface SelectorResult {
  css: Candidate[];
  xpath: string;
  /** data-testid / data-test / data-id 的值（有则给） */
  testid: string | null;
}

/** 最小元素形状：真实 Element 与测试假元素（{ tagName, id, className, attributes, parentNode, textContent }）都满足 */
export interface SelElement {
  tagName: any;
  id?: any;
  className?: any;
  attributes?: any;
  parentNode?: any;
  parentElement?: any;
  children?: any;
  textContent?: string;
  nodeType?: number;
  getAttribute?: (name: string) => string | null;
}

/** 可注入的文档形状：真实 document 或测试桩 */
export interface DocLike {
  querySelectorAll?: (sel: string) => any;
}

/* ------------------------------- 类名过滤 ------------------------------- */

/** 框架生成类名前缀（css|sc|jsx|emotion|chakra|Mui|_\w|Styled） */
const GENERATED_PREFIX = /^(css|sc|jsx|emotion|chakra|Mui|_\w|Styled)/;
/** 纯状态类：不反映结构，跟随交互变化 */
const STATE_CLASS = /^(active|selected|hover|focus|open|closed|disabled)$/;
/** 合法 CSS 标识符（能直接进 .class 选择器） */
const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** 合法 CSS id（能直接进 #id 选择器） */
const VALID_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** 5 位以上「字母数字混合」后缀（如 css-1abc2d 的 1abc2d）视为生成类名 */
export function isGeneratedClass(cls: string): boolean {
  if (!cls) return true;
  if (GENERATED_PREFIX.test(cls)) return true;
  const m = cls.match(/([A-Za-z0-9]{5,})$/);
  const tail = m ? m[1] : '';
  return tail.length >= 5 && /[A-Za-z]/.test(tail) && /[0-9]/.test(tail);
}

export function isStateClass(cls: string): boolean {
  return STATE_CLASS.test(cls);
}

/** 稳定且能安全写进选择器的类名 */
export function isStableClass(cls: string): boolean {
  return !!cls && SAFE_IDENT.test(cls) && !isGeneratedClass(cls) && !isStateClass(cls);
}

/* ------------------------------ 元素读取 ------------------------------ */

function attrOf(el: SelElement, name: string): string | null {
  if (el && typeof el.getAttribute === 'function') {
    const v = el.getAttribute(name);
    return v == null ? null : String(v);
  }
  const attrs = el?.attributes;
  if (!attrs || typeof attrs !== 'object') return null;
  const v = (attrs as any)[name];
  if (v == null) return null;
  if (typeof v === 'object') return v.value == null ? null : String(v.value);
  return String(v);
}

export function idOf(el: SelElement): string | null {
  const v = attrOf(el, 'id');
  if (v) return v;
  if (el && typeof el.id === 'string' && el.id) return el.id;
  return null;
}

function classesOf(el: SelElement): string[] {
  let raw: unknown = null;
  if (el && typeof el.getAttribute === 'function') raw = el.getAttribute('class');
  if (typeof raw !== 'string') raw = el?.className;
  if (raw && typeof raw === 'object' && typeof (raw as any).baseVal === 'string') raw = (raw as any).baseVal;
  if (typeof raw !== 'string') return [];
  return raw.trim().split(/\s+/).filter(Boolean);
}

/** 供选择器使用的稳定类名（过滤生成类 / 状态类 / 非法标识符，最多 3 个） */
export function stableClasses(el: SelElement): string[] {
  return classesOf(el)
    .filter(isStableClass)
    .slice(0, 3);
}

/** 供展示用的类名（不过滤合法性，最多 3 个） */
export function displayClasses(el: SelElement): string[] {
  return classesOf(el).slice(0, 3);
}

export function tagOf(el: SelElement): string {
  return String(el?.tagName ?? '*').toLowerCase();
}

export function textNorm(el: SelElement): string {
  return String(el?.textContent ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function elementLabel(el: SelElement): string {
  const parts = [tagOf(el)];
  const id = idOf(el);
  if (id) parts.push('#' + id);
  for (const c of displayClasses(el)) parts.push('.' + c);
  return parts.join('');
}

/* ------------------------------ 转义工具 ------------------------------ */

function escAttr(v: string): string {
  return v.replace(/[\\"]/g, '\\$&');
}

/** XPath 1.0 字符串字面量：无单引号用 '…'，无双引号用 "…"，都有则 concat */
function xpathLiteral(s: string): string {
  if (!s.includes("'")) return `'${s}'`;
  if (!s.includes('"')) return `"${s}"`;
  const joined = s.split("'").join(`', "'", '`);
  return `concat('${joined}')`;
}

/* ------------------------------ 结构遍历 ------------------------------ */

function parentOf(el: SelElement): SelElement | null {
  const p = (el.parentElement ?? el.parentNode) as SelElement | null;
  return p && typeof p.tagName === 'string' ? p : null;
}

function elementChildren(parent: SelElement | null): SelElement[] | null {
  const kids = parent?.children;
  if (!kids) return null;
  try {
    return Array.from(kids) as SelElement[];
  } catch {
    return null;
  }
}

function sameTagCount(el: SelElement): number {
  const kids = elementChildren(parentOf(el));
  if (!kids) return 1;
  const tag = String(el.tagName).toUpperCase();
  return kids.filter((k) => k && String(k?.tagName ?? '').toUpperCase() === tag).length;
}

/** 同类型兄弟中的序号（1 起）；父无 children 信息时返回 null */
function nthOfType(el: SelElement): number | null {
  const kids = elementChildren(parentOf(el));
  if (!kids) return null;
  const tag = String(el.tagName).toUpperCase();
  let n = 0;
  for (const k of kids) {
    if (k && String(k?.tagName ?? '').toUpperCase() === tag) {
      n += 1;
      if (k === el) return n;
    }
  }
  return null;
}

/* ------------------------------ 匹配判定 ------------------------------ */

/** 注入 doc 的 querySelectorAll 桩决定唯一性；缺失 / 抛错 → -1（未知） */
export function matchCount(doc: DocLike | null | undefined, sel: string): number {
  const q = (doc as any)?.querySelectorAll;
  if (typeof q !== 'function') return -1;
  try {
    const r = q.call(doc, sel);
    return r && typeof r.length === 'number' ? r.length : 0;
  } catch {
    return -1;
  }
}

function queryAllSafe(doc: DocLike | null | undefined, sel: string): SelElement[] | null {
  const q = (doc as any)?.querySelectorAll;
  if (typeof q !== 'function') return null;
  try {
    const r = q.call(doc, sel);
    return r ? (Array.from(r) as SelElement[]) : [];
  } catch {
    return null;
  }
}

function makeCandidate(doc: DocLike | null | undefined, selector: string, strategy: Strategy, score: number): Candidate {
  const matches = matchCount(doc, selector);
  return { selector, unique: matches === 1, score, strategy, matches };
}

/* ------------------------------ 属性策略 ------------------------------ */

const TESTID_ATTRS = ['data-testid', 'data-test', 'data-id'];
const DATA_SKIP_EXACT = new Set(TESTID_ATTRS);
const DATA_SKIP_PREFIX = /^(data-(v-|react|reactid|cde|n-|astro|svelte|nextid))/;

function testidOf(el: SelElement): { attr: string; value: string } | null {
  for (const a of TESTID_ATTRS) {
    const v = attrOf(el, a);
    if (v) return { attr: a, value: v };
  }
  return null;
}

/** 其他稳定 data-*（排除框架生成 / testid 家族） */
function stableDataAttr(el: SelElement): { attr: string; value: string } | null {
  const attrs = el?.attributes;
  let names: string[] = [];
  if (attrs && typeof attrs === 'object' && typeof (attrs as any).length === 'number') {
    for (let i = 0; i < (attrs as any).length; i += 1) {
      const n = (attrs as any)[i];
      names.push(typeof n === 'string' ? n : String(n?.name ?? ''));
    }
  } else if (attrs && typeof attrs === 'object') {
    names = Object.keys(attrs);
  }
  for (const name of names) {
    if (!name.startsWith('data-') || DATA_SKIP_PREFIX.test(name) || DATA_SKIP_EXACT.has(name)) continue;
    const v = attrOf(el, name);
    if (v) return { attr: name, value: v };
  }
  return null;
}

/* ------------------------------ 结构路径 ------------------------------ */

interface PathSeg {
  tag: string;
  el: SelElement;
}

function segmentOf(el: SelElement): string {
  let s = tagOf(el);
  for (const c of stableClasses(el)) s += '.' + c;
  if (sameTagCount(el) > 1) {
    const n = nthOfType(el);
    if (n) s += `:nth-of-type(${n})`;
  }
  return s;
}

/** 祖先锚点：id → data-testid → 稳定 data-*；返回 null 表示无 */
function anchorOf(el: SelElement): string | null {
  const id = idOf(el);
  if (id && VALID_ID.test(id)) return '#' + id;
  const tid = testidOf(el);
  if (tid) return `${tagOf(el)}[${tid.attr}="${escAttr(tid.value)}"]`;
  const d = stableDataAttr(el);
  if (d) return `${tagOf(el)}[${d.attr}="${escAttr(d.value)}"]`;
  return null;
}

/**
 * 结构路径：向上走到 body/html；途中遇到带稳定属性的祖先即锚定截断。
 */
export function structuralPath(el: SelElement): { selector: string; anchored: boolean } | null {
  const segments: string[] = [];
  let node: SelElement | null = el;
  let guard = 0;
  while (node && typeof node.tagName === 'string' && guard < 32) {
    guard += 1;
    if (node !== el) {
      const anchor = anchorOf(node);
      if (anchor) {
        segments.unshift(anchor);
        return { selector: segments.join(' > '), anchored: true };
      }
    }
    segments.unshift(segmentOf(node));
    const t = tagOf(node);
    if (t === 'body' || t === 'html') return { selector: segments.join(' > '), anchored: false };
    node = parentOf(node);
  }
  return segments.length ? { selector: segments.join(' > '), anchored: false } : null;
}

/* ------------------------------ 文本策略 ------------------------------ */

/** 文本候选用 Playwright 语义：tag:text-is("…")；唯一性走注入 doc 的 tag 扫描 */
function makeTextCandidate(doc: DocLike | null | undefined, tag: string, text: string): Candidate {
  const selector = `${tag}:text-is("${escAttr(text)}")`;
  const nodes = queryAllSafe(doc, tag);
  let matches = -1;
  if (nodes) {
    matches = 0;
    for (const n of nodes) if (textNorm(n) === text) matches += 1;
  }
  return { selector, unique: matches === 1, score: 60, strategy: 'text', matches };
}

/** 文本候选的 JS 片段（不能用 querySelector 直接执行，给等价的 querySelectorAll + find） */
export function jsSnippetFor(c: Candidate): string {
  const m = c.strategy === 'text' ? c.selector.match(/^([A-Za-z][\w-]*):text-is\("(.*)"\)$/) : null;
  if (m) {
    const text = m[2].replace(/\\"/g, '"');
    return `Array.from(document.querySelectorAll('${m[1]}')).find((el) => (el.textContent || '').trim() === ${JSON.stringify(text)})`;
  }
  return `document.querySelector(${JSON.stringify(c.selector)})`;
}

/* ------------------------------ XPath ------------------------------ */

export function buildXPath(el: SelElement): string {
  const tag = tagOf(el);
  const id = idOf(el);
  const tid = testidOf(el);
  if (id && VALID_ID.test(id)) return `//${tag}[@id=${xpathLiteral(id)}]`;
  if (tid) return `//${tag}[@${tid.attr}=${xpathLiteral(tid.value)}]`;
  const t = tag.toLowerCase();
  const text = textNorm(el);
  if ((t === 'a' || t === 'button') && text) return `//${tag}[normalize-space()=${xpathLiteral(text)}]`;
  // 逐级路径 /html/body/tag[n]/…
  const parts: string[] = [];
  let node: SelElement | null = el;
  let guard = 0;
  while (node && typeof node.tagName === 'string' && guard < 32) {
    guard += 1;
    let seg = tagOf(node);
    if (sameTagCount(node) > 1) {
      const n = nthOfType(node);
      if (n) seg += `[${n}]`;
    }
    parts.unshift(seg);
    if (tagOf(node) === 'html') break;
    const parent = parentOf(node);
    if (!parent) break;
    node = parent;
  }
  return '/' + parts.join('/');
}

/* ------------------------------ 主入口 ------------------------------ */

function defaultDoc(): DocLike | undefined {
  return typeof document !== 'undefined' ? (document as unknown as DocLike) : undefined;
}

/**
 * 输入元素，输出全部 CSS 候选（按策略优先级排序并标注唯一性）、一条 XPath 与 testid 值。
 * @param el 目标元素（真实 Element 或测试假元素）
 * @param doc 注入文档，缺省用全局 document（Node 单测传桩）
 */
export function buildSelectors(el: SelElement, doc: DocLike = defaultDoc() as DocLike): SelectorResult {
  const css: Candidate[] = [];
  const tag = tagOf(el);
  const id = idOf(el);
  const validId = id && VALID_ID.test(id) ? id : null;
  const tid = testidOf(el);
  const dataAttr = stableDataAttr(el);
  const ariaLabel = attrOf(el, 'aria-label');
  const nameAttr = attrOf(el, 'name');
  const placeholder = attrOf(el, 'placeholder');
  const text = textNorm(el);
  const isTextTag = tag === 'a' || tag === 'button';

  if (validId) css.push(makeCandidate(doc, '#' + validId, 'id', 100));
  if (tid) css.push(makeCandidate(doc, `${tag}[${tid.attr}="${escAttr(tid.value)}"]`, 'testid', 90));
  if (dataAttr) css.push(makeCandidate(doc, `${tag}[${dataAttr.attr}="${escAttr(dataAttr.value)}"]`, 'data', 80));
  if (ariaLabel) css.push(makeCandidate(doc, `${tag}[aria-label="${escAttr(ariaLabel)}"]`, 'aria', 70));
  if (nameAttr) css.push(makeCandidate(doc, `${tag}[name="${escAttr(nameAttr)}"]`, 'aria', 68));
  if (placeholder) css.push(makeCandidate(doc, `${tag}[placeholder="${escAttr(placeholder)}"]`, 'aria', 66));
  if (isTextTag && text) css.push(makeTextCandidate(doc, tag, text));
  const path = structuralPath(el);
  if (path) css.push(makeCandidate(doc, path.selector, 'path', path.anchored ? 44 : 40));

  css.sort((a, b) => b.score - a.score || a.selector.length - b.selector.length);

  return { css, xpath: buildXPath(el), testid: tid ? tid.value : null };
}

/** 最短唯一：按分数取第一个 unique 的候选；全不唯一时取分数最高者 */
export function bestCandidate(css: Candidate[]): Candidate | null {
  return css.find((c) => c.unique) ?? css[0] ?? null;
}
