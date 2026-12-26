import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { PLUGINS_DIR, isInside, listPluginIds, validateManifest } from './lib.js';
import { cdpPlugin } from './vite-plugin.js';

/** 写 dist/.build-info.json（宿主据此判定 src 是否比 dist 新） */
function writeBuildInfo(dir, id) {
  const mjs = fs.readFileSync(path.join(dir, 'dist', 'page.mjs'), 'utf8');
  fs.writeFileSync(
    path.join(dir, 'dist', '.build-info.json'),
    JSON.stringify(
      { id, builtAt: new Date().toISOString(), hash: crypto.createHash('sha256').update(mjs).digest('hex').slice(0, 12) },
      null,
      2,
    ) + '\n',
  );
  return mjs;
}

/**
 * 构建一个插件目录（root = 该目录，产物落 <dir>/dist/）。
 *
 * 目录在 PLUGINS_DIR 之外（用户插件目录）时，@cdp-enhancer/plugin-sdk / @cdp-enhancer/ui
 * 从仓库源码 alias 进去 —— 外部目录没有 node_modules，裸说明符无从解析。
 * 控制台「新建插件」走这里；pnpm plugin:build 对内置目录逐个调的也是它。
 *
 * @returns {Promise<{ id: string, size: number }>} 插件 id 与产物字节数
 */
export async function buildPluginDir(dir, { id } = {}) {
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const pid = id ?? mf.id;
  validateManifest(mf, pid);
  const external = !isInside(dir, PLUGINS_DIR);
  await build({
    root: dir,
    configFile: false,
    plugins: cdpPlugin({ dev: false, id: pid, external }),
    logLevel: 'warn',
  });
  const mjs = writeBuildInfo(dir, pid);
  return { id: pid, size: mjs.length };
}

/** 逐插件构建内置目录（顺序执行，日志可读）；only 指定单个 id */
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
    const r = await buildPluginDir(path.join(PLUGINS_DIR, id), { id });
    built.push(id);
    console.log(`已构建 ${id} → dist/page.mjs (${(r.size / 1024).toFixed(1)}KB)`);
  }
  return built;
}
