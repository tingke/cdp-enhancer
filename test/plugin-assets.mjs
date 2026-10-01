#!/usr/bin/env node
/**
 * 控制面插件产物静态服务冒烟：200/404/穿越拒绝/免 token/reload 鉴权。
 * 用临时插件目录伪造 dist 产物，不依赖真实插件与宿主。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ControlPlane } from '../apps/desktop/src/main/control-plane.js';
import { isPortFree } from '../apps/desktop/src/main/util.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cde-plugin-assets-'));
const plugDir = path.join(TMP, 'demo-plugin');
fs.mkdirSync(path.join(plugDir, 'dist'), { recursive: true });
fs.writeFileSync(path.join(plugDir, 'dist', 'page.mjs'), 'export const ok = 1;\n');
fs.writeFileSync(path.join(plugDir, 'secret.txt'), 'top secret\n');

let port = 47990;
while (!(await isPortFree(port))) port += 1;

const control = new ControlPlane({ context: { pluginHost: null }, persistState: false });
await control.start(port);

// 注入伪 pluginHost（在 start 之后挂 context，路由 handler 运行期读取）
control.context.pluginHost = {
  plugins: new Map([['demo-plugin', { id: 'demo-plugin', dir: plugDir }]]),
  reload: async () => ({ plugins: 1, errors: [] }),
};

const base = `http://127.0.0.1:${control.port}`;
const results = [];
const check = (name, ok, extra = '') => {
  results.push(ok);
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' —— ' + extra : ''}`);
};

// 1. 正常取产物（免 token、正确 MIME）
{
  const r = await fetch(`${base}/api/plugin-assets/demo-plugin/page.mjs`);
  const body = await r.text();
  check('产物 200 + MIME text/javascript', r.status === 200 && r.headers.get('content-type')?.startsWith('text/javascript') && body.includes('ok = 1'), `status=${r.status}`);
  check('产物 no-store', r.headers.get('cache-control') === 'no-store');
}

// 2. 未知插件 → 404
{
  const r = await fetch(`${base}/api/plugin-assets/no-such/x.mjs`);
  check('未知插件 404', r.status === 404, `status=${r.status}`);
}

// 3. 路径穿越 → 拒绝（403/404 都算拦下，绝不能读到 secret.txt）
{
  const enc = encodeURIComponent('../secret.txt');
  const r = await fetch(`${base}/api/plugin-assets/demo-plugin/${enc}`);
  const body = await r.text();
  check('路径穿越被拦', r.status >= 400 && !body.includes('top secret'), `status=${r.status}`);
}

// 4. dist 之外的文件（manifest 在插件根）—— fetch 的 URL 解析器先把 ../ 归一化掉，
//    请求实际落 /api/plugin-assets/manifest.json，进"格式 400"分支（未被归一化的真实穿越则被 403 拦下）
{
  const r = await fetch(`${base}/api/plugin-assets/demo-plugin/../manifest.json`);
  check('dist 外文件不可取', r.status >= 400);
}

// 5. reload 路由鉴权：无 token 401，带 token 200
{
  const no = await fetch(`${base}/api/plugins/reload`, { method: 'POST' });
  check('reload 无 token 401', no.status === 401, `status=${no.status}`);
  const yes = await fetch(`${base}/api/plugins/reload`, {
    method: 'POST',
    headers: { 'x-cde-token': control.token },
  });
  const j = await yes.json();
  check('reload 带 token ok', yes.status === 200 && j.ok === true);
}

await control.stop();
fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((x) => !x).length;
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
