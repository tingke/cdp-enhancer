import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** apps/desktop/plugins —— 与 plugin-host.js 的 BUILTIN_PLUGINS_DIR 同一目录 */
export const PLUGINS_DIR = path.resolve(
  fileURLToPath(new URL('../../../apps/desktop/plugins', import.meta.url)),
);

/** packages/ui —— 控制台 / 浮层 / 插件页共用的设计令牌与图标表（源码形式引用） */
export const UI_DIR = path.resolve(fileURLToPath(new URL('../../../packages/ui', import.meta.url)));

/** packages/plugin-sdk 源码目录：构建用户目录里的插件时从这里 alias（外部目录没有 node_modules） */
export const SDK_DIR = path.resolve(fileURLToPath(new URL('../../plugin-sdk/src', import.meta.url)));

/** child 是否在 parent 目录内（不含 parent 本身） */
export function isInside(child, parent) {
  return path.resolve(child).startsWith(path.resolve(parent) + path.sep);
}

/**
 * 生成插件骨架（manifest.json + src/page.ts + src/App.vue）到指定目录。
 * 两个入口共用：CLI `pnpm plugin:new`（内置目录 apps/desktop/plugins）与
 * 控制台「新建插件」（用户目录）。目录已存在直接抛错，不覆盖。
 *
 * @returns {{ dir: string, id: string, name: string }}
 */
export function scaffoldPlugin({ dir, id, name } = {}) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/i.test(id)) {
    throw new Error(`插件 id 不合法: ${id}（形如 com.example.my-plugin）`);
  }
  if (typeof dir !== 'string' || !dir) throw new Error('缺少目标目录');
  if (fs.existsSync(dir)) throw new Error(`已存在: ${dir}`);
  const display = (typeof name === 'string' && name.trim()) || id.split('.').pop().replace(/-/g, ' ');

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    `${JSON.stringify(
      {
        id,
        name: display,
        version: '0.1.0',
        description: 'TODO: 一句话描述这个插件做什么',
        author: '',
        apiVersion: 1,
        requires: { minAppVersion: '0.1.0', capabilities: ['page.dom', 'ui.panel', 'ui.menu'] },
        match: {},
        world: 'isolated',
        scope: 'main',
        feature: { id: 'main', title: display, icon: '✦', order: 100 },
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

  return { dir, id, name: display };
}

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
