import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [vue()],
  base: './',
  build: {
    outDir: here('./dist'),
    emptyOutDir: true,
    target: 'chrome120',
  },
});
