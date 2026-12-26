/**
 * pnpm plugin:dev —— 插件开发模式。
 * 起 dev server（5180）后通知宿主 reload：宿主探活命中即把 module 插件切到 dev 源，
 * 之后改 src/** 由 Vite HMR 直接在目标应用内生效（无需重注入）。
 */
import fs from 'node:fs';
import { createServer } from 'vite';
import { PLUGINS_DIR } from './lib.js';
import { cdpPlugin } from './vite-plugin.js';
import { stateFile } from '../../../apps/desktop/src/main/util.js';

const server = await createServer({
  root: PLUGINS_DIR,
  configFile: false,
  plugins: cdpPlugin({ dev: true }),
});
await server.listen();
server.printUrls();
console.log('提示：dev server 活着期间，宿主所有 module 插件改从 5180 加载（dist 产物不再使用）');

// 通知正在跑的宿主立即切源（宿主没跑也不致命：下次 load 时探活自动命中）
try {
  // 与 main/util.js 的 appSupportDir() 同源（win32: %APPDATA%、linux: XDG、
  // darwin: ~/Library/Application Support）。此前的硬编码 mac 路径在
  // Windows / Linux 下永远读不到宿主状态，是真 bug（附录 H.2）。
  const st = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  if (st.controlPort && st.controlToken) {
    const r = await fetch(`http://127.0.0.1:${st.controlPort}/api/plugins/reload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cde-token': st.controlToken },
    });
    console.log(r.ok ? '已通知宿主切换到 dev 模块源 ✓' : `宿主 reload 响应 ${r.status}（忽略，宿主下次重载会自动探活）`);
  } else {
    console.log('宿主未在运行（state.json 无控制面记录）；宿主启动后会自动发现 dev server');
  }
} catch {
  console.log('宿主未在运行；宿主启动/重载时会自动发现 dev server');
}
