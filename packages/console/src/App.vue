<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useStore } from './store.js';

const store = useStore();
const tab = ref('apps');
const keyword = ref('');

const tabs = [
  { id: 'apps', label: '应用' },
  { id: 'plugins', label: '插件' },
  { id: 'logs', label: '日志' },
];

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  return store.apps.filter(
    (a) =>
      !kw ||
      a.name.toLowerCase().includes(kw) ||
      (a.bundleId ?? '').toLowerCase().includes(kw) ||
      (a.electron ?? '').toString().includes(kw),
  );
});

function gradeClass(g) {
  return { A: 'a', B: 'b', C: 'c' }[g] ?? 'c';
}

async function enhance(app) {
  const ok = await window.cde.confirmDanger(
    `以增强模式打开 ${app.name}`,
    app.browser
      ? `${app.name} 将被优雅退出并以调试参数重新打开。\n\n注意：这是浏览器，重启后会带着你的全部登录态、扩展与已打开的标签页；调试端口没有任何鉴权，本机任意进程都能接管这个实例。`
      : `${app.name} 将被优雅退出并以调试参数重新打开。`,
  );
  if (!ok) return;
  store.busy = app.id;
  await store.enhance(app.id);
  store.busy = null;
}

async function restore(app) {
  store.busy = app.id;
  await store.restore(app.id);
  store.busy = null;
}

const dragStyle = { WebkitAppRegion: 'drag' };
const noDrag = { WebkitAppRegion: 'no-drag' };

onMounted(() => {
  store.start();
});
onBeforeUnmount(() => store.stop());
</script>

<template>
  <div class="shell">
    <header class="titlebar" :style="dragStyle">
      <span class="dot" :class="store.connected ? 'on' : 'off'"></span>
      <span class="brand">CDP Enhancer</span>
      <span class="ver mono">v{{ store.status.version ?? '…' }}</span>
      <span class="spacer"></span>
      <span class="ctrl mono" :style="noDrag">会话 {{ store.sessions.length }}</span>
    </header>

    <nav class="tabs" :style="noDrag">
      <button
        v-for="t in tabs"
        :key="t.id"
        class="tab"
        :class="{ active: tab === t.id }"
        @click="tab = t.id"
      >
        {{ t.label }}
        <span v-if="t.id === 'plugins' && store.pluginCount" class="pill">{{ store.pluginCount }}</span>
      </button>
      <span class="spacer"></span>
      <input v-model="keyword" class="search" placeholder="按名称 / bundleId 过滤…" />
      <button class="ghost" @click="store.scan">重新扫描</button>
    </nav>

    <main class="content">
      <!-- 应用列表 -->
      <section v-show="tab === 'apps'" class="pane">
        <!-- 上次崩溃遗留：注入已摘掉，但进程仍带着调试端口在跑 -->
        <div v-if="store.orphans.length" class="orphanbox">
          <div class="orphanhd">
            <strong>上次未正常退出</strong>
            <span class="reason">注入已自动清理，但这些应用仍在增强模式下运行（调试端口敞着）</span>
          </div>
          <div v-for="o in store.orphans" :key="o.appId" class="orphanrow">
            <span class="name">{{ o.name }}</span>
            <span class="tag mono">端口 {{ o.port }}</span>
            <span class="reason">{{ o.note }}</span>
            <button class="ghost" :disabled="store.busy === o.appId" @click="restore({ id: o.appId })">
              还原为普通模式
            </button>
          </div>
        </div>

        <!-- 分级图例。A/B/C 是扫描结论，不解释的话没人知道字母是什么意思 -->
        <div class="legend">
          <span class="lgi" title="已开启调试端口：当前就能附着，不需要重启">
            <b class="grade b">B</b>
            <span>已开调试端口 · 可零重启直连</span>
          </span>
          <span class="lgi" title="Chromium 内核，注入前需要以增强模式重启一次">
            <b class="grade a">A</b>
            <span>可增强 · 需以增强模式重启</span>
          </span>
          <span class="lgi" title="无独立渲染进程、系统组件，或本工具自身，无法注入">
            <b class="grade c">C</b>
            <span>不支持 · 无独立渲染进程 / 系统组件 / 本工具自身</span>
          </span>
        </div>

        <div v-if="store.loading" class="empty">扫描中…</div>
        <div v-else class="list">
          <div v-for="a in filtered" :key="a.id" class="app" :class="{ self: a.isSelf }">
            <div class="grade" :class="gradeClass(a.grade)" :title="`${a.grade} · ${a.reason ?? ''}`">
              {{ a.grade }}
            </div>
            <div class="info">
              <div class="line1">
                <span class="name" :title="a.path">{{ a.name }}</span>
                <span v-if="a.electron" class="tag">Electron {{ a.electron }}</span>
                <span v-else-if="a.kernel === 'chromium'" class="tag">Chromium {{ a.chromium }}</span>
                <span v-else-if="a.kernel === 'cef'" class="tag">CEF {{ a.chromium }}</span>
                <span v-else-if="a.kernel === 'nwjs'" class="tag">NW.js</span>
                <span v-if="a.running" class="tag live">运行中</span>
                <span v-if="a.debugPort" class="tag debug">调试端口 {{ a.debugPort }}</span>
                <span v-if="a.browser" class="tag warn">浏览器</span>
              </div>
              <div class="reason">{{ a.reason }}</div>
            </div>
            <div class="ops" :style="noDrag">
              <span v-if="a.isSelf" class="selftag">自身</span>
              <button v-else-if="a.grade !== 'C'" :disabled="store.busy === a.id" @click="enhance(a)">
                {{ store.busy === a.id ? '处理中…' : '以增强模式打开' }}
              </button>
              <button
                v-if="store.enhanced(a.id) || store.orphan(a.id)"
                class="ghost"
                :disabled="store.busy === a.id"
                @click="restore(a)"
              >
                还原
              </button>
            </div>
          </div>
          <div v-if="!filtered.length" class="empty">没有匹配的应用</div>
        </div>
      </section>

      <!-- 插件 -->
      <section v-show="tab === 'plugins'" class="pane">
        <div class="list">
          <div class="pluginbar">
            <span class="mono">
              共 {{ store.plugins.length }} 个 · 启用 {{ store.pluginCount }} · 停用
              {{ store.plugins.length - store.pluginCount }}
            </span>
            <span class="spacer"></span>
            <button v-if="store.pluginTrash" class="ghost" @click="store.revealTrash()">
              打开回收站
            </button>
          </div>

          <div
            v-for="p in store.plugins"
            :key="p.id"
            class="app"
            :class="{ off: !p.enabled }"
          >
            <div class="grade" :class="p.enabled ? 'b' : 'c'" title="插件（Plugin）">P</div>
            <div class="info">
              <div class="line1">
                <span class="name" :title="p.dir">{{ p.name }}</span>
                <span class="tag mono">v{{ p.version }}</span>
                <span v-if="p.hasPage" class="tag">page</span>
                <span v-if="p.hasMain" class="tag">main</span>
                <span v-if="p.world === 'main'" class="tag danger">主世界</span>
                <span v-if="p.source === 'builtin'" class="tag">内置</span>
                <span v-if="!p.enabled" class="tag warn">已停用</span>
              </div>
              <div class="reason">{{ p.description || '（无描述）' }}</div>
              <div class="reason mono">
                caps: {{ p.caps.join(', ') || '（无）' }}
                <template v-if="p.match && Object.keys(p.match).length">
                  · 仅注入 {{ Object.entries(p.match).map(([k, v]) => `${k}=${v}`).join(', ') }}
                </template>
                <!-- module 徽标：dev=从 5180 dev server 加载 / stale=src 比 dist 新 / built=预构建产物 -->
                <span
                  v-if="p.module"
                  class="badge"
                  :class="{ 'is-dev': p.module === 'dev', 'is-stale': p.module === 'stale' }"
                  :title="p.module === 'dev' ? '开发模式：从 dev server 加载（HMR）' : p.module === 'stale' ? 'src 比 dist 新，建议 pnpm plugin:build' : '预构建产物'"
                >
                  {{ p.module === 'dev' ? 'DEV' : p.module === 'stale' ? 'STALE' : 'BUILT' }}
                </span>
              </div>
            </div>
            <div class="ops">
              <button
                :disabled="store.pluginBusy === p.id"
                @click="store.setPluginEnabled(p, !p.enabled)"
              >
                {{ store.pluginBusy === p.id ? '处理中…' : p.enabled ? '停用' : '启用' }}
              </button>
              <button class="ghost" @click="store.reveal(p.dir)">打开目录</button>
              <button
                class="ghost danger"
                :disabled="store.pluginBusy === p.id"
                @click="store.removePlugin(p)"
              >
                删除
              </button>
            </div>
          </div>
          <div v-if="store.pluginErrors.length" class="errbox">
            <div v-for="e in store.pluginErrors" :key="e">⚠️ {{ e }}</div>
          </div>
          <div v-if="!store.plugins.length" class="empty">
            还没有插件。运行 <code>pnpm run plugin:new -- com.example.my-plugin</code> 生成骨架。
          </div>
        </div>
      </section>

      <!-- 日志 -->
      <section v-show="tab === 'logs'" class="pane">
        <div class="logs mono">
          <div v-for="(l, i) in store.logs" :key="i" class="log" :class="l.level">
            <span class="t">{{ l.at }}</span>
            <span class="lv">{{ l.level.toUpperCase().padEnd(5) }}</span>
            <span class="sc">[{{ l.scope }}]</span>
            <span class="tx">{{ l.text }}</span>
          </div>
          <div v-if="!store.logs.length" class="empty">暂无日志</div>
        </div>
      </section>
    </main>

    <footer class="statusbar mono">
      <span>控制面 {{ store.status.control?.origin ?? '—' }}</span>
      <span class="spacer"></span>
      <span v-for="s in store.sessions" :key="s.appId" class="session">
        {{ s.name }} · {{ s.targets.length }} 页 · 端口 {{ s.port }}
      </span>
    </footer>
  </div>
</template>
