import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** apps/desktop/plugins —— 与 plugin-host.js 的 BUILTIN_PLUGINS_DIR 同一目录 */
export const PLUGINS_DIR = path.resolve(
  fileURLToPath(new URL('../../../apps/desktop/plugins', import.meta.url)),
);

/** 有 manifest.json 的插件 id 列表（目录名即 id，与 plugin-host 扫描口径一致） */
export function listPluginIds() {
  return fs
    .readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(PLUGINS_DIR, e.name, 'manifest.json')))
    .map((e) => e.name)
    .sort();
}

export function loadManifest(id) {
  return JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, id, 'manifest.json'), 'utf8'));
}

/** 构建前校验：必需字段 + 入口形态。apiVersion 校验口径与 plugin-host 保持一致。 */
export function validateManifest(mf, id) {
  for (const f of ['id', 'name', 'version']) {
    if (!mf[f]) throw new Error(`${id}: manifest 缺少必需字段 ${f}`);
  }
  if (mf.id !== id) throw new Error(`${id}: manifest.id (${mf.id}) 与目录名不一致`);
  const page = mf.entry?.page;
  if (page && !/^src\/page\.(ts|js)$/.test(page)) {
    throw new Error(`${id}: entry.page 只支持 src/page.ts 或 src/page.js（与宿主 plugin-host 口径一致），当前为 ${page}`);
  }
  return true;
}
