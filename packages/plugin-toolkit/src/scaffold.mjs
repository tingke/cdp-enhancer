/**
 * plugin:new -- <id> [显示名]：生成 TS SFC 插件骨架。
 * 与旧 scripts/new-plugin.js 的差别：走构建链路（definePage + script setup），
 * dev 用 pnpm plugin:dev，发布用 pnpm plugin:build。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PLUGINS_DIR } from './lib.js';

const [rawId, displayName] = process.argv.slice(2);
if (!rawId || !/^[a-z0-9][a-z0-9.-]*$/i.test(rawId)) {
  console.error('用法: pnpm plugin:new -- <plugin-id> [显示名]   （id 形如 com.example.my-plugin）');
  process.exit(1);
}
const dir = path.join(PLUGINS_DIR, rawId);
if (fs.existsSync(dir)) {
  console.error(`已存在: ${dir}`);
  process.exit(1);
}
const name = displayName ?? rawId.split('.').pop().replace(/-/g, ' ');
fs.mkdirSync(path.join(dir, 'src'), { recursive: true });

fs.writeFileSync(
  path.join(dir, 'manifest.json'),
  `${JSON.stringify(
    {
      id: rawId,
      name,
      version: '0.1.0',
      description: 'TODO: 一句话描述这个插件做什么',
      author: '',
      apiVersion: 1,
      requires: { minAppVersion: '0.1.0', capabilities: ['page.dom', 'ui.panel', 'ui.menu'] },
      match: {},
      world: 'isolated',
      scope: 'main',
      feature: { id: 'main', title: name, icon: '✦', order: 100 },
      entry: { page: 'src/page.ts' },
    },
    null,
    2,
  )}\n`,
);

fs.writeFileSync(
  path.join(dir, 'src', 'page.ts'),
  `import { definePage, remount } from '@cdp-enhancer/plugin-sdk';
import App from './App.vue';

export default definePage({
  // feature 也可省略（用 manifest.feature）
  component: App,
});

if (import.meta.hot) {
  import.meta.hot.accept((m) => {
    if (m) remount(m.default);
  });
}
`,
);

fs.writeFileSync(
  path.join(dir, 'src', 'App.vue'),
  `<script setup lang="ts">
import { ref } from 'vue';
import { useApi } from '@cdp-enhancer/plugin-sdk';

const api = useApi();
const count = ref(0);

function ping() {
  count.value += 1;
  api.ui.toast?.('插件已加载：' + count.value, 1600);
}
</script>

<template>
  <div class="demo-root">
    <p class="demo-hint">改我试试：保存后在目标应用内即时热更新（pnpm plugin:dev）。</p>
    <button type="button" class="demo-btn" @click="ping">点我</button>
  </div>
</template>

<style scoped>
.demo-root {
  font-size: 12px;
}
.demo-hint {
  font-size: 11px;
  color: #94a3b8;
  margin-bottom: 8px;
}
.demo-btn {
  display: block;
  width: 100%;
  padding: 6px 8px;
  border-radius: 7px;
  cursor: pointer;
  font-size: 11px;
  border: none;
  color: #fff;
  background: linear-gradient(135deg, #c084fc, #7c3aed);
}
</style>
`,
);

console.log(`✅ 插件骨架已生成: apps/desktop/plugins/${rawId}/`);
console.log('   开发：pnpm plugin:dev（真机 HMR + vue-devtools）');
console.log('   构建：pnpm plugin:build（产出 dist/page.mjs，提交仓库）');
