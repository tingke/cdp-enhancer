import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { PLUGINS_DIR, listPluginIds, loadManifest, validateManifest } from './lib.js';
import { cdpPlugin } from './vite-plugin.js';

/** 逐插件构建（root=插件目录，产物天然落位 <id>/dist/；顺序执行，日志可读） */
export async function buildPlugins({ only } = {}) {
  const ids = (only ? [only] : listPluginIds()).filter((id) => {
    // legacy-only 插件（无 src/page.ts）跳过并提示，保证渐进迁移期 build 可跑
    const hasSrc = ['src/page.ts', 'src/page.js'].some((e) =>
      fs.existsSync(path.join(PLUGINS_DIR, id, e)),
    );
    if (!hasSrc) console.log(`跳过 ${id}（无 src/page.*，legacy 插件无需构建）`);
    return hasSrc;
  });

  const built = [];
  for (const id of ids) {
    const mf = loadManifest(id);
    validateManifest(mf, id);
    await build({
      root: path.join(PLUGINS_DIR, id),
      configFile: false,
      plugins: cdpPlugin({ dev: false, id }),
      logLevel: 'warn',
    });
    const mjs = fs.readFileSync(path.join(PLUGINS_DIR, id, 'dist', 'page.mjs'), 'utf8');
    fs.writeFileSync(
      path.join(PLUGINS_DIR, id, 'dist', '.build-info.json'),
      JSON.stringify({ id, builtAt: new Date().toISOString(), hash: crypto.createHash('sha256').update(mjs).digest('hex').slice(0, 12) }, null, 2) + '\n',
    );
    built.push(id);
    console.log(`已构建 ${id} → dist/page.mjs (${(mjs.length / 1024).toFixed(1)}KB)`);
  }
  return built;
}
