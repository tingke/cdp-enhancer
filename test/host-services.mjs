#!/usr/bin/env node
/**
 * 宿主服务测试（契约 SPEC-v4-api §10-C）。
 *
 * 不起 Electron，全部在临时目录里跑：
 *   ① prefs 深合并 / 损坏回默认 / 原子写 0600 / watchPrefs
 *   ② 控制面 GET/PUT/PATCH /api/ui-prefs、POST /api/plugins/setEnabled（token 鉴权）
 *   ③ 插件声明 cdp capability 与否 → ctx.cdp 是否存在
 *   ④ SessionManager#getCdpHandle('不存在') === null
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PREFS_DEFAULTS, loadPrefs, savePrefs, watchPrefs } from '../apps/desktop/src/shared/prefs.js';
import { RECENT_APPS_MAX, touchRecentApp } from '../apps/desktop/src/shared/prefs.js';
import { ControlPlane } from '../apps/desktop/src/main/control-plane.js';
import { PluginHost } from '../apps/desktop/src/main/plugin-host.js';
import { SessionManager } from '../apps/desktop/src/main/session.js';
import { isPortFree } from '../apps/desktop/src/main/util.js';

// 整个测试的落盘都圈在临时目录里：HOME 影响 appSupportDir()，
// CDE_PREFS_DIR 影响 prefs 模块（契约允许环境变量注入目录）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cde-host-services-'));
process.env.HOME = tmp;
// dev server 探活指向死端口，隔离本机是否在跑 pnpm plugin:dev
process.env.CDE_DEV_ORIGIN = 'http://127.0.0.1:1';
const prefsDir = path.join(tmp, 'prefs');
fs.mkdirSync(prefsDir, { recursive: true });
process.env.CDE_PREFS_DIR = prefsDir;

// 让临时插件目录里的 main.js 按 ESM 解析（同 plugin-admin.mjs 的做法）
fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }));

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

// ============ ① 偏好持久化 ============
console.log('\n[1] 偏好持久化');

check('空目录 loadPrefs 返回默认值', JSON.stringify(loadPrefs()) === JSON.stringify(PREFS_DEFAULTS));

const saved = savePrefs({ console: { themeMode: 'dark' }, badge: { pos: 'tl' }, panel: { width: 500 } });
check(
  'savePrefs 深合并：键合并、兄弟键保留',
  saved.console.themeMode === 'dark' &&
    saved.badge.pos === 'tl' &&
    saved.badge.bottom === 16 &&
    saved.panel.width === 500 &&
    saved.panel.height === 600 &&
    saved.console.accent === 'violet',
  JSON.stringify({ console: saved.console, badge: saved.badge }),
);
check('savePrefs 返回值已落盘（重读一致）', loadPrefs().console.themeMode === 'dark' && loadPrefs().badge.pos === 'tl');

savePrefs({ extra: { arr: [1, 2, 3] } });
const arr = savePrefs({ extra: { arr: [9] } }).extra.arr;
check('数组是替换不是合并', JSON.stringify(arr) === '[9]', JSON.stringify(arr));

const prefFile = path.join(prefsDir, 'ui-prefs.json');
const mode = fs.statSync(prefFile).mode & 0o777;
check('落盘权限 0600', mode === 0o600, `mode=${mode.toString(8)}`);

let watched = 0;
let watchedVal = null;
const unwatch = watchPrefs((p) => {
  watched += 1;
  watchedVal = p;
});
savePrefs({ console: { blur: 24 } });
unwatch();
savePrefs({ console: { blur: 20 } });
check('watchPrefs 保存时回调一次、注销后不再回调', watched === 1 && watchedVal?.console?.blur === 24, `watched=${watched}`);

let threw = false;
try {
  savePrefs('不是对象');
} catch {
  threw = true;
}
check('savePrefs 拒绝非对象 patch', threw);

fs.writeFileSync(prefFile, '{oops — 损坏的 JSON');
check('文件损坏 → 回默认值', JSON.stringify(loadPrefs()) === JSON.stringify(PREFS_DEFAULTS));
savePrefs({ console: { themeMode: 'light' } }); // 恢复成合法文件供控制面用例读取

// —— ①b 「最近使用」/「置顶」（控制台首页快捷入口 & 应用页排序）——
console.log('\n[1b] 最近使用 / 置顶');

const t0 = touchRecentApp('app.a');
check(
  'touchRecentApp 记一笔：[{ id, at }]，at 为 ISO 时间',
  JSON.stringify(loadPrefs().console.recentApps.map((r) => r.id)) === '["app.a"]' &&
    typeof t0.console.recentApps[0].at === 'string' &&
    Number.isFinite(Date.parse(t0.console.recentApps[0].at)),
);
touchRecentApp('app.b');
touchRecentApp('app.a'); // 再用一次 → a 浮到最前
const recentIds = loadPrefs().console.recentApps.map((r) => r.id);
check('重复使用去重并置顶（最新在前）', JSON.stringify(recentIds) === '["app.a","app.b"]', JSON.stringify(recentIds));
for (let i = 0; i < RECENT_APPS_MAX + 8; i++) touchRecentApp(`app.${i}`);
check(`超过 RECENT_APPS_MAX(${RECENT_APPS_MAX}) 截断`, loadPrefs().console.recentApps.length === RECENT_APPS_MAX);
check(
  'touchRecentApp 不动兄弟键',
  // blur 这里是默认 18：上面「文件损坏 → 回默认值」把 prefs 重置过，之后只恢复 themeMode
  loadPrefs().console.themeMode === 'light' &&
    loadPrefs().console.accent === 'violet' &&
    loadPrefs().console.blur === 18 &&
    loadPrefs().badge.pos === 'br',
  JSON.stringify(loadPrefs().console),
);

savePrefs({ console: { pinnedApps: ['x', 'x', ' y ', '', 3, null] } });
check(
  'pinnedApps 清洗：去重、去空白、剔非字符串',
  JSON.stringify(loadPrefs().console.pinnedApps) === '["x","y"]',
  JSON.stringify(loadPrefs().console.pinnedApps),
);
savePrefs({ console: { recentApps: [{ id: 'a' }, { id: 'a', at: 'later' }, 'junk', { id: '' }, { at: 'x' }, null] } });
check(
  'recentApps 清洗：剔坏条目、同 id 留第一条',
  JSON.stringify(loadPrefs().console.recentApps) === '[{"id":"a","at":null}]',
  JSON.stringify(loadPrefs().console.recentApps),
);
savePrefs({ console: { recentApps: 'not-an-array', pinnedApps: { oops: 1 } } });
check(
  '列表字段被写坏 → 回空数组而不是让控制台崩掉',
  Array.isArray(loadPrefs().console.recentApps) &&
    Array.isArray(loadPrefs().console.pinnedApps) &&
    loadPrefs().console.pinnedApps.length === 0,
);
savePrefs({ console: { recentApps: [], pinnedApps: [] } });

// ============ ② 控制面路由 ============
console.log('\n[2] 控制面路由');

const pluginsRoot = path.join(tmp, 'plugins');
fs.mkdirSync(pluginsRoot, { recursive: true });
function mkPlugin(id, { caps = ['ui.panel'], main = false } = {}) {
  const dir = path.join(pluginsRoot, id);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  const entry = main ? { main: 'main.js' } : {};
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      {
        id,
        name: `${id} 测试`,
        version: '1.0.0',
        description: '测试用插件',
        apiVersion: 1,
        requires: { capabilities: caps },
        entry,
      },
      null,
      2,
    ),
  );
  if (main) {
    fs.writeFileSync(path.join(dir, 'main.js'), `export function activate(ctx){ ctx.onUnload(function(){}); }`);
  }
  return dir;
}
mkPlugin('svc.toggle');

const pluginHost = new PluginHost({
  dirs: [pluginsRoot],
  stateFile: path.join(tmp, 'plugin-state.json'),
  trashDir: path.join(tmp, 'trash'),
  grantsFile: path.join(tmp, 'plugin-grants.json'),
});
await pluginHost.load();

let port = 47995;
while (!(await isPortFree(port))) port += 1;
const control = new ControlPlane({ context: { pluginHost }, persistState: false });
await control.start(port);
const base = `http://127.0.0.1:${control.port}`;
const authed = { 'content-type': 'application/json', 'x-cde-token': control.token };

{
  const r = await fetch(`${base}/api/ui-prefs`);
  check('GET /api/ui-prefs 无 token → 401', r.status === 401, `status=${r.status}`);
}
{
  const r = await fetch(`${base}/api/ui-prefs`, { headers: { 'x-cde-token': control.token } });
  const j = await r.json();
  check(
    'GET /api/ui-prefs 带 token → { ok, prefs }',
    r.status === 200 && j.ok === true && j.prefs?.console?.themeMode === 'light',
    JSON.stringify(j).slice(0, 120),
  );
}
{
  const r = await fetch(`${base}/api/ui-prefs`, {
    method: 'PUT',
    headers: authed,
    body: JSON.stringify({ patch: { console: { themeMode: 'dark', lastTab: 'plugins' } } }),
  });
  const j = await r.json();
  check(
    'PUT /api/ui-prefs 深合并生效',
    r.status === 200 && j.ok === true && j.prefs?.console?.themeMode === 'dark' && j.prefs?.console?.lastTab === 'plugins',
  );
  check('PUT 已写穿到 loadPrefs', loadPrefs().console.themeMode === 'dark');
}
{
  const r = await fetch(`${base}/api/ui-prefs`, {
    method: 'PATCH',
    headers: authed,
    body: JSON.stringify({ patch: { console: { blur: 26 } } }),
  });
  const j = await r.json();
  check(
    'PATCH 与 PUT 同语义（blur=26 且 themeMode 不丢）',
    r.status === 200 && j.prefs?.console?.blur === 26 && j.prefs?.console?.themeMode === 'dark',
  );
}
{
  const r = await fetch(`${base}/api/ui-prefs`, { method: 'PUT', headers: authed, body: '{}' });
  check('PUT 缺 body.patch → 500', r.status === 500, `status=${r.status}`);
}

{
  const r = await fetch(`${base}/api/plugins/setEnabled`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'svc.toggle', enabled: false }),
  });
  check('POST setEnabled 无 token → 401', r.status === 401, `status=${r.status}`);
}
{
  const r = await fetch(`${base}/api/plugins/setEnabled`, {
    method: 'POST',
    headers: authed,
    body: JSON.stringify({ id: 'svc.toggle', enabled: false }),
  });
  const j = await r.json();
  const p = j.plugins?.find((x) => x.id === 'svc.toggle');
  check(
    'POST setEnabled → { ok, id, enabled, plugins }',
    r.status === 200 && j.ok === true && j.id === 'svc.toggle' && j.enabled === false && p?.enabled === false,
    JSON.stringify(j).slice(0, 160),
  );
  check('plugins 已去掉 dir 字段', Array.isArray(j.plugins) && j.plugins.length > 0 && j.plugins.every((x) => !('dir' in x)));
  check('响应带 errors 数组', Array.isArray(j.errors));
}
{
  const g = await fetch(`${base}/api/plugins`, { headers: { 'x-cde-token': control.token } });
  const j = await g.json();
  check(
    'GET /api/plugins → { ok, plugins[], errors[] }',
    g.status === 200 && j.ok === true && Array.isArray(j.plugins) && Array.isArray(j.errors) && j.plugins.every((x) => !('dir' in x) && 'enabled' in x),
  );
}
{
  const bad = await fetch(`${base}/api/plugins/setEnabled`, {
    method: 'POST',
    headers: authed,
    body: JSON.stringify({ id: 'svc.toggle', enabled: 'yes' }),
  });
  check('enabled 非布尔 → 500', bad.status === 500, `status=${bad.status}`);
}

// ============ ③ cdp capability → ctx.cdp ============
console.log('\n[3] ctx.cdp 按声明授予');

mkPlugin('svc.cdp', { caps: ['cdp', 'storage'], main: true });
mkPlugin('svc.nocdp', { caps: ['storage'], main: true });
const host2 = new PluginHost({
  dirs: [pluginsRoot],
  stateFile: path.join(tmp, 'plugin-state.json'),
  trashDir: path.join(tmp, 'trash'),
  grantsFile: path.join(tmp, 'plugin-grants.json'),
});
await host2.load();
await host2.startMain();

const ctxCdp = host2.mainInstances.get('svc.cdp')?.ctx;
const ctxNo = host2.mainInstances.get('svc.nocdp')?.ctx;
check('声明 cdp → ctx.cdp 是函数', typeof ctxCdp?.cdp === 'function');
check('未声明 cdp → ctx 上没有 cdp 字段', !!ctxNo && !('cdp' in ctxNo));
check('未设 getCdpHook 时 ctx.cdp(appId) 返回 null', ctxCdp?.cdp('x') === null);

host2.getCdpHook = (appId) => ({ appId, marker: 'ok' });
const handle = ctxCdp?.cdp('app-1');
check('getCdpHook 注入后 ctx.cdp 透传句柄', handle?.appId === 'app-1' && handle?.marker === 'ok');

await host2.stopMain();
host2.stopWatch();

// ============ ④ SessionManager#getCdpHandle ============
console.log('\n[4] CDP 句柄入口');

const sessions = new SessionManager({});
check("getCdpHandle('nope') === null", sessions.getCdpHandle('nope') === null);

// —— 收尾 ——
await control.stop();
pluginHost.stopWatch();
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  /* 沙箱可能拦批量删除，失败也无妨（/tmp 由系统回收） */
}

console.log(`\n宿主服务测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
