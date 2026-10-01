/**
 * 插件管理（启用/停用/删除）的 Node 侧测试。
 *
 * 不起 Electron：直接驱动 PluginHost，用临时目录当插件根 + 临时状态文件，
 * 避免污染 ~/Library/Application Support 下的真实用户状态。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginHost } from '../apps/desktop/src/main/plugin-host.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cde-plugin-admin-'));
const pluginsRoot = path.join(tmp, 'plugins');
fs.mkdirSync(pluginsRoot, { recursive: true });
// 让临时插件目录里的 main.js 按 ESM 解析（真实插件的最近 package.json 有 type:module）
fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));

function mkPlugin(id, { main = false } = {}) {
  const dir = path.join(pluginsRoot, id);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  // module 形态：宿主只认 src/page.ts，且无 dev server 时必须有 dist/page.mjs 构建产物
  const entry = { page: 'src/page.ts' };
  if (main) entry.main = 'main.js';
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      {
        id,
        name: `${id} 测试`,
        version: '1.0.0',
        description: '测试用插件',
        apiVersion: 1,
        requires: { capabilities: ['ui.panel'] },
        entry,
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(dir, 'src', 'page.ts'), `export default {};\n`);
  fs.writeFileSync(path.join(dir, 'dist', 'page.mjs'), `export default {};\n`);
  if (main) {
    fs.writeFileSync(
      path.join(dir, 'main.js'),
      `export function activate(ctx){ ctx.onUnload(function(){ ctx.log('unload'); }); }`,
    );
  }
  return dir;
}

const dirOne = mkPlugin('test.one');
const dirTwo = mkPlugin('test.two');
const dirMain = mkPlugin('test.mail', { main: true });

const stateFile = path.join(tmp, 'state.json');
const trashDir = path.join(tmp, 'trash');
const host = () => new PluginHost({ dirs: [pluginsRoot], stateFile, trashDir });

let pass = 0;
let fail = 0;
function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ` → ${extra}` : ''}`);
  }
}

const h = host();
let r = await h.load();
check('加载 3 个插件，无校验错误', h.plugins.size === 3 && r.errors.length === 0, r.errors.join('|'));

const view = h.list();
check(
  'list() 给出 hasPage/hasMain/enabled/source',
  view.length === 3 &&
    view.every((p) => 'hasPage' in p && 'hasMain' in p && 'enabled' in p && 'source' in p),
);
check('list() 不泄漏插件源码', view.every((p) => !('pageCode' in p) && !('mainFile' in p)));
check(
  'list() 的 module 字段存在且取值合法（dev/built/stale/null）',
  view.every((p) => 'module' in p && ['dev', 'built', 'stale', null].includes(p.module)),
);
check(
  'hasMain 只对带 main 入口的插件为真',
  view.filter((p) => p.hasMain).map((p) => p.id).join(',') === 'test.mail',
);
check('默认全部启用', view.every((p) => p.enabled === true));

check('pagePlugins 默认带全部插件', h.pagePlugins().length === 3);

// —— 停用 ——
await h.setEnabled('test.one', false);
const afterDisable = h.pagePlugins().map((p) => p.id);
check('停用后不再进注入载荷', !afterDisable.includes('test.one') && afterDisable.length === 2);
check('停用后仍列在管理界面里（要能再启用回来）', h.plugins.size === 3);
check(
  'list() 里该插件 enabled=false',
  h.list().find((p) => p.id === 'test.one')?.enabled === false,
);

// —— 状态持久化（模拟重启：同一状态文件新建宿主） ——
const h2 = host();
await h2.load();
check('停用状态跨重启保留', h2.list().find((p) => p.id === 'test.one')?.enabled === false);

// —— 重新启用 ——
await h.setEnabled('test.one', true);
check('重新启用后回到注入载荷', h.pagePlugins().length === 3);
check(
  '重新启用后状态已落盘',
  JSON.parse(fs.readFileSync(stateFile, 'utf8')).disabled.length === 0,
);

// —— main 侧按启用状态启停 ——
await h.startMain();
check('main 插件已启动', h.mainInstances.has('test.mail'));
check('无 main 入口的插件不产生实例', !h.mainInstances.has('test.one'));

await h.setEnabled('test.mail', false);
check('停用后 main 实例被回收', !h.mainInstances.has('test.mail'));
await h.setEnabled('test.mail', true);
check('再启用后 main 实例恢复', h.mainInstances.has('test.mail'));

// —— 删除（移入回收站） ——
let removed;
try {
  removed = await h.remove('test.two');
} catch (e) {
  check('删除插件', false, e.message);
}
check('删除后插件目录已移走', !fs.existsSync(dirTwo));
check('删除后不再出现在列表里', !h.list().some((p) => p.id === 'test.two') && h.plugins.size === 2);
check('删除后不再进注入载荷', !h.pagePlugins().some((p) => p.id === 'test.two'));
check(
  '删除是移入回收站而非物理抹掉（可恢复）',
  !!removed && fs.existsSync(removed.trashed) && fs.existsSync(path.join(removed.trashed, 'manifest.json')),
);
check('回收站路径可控', path.resolve(removed.trashed).startsWith(path.resolve(trashDir) + path.sep));

// 其余插件不受影响
check('删除其他插件后本插件目录仍在', fs.existsSync(dirOne) && fs.existsSync(dirMain));

// —— 防御 ——
let threw = false;
try {
  await h.remove('不存在的插件');
} catch {
  threw = true;
}
check('删除不存在的插件会报错', threw);

let threw2 = false;
try {
  await h.setEnabled('不存在的插件', false);
} catch {
  threw2 = true;
}
check('启用/停用不存在的插件会报错', threw2);

// —— 坏插件不拖垮好插件 ——
const badDir = path.join(pluginsRoot, 'test.broken');
fs.mkdirSync(badDir, { recursive: true });
fs.writeFileSync(path.join(badDir, 'manifest.json'), '{ "id": "test.broken", "name": "坏" }');
const h3 = host();
const r3 = await h3.load();
check('坏插件被记入 errors 且不影响其它插件', r3.errors.length === 1 && h3.plugins.size === 2, r3.errors.join('|'));

// —— 缺构建产物的 module 插件被跳过并进 errors（spec §9 降级路径；测试环境无 dev server） ——
const noDistDir = path.join(pluginsRoot, 'test.nodist');
fs.mkdirSync(path.join(noDistDir, 'src'), { recursive: true });
fs.writeFileSync(
  path.join(noDistDir, 'manifest.json'),
  JSON.stringify({
    id: 'test.nodist',
    name: '无产物',
    version: '1.0.0',
    apiVersion: 1,
    requires: { capabilities: ['ui.panel'] },
    entry: { page: 'src/page.ts' },
  }),
);
fs.writeFileSync(path.join(noDistDir, 'src', 'page.ts'), 'export default {};\n');
// 注意：故意不写 dist/page.mjs → load() 应 fail fast 而不是静默跳过注入
const h4 = host();
const r4 = await h4.load();
check(
  '缺 dist 产物（且无 dev server）→ 记入 errors 不影响好插件',
  r4.errors.length === 2 &&
    r4.errors.some((e) => e.includes('test.nodist') && e.includes('plugin:build')) &&
    h4.plugins.size === 2 &&
    !h4.plugins.has('test.nodist'),
  r4.errors.join('|'),
);

// 收尾（沙箱的 fs 守卫可能拦批量删除，失败了也无所谓，/tmp 由系统回收）
h.stopWatch();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* 忽略 */
}

console.log(`\n插件管理测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
