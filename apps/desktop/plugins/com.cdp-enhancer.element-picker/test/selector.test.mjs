/**
 * 选择器引擎单测 —— 纯函数、不依赖浏览器。
 * 假 Element 形状：{ tagName, id, className, attributes: {}, parentNode, textContent }（+ 可选 children 供结构路径用）。
 * 唯一性由注入的 querySelectorAll 桩（selector → 数组）决定。
 *
 * 运行：node apps/desktop/plugins/com.cdp-enhancer.element-picker/test/selector.test.mjs
 *（selector.ts 只含可擦除 TS 语法，Node 22+/24 直接 strip types 执行）
 */
import { buildSelectors, bestCandidate, isGeneratedClass, isStateClass } from '../src/selector.ts';

let passed = 0;
const failures = [];

function ok(cond, name, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(name + (extra ? ` —— ${extra}` : ''));
    console.log(`  ✗ ${name}${extra ? ' —— ' + extra : ''}`);
  }
}

function eq(a, b, name) {
  ok(a === b, name, `实际 ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`);
}

/** 手写最小假 Element */
function fake(tag, opts = {}, children = []) {
  return {
    tagName: tag,
    id: opts.id || '',
    className: opts.className || '',
    attributes: opts.attributes || {},
    textContent: opts.text || '',
    parentNode: null,
    children,
  };
}

/** 挂 parentNode，返回根 */
function wire(root) {
  for (const c of root.children || []) {
    c.parentNode = root;
    wire(c);
  }
  return root;
}

/** querySelectorAll 桩：表驱动（selector → 元素数组） */
function stubDoc(table = {}) {
  return { querySelectorAll: (sel) => table[sel] || [] };
}

console.log('— 类名过滤 —');

eq(isGeneratedClass('css-1abc2d'), true, '生成类名 css-1abc2d 被识别');
eq(isGeneratedClass('sc-AxirZ'), true, '生成类名 sc-* 被识别');
eq(isGeneratedClass('MuiButton-root'), true, '生成类名 Mui* 被识别');
eq(isGeneratedClass('StyledCard'), true, '生成类名 Styled* 被识别');
eq(isGeneratedClass('_3xk2l'), true, '生成类名 _3xk2l 被识别');
eq(isGeneratedClass('btn-9f3a1c'), true, '混合数字后缀 btn-9f3a1c 被识别');
eq(isGeneratedClass('main-content'), false, '常规类名 main-content 保留');
eq(isStateClass('active'), true, '状态类 active 被识别');
eq(isStateClass('selected'), true, '状态类 selected 被识别');
eq(isStateClass('btn-primary'), false, 'btn-primary 不是状态类');

console.log('— 候选与优先级 —');

// #id 优先
const idDoc = stubDoc({ '#submit-btn': [1] });
const r1 = buildSelectors(fake('button', { id: 'submit-btn', className: 'btn active', text: '提交' }), idDoc);
eq(r1.css[0].strategy, 'id', '#id 候选排第一');
eq(r1.css[0].selector, '#submit-btn', '#id 选择器正确');
eq(r1.css[0].unique, true, '#id 唯一性由桩决定（桩返回 1 个）');
ok(!r1.css.some((c) => c.selector.includes('.active')), '状态类 active 不出现在任何候选');
eq(r1.xpath, "//button[@id='submit-btn']", 'XPath @id 形态');
ok(r1.css.some((c) => c.strategy === 'text' && c.selector === 'button:text-is("提交")'), 'button 文本候选存在');

// data-testid 次之（无 id 时第一）
const tidDoc = stubDoc({ 'input[data-testid="email"]': [1] });
const r2 = buildSelectors(fake('input', { attributes: { 'data-testid': 'email', class: 'field css-9x2ab1' } }), tidDoc);
eq(r2.css[0].strategy, 'testid', 'data-testid 候选第一（无 id）');
eq(r2.css[0].selector, 'input[data-testid="email"]', 'data-testid 选择器正确');
eq(r2.testid, 'email', 'testid 字段取值');
eq(r2.xpath, "//input[@data-testid='email']", 'XPath @data-testid 形态');
ok(!r2.css.some((c) => c.selector.includes('css-9x2ab1')), '生成类名 css-9x2ab1 不被选用');

// 稳定 data-* / aria-label
const r3 = buildSelectors(
  fake('div', { className: 'toolbar', attributes: { 'data-track': 'save', 'data-v-2f1a': 'x' } }),
  stubDoc({ 'div[data-track="save"]': [1] }),
);
ok(r3.css.some((c) => c.strategy === 'data' && c.selector === 'div[data-track="save"]'), '稳定 data-* 候选');
ok(!r3.css.some((c) => c.selector.includes('data-v-2f1a')), 'data-v-* 框架属性不参选');

const r4 = buildSelectors(fake('button', { attributes: { 'aria-label': '关闭' }, className: 'icon-btn' }), stubDoc());
ok(r4.css.some((c) => c.strategy === 'aria' && c.selector === 'button[aria-label="关闭"]'), 'aria-label 候选');

// 文本策略只对 a/button
const r5 = buildSelectors(fake('a', { text: '登录', className: 'login-link' }), stubDoc());
ok(r5.css.some((c) => c.strategy === 'text' && c.selector === 'a:text-is("登录")'), 'a 文本候选');
const r6 = buildSelectors(fake('div', { text: '登录' }), stubDoc());
ok(!r6.css.some((c) => c.strategy === 'text'), 'div 不产生文本候选');
eq(r6.xpath, '/div', '无稳定属性时 XPath 走逐级路径（无父链时退化为 /div）');

console.log('— XPath 结构形态 —');

const body = fake('body', {}, [
  fake('div', {}, [fake('span', { text: '一' })]),
  fake('div', {}, [fake('span', { text: '二' })]),
]);
const html = wire(fake('html', {}, [fake('head', {}), body]));
const target = body.children[1].children[0]; // /html/body/div[2]/span
eq(buildSelectors(target, stubDoc()).xpath, '/html/body/div[2]/span', 'XPath 逐级 /html/body/div[2]/span 形态');

console.log('— 结构路径锚定 —');

// 带稳定属性的祖先截断
const root = fake('div', { id: 'app-root' }, [
  fake('div', { className: 'list' }, [
    fake('div', { className: 'item' }, [fake('span', { className: 'label', text: 'x' })]),
  ]),
]);
wire(root);
const span = root.children[0].children[0].children[0];
const r7 = buildSelectors(span, stubDoc());
const pathCand = r7.css.find((c) => c.strategy === 'path');
ok(!!pathCand && pathCand.selector.startsWith('#app-root >'), '路径在稳定祖先 #app-root 处截断', pathCand?.selector);

// 无稳定祖先 → 走到 html/body
const r8 = buildSelectors(fake('section', { className: 'hero' }), stubDoc());
const p8 = r8.css.find((c) => c.strategy === 'path');
ok(!!p8 && p8.selector === 'section.hero', '孤立元素路径即自身');

console.log('— 唯一性由桩决定 —');

const el = fake('button', { id: 'dup', text: 'x' });
const one = buildSelectors(el, stubDoc({ '#dup': [el] }));
const two = buildSelectors(el, stubDoc({ '#dup': [el, fake('button', { id: 'dup' })] }));
eq(one.css.find((c) => c.selector === '#dup').unique, true, '桩返回 1 个 → unique=true');
const twoCand = two.css.find((c) => c.selector === '#dup');
eq(twoCand.unique, false, '桩返回 2 个 → unique=false');
eq(twoCand.matches, 2, 'matches 记录桩返回的数量');
const none = buildSelectors(el, stubDoc({}));
eq(none.css.find((c) => c.selector === '#dup').matches, 0, '桩返回 0 个 → matches=0');

console.log('— bestCandidate —');

const best = bestCandidate(one.css);
eq(best.selector, '#dup', 'bestCandidate 取第一个唯一候选');
const noUnique = bestCandidate([
  { selector: 'a', unique: false, score: 80, strategy: 'data', matches: 3 },
  { selector: 'b', unique: false, score: 40, strategy: 'path', matches: 5 },
]);
eq(noUnique.selector, 'a', '全不唯一时回退到分数最高者');

console.log('— XPath 转义 —');

const qx1 = buildSelectors(fake('button', { text: `他说'你好'` }), stubDoc());
eq(qx1.xpath, `//button[normalize-space()="他说'你好'"]`, '仅含单引号 → 双引号字面量');
const qx2 = buildSelectors(fake('button', { text: `他说'你好'和"再见"` }), stubDoc());
ok(qx2.xpath.startsWith(`//button[normalize-space()=concat(`), '同时含单双引号 → concat 转义', qx2.xpath);

console.log(`\n${passed} 条断言通过${failures.length ? `，${failures.length} 条失败` : ''}`);
if (failures.length) {
  console.error('失败清单：\n - ' + failures.join('\n - '));
  process.exit(1);
}
