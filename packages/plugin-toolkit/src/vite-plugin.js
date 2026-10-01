import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import vue from '@vitejs/plugin-vue';
import vueDevTools from 'vite-plugin-vue-devtools';
import cssInjectedByJs from 'vite-plugin-css-injected-by-js';
import { PLUGINS_DIR } from './lib.js';

const require = createRequire(import.meta.url);
/** prod 期 vue 外置 shim（dev 期绝不 alias，走 dev server 的开发版 Vue） */
const VUE_SHIM = require.resolve('@cdp-enhancer/plugin-sdk/vue-shim');

/**
 * 生成 CSS 注入函数。vite-plugin-css-injected-by-js@3 会把该函数源码序列化进产物并在运行期
 * 以 injectCodeFunction(css字面量, {styleId|useStrictCSP|attributes}) 调用 —— 闭包变量带不过去，
 * 所以登记键（插件 id）必须在构建期就烤进函数源码（SDK css.ts 的 set(id, css) 同一个 id 位）。
 *
 * CSS 不进 document.head —— 功能面板容器在浮层封闭 Shadow DOM 内，head 样式作用不到。
 * 登记到 window.__cdpCss（形状与 plugin-sdk/src/css.ts 完全一致，谁先初始化都行），
 * mountPage 负责合入 adoptedStyleSheets；登记表变更即样式热更新。
 */
function makeCssInjectFn(id) {
  return new Function(
    'cssCode',
    [
      'var r = window.__cdpCss;',
      'if (!r) {',
      '  var m = new Map(), s = new Set();',
      '  r = window.__cdpCss = {',
      '    set: function (i, c) { m.set(i, c); s.forEach(function (f) { try { f() } catch (e) {} }) },',
      '    entries: function () { return Array.from(m) },',
      '    subscribe: function (f) { s.add(f); return function () { s.delete(f) } },',
      '  };',
      '}',
      `r.set(${JSON.stringify(id)}, cssCode);`,
    ].join('\n'),
  );
}

/**
 * 入口 re-export：loader 通过 mod.mountPage(mod.default, ...) 调用运行时，
 * Rollup 静态分析不到动态属性访问，必须显式出现在入口 exports 里才不会被摇掉。
 */
function entryReexport() {
  return {
    name: 'cdp-plugin-entry-reexport',
    transform(code, id) {
      if (/[\\/]src[\\/]page\.(ts|js)$/.test(id) && !code.includes('__cdp_reexport__')) {
        return {
          code: `${code}\n// __cdp_reexport__（toolkit 注入，勿手改）\nexport { mountPage, remount } from '@cdp-enhancer/plugin-sdk';\n`,
          map: null,
        };
      }
      return null;
    },
  };
}

/**
 * 有 src/page.* 的插件 id（dev server 可实时编译的那些）。
 * 与宿主探活 / 切源口径一致：只有这些插件会被切到 5180 模块源。
 */
function listModulePluginIds() {
  try {
    return fs
      .readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter(
        (e) =>
          e.isDirectory() &&
          ['src/page.ts', 'src/page.js'].some((f) => fs.existsSync(path.join(PLUGINS_DIR, e.name, f))),
      )
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * cdpPlugin({ dev, id })
 *  - dev=false：逐插件构建（root=插件目录），vue → shim，产物 dist/page.mjs
 *  - dev=true ：dev server 配置（端口/CORS/探活/devtools），细节在 dev.mjs 里组合
 *  - id：插件 id，用作 window.__cdpCss 的 CSS 登记键（缺省回落 'plugin'）
 */
export function cdpPlugin({ dev = false, id = 'plugin' } = {}) {
  const plugins = [
    vue(),
    cssInjectedByJs({
      injectCodeFunction: makeCssInjectFn(id),
      topExecutionPriority: true,
      // v3.5+ 实验开关：dev serve 的 style 模块也改写为 injectCodeFunction 注入
      // （否则 dev 走 vite client 的 updateStyle → 样式落宿主 document.head，作用不到浮层封闭 Shadow DOM）；
      // 仅 dev 期开启，build 期保持关闭（插件工厂在 build 时会打实验警告且注册多余的 serve-only 插件）
      dev: { enableDev: dev },
    }),
    entryReexport(),
  ];

  if (dev) {
    plugins.push(
      vueDevTools({ appendTo: /src[\\/]page\.(ts|js)$/ }),
      {
        name: 'cdp-plugin-dev',
        config() {
          return {
            server: {
              port: 5180,
              strictPort: true,
              host: '127.0.0.1',
              cors: { origin: '*' },
              // 只放行插件目录：默认 /@fs 可读整个工作区（workspace root），收紧到 PLUGINS_DIR
              fs: { allow: [PLUGINS_DIR] },
            },
          };
        },
        // 宿主探活端点：plugin-host #probeDev() 每轮 load/reload 都会来问
        configureServer(server) {
          server.middlewares.use('/__cdp-plugin-dev', (_req, res) => {
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(JSON.stringify({ ok: true, plugins: listModulePluginIds() }));
          });
        },
      },
    );
    return plugins;
  }

  plugins.push({
    name: 'cdp-plugin-build',
    config(config) {
      // build() 由 toolkit 以 root=插件目录 调起，入口相对该 root 解析；
      // 不能依赖 process.cwd() —— CLI 从仓库根运行时它指向仓库根。
      const root = config.root || process.cwd();
      const entry = fs.existsSync(path.join(root, 'src/page.ts')) ? 'src/page.ts' : 'src/page.js';
      return {
        resolve: { alias: { vue: VUE_SHIM } },
        build: {
          outDir: 'dist',
          emptyOutDir: true,
          target: 'chrome100',
          minify: 'esbuild',
          assetsInlineLimit: 0,
          rollupOptions: {
            input: path.resolve(root, entry),
            // vite 对 app 构建默认 preserveEntrySignatures:false，会把入口 exports 整体摇掉
            // （loader 是在产物外用 mod.mountPage 动态取的，bundle 内无消费者）。
            // 必须显式收紧为 strict，default/mountPage/remount 才能稳定出现在产物导出里。
            preserveEntrySignatures: 'strict',
            output: { format: 'es', entryFileNames: 'page.mjs' },
          },
        },
      };
    },
  });
  return plugins;
}
