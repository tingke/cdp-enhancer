import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      // 完整版 Vue（含运行时模板编译器）经 window.__CDE_VUE__ 暴露给插件 vue-shim 共享；
      // overlay 自身的 App.vue 依旧预编译，alias 只是多打进编译器（约 +40KB）。
      vue: 'vue/dist/vue.esm-bundler.js',
    },
  },
  // lib 模式下 Vite 不会替换 process.env.NODE_ENV，而 Vue 的 esm-bundler 产物会引用它。
  // 不显式定义，注入到页面后就是 ReferenceError: process is not defined。
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
  build: {
    outDir: here('./dist'),
    emptyOutDir: true,
    target: 'chrome100',
    minify: 'esbuild',
    cssCodeSplit: false,
    lib: {
      entry: here('./src/main.js'),
      name: 'CdpEnhancerOverlay',
      formats: ['iife'],
      fileName: () => 'overlay.iife.js',
    },
  },
});
