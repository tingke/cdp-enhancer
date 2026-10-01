/**
 * 把两个 Vite 子包的产物同步进 apps/desktop/resources/，供 Electron 在 dev 与打包后读取：
 *   packages/overlay/dist/overlay.iife.js → resources/overlay.iife.js
 *   packages/console/dist/**               → resources/console/
 *
 * 不在 Vite 里直接输出到 resources，是为了让每个子包各自拥有干净的 dist/，
 * 同时让 desktop 明确「产物来源」，而不是靠相对路径从兄弟目录往外跳。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '..'); // apps/desktop
const ROOT = path.resolve(desktop, '..', '..'); // 仓库根
const overlayDist = path.join(ROOT, 'packages/overlay/dist');
const consoleDist = path.join(ROOT, 'packages/console/dist');
const out = path.join(desktop, 'resources');

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else copyFile(s, d);
  }
}

if (!fs.existsSync(overlayDist) || !fs.existsSync(path.join(overlayDist, 'overlay.iife.js'))) {
  throw new Error('缺少 packages/overlay/dist/overlay.iife.js，请先 npm run build:overlay');
}

copyFile(path.join(overlayDist, 'overlay.iife.js'), path.join(out, 'overlay.iife.js'));

if (fs.existsSync(consoleDist)) {
  copyDir(consoleDist, path.join(out, 'console'));
} else {
  throw new Error('缺少 packages/console/dist，请先 npm run build:console');
}

console.log('✅ 资源已同步到 apps/desktop/resources（overlay.iife.js + console/）');
