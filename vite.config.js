import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  base: '/static/dist/',
  build: {
    outDir: path.resolve(__dirname, 'static/dist'),
    emptyOutDir: true,
    manifest: true,
    rollupOptions: {
      input: path.resolve(__dirname, 'src/main.js'),
    },
  },
});
