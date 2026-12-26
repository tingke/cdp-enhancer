/**
 * plugin:new -- <id> [显示名]：生成 TS SFC 插件骨架（到内置目录 apps/desktop/plugins）。
 * 与旧 scripts/new-plugin.js 的差别：走构建链路（definePage + script setup），
 * dev 用 pnpm plugin:dev，发布用 pnpm plugin:build。
 *
 * 骨架本体在 lib.js 的 scaffoldPlugin()：控制台「新建插件」（用户目录）与这里共用同一份模板。
 */
import path from 'node:path';
import { PLUGINS_DIR, scaffoldPlugin } from './lib.js';

const [rawId, displayName] = process.argv.slice(2);
if (!rawId || !/^[a-z0-9][a-z0-9.-]*$/i.test(rawId)) {
  console.error('用法: pnpm plugin:new -- <plugin-id> [显示名]   （id 形如 com.example.my-plugin）');
  process.exit(1);
}

try {
  const { dir } = scaffoldPlugin({ dir: path.join(PLUGINS_DIR, rawId), id: rawId, name: displayName });
  console.log(`✅ 插件骨架已生成: ${path.relative(process.cwd(), dir) || dir}`);
  console.log('   开发：pnpm plugin:dev（真机 HMR + vue-devtools）');
  console.log('   构建：pnpm plugin:build（产出 dist/page.mjs，提交仓库）');
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
