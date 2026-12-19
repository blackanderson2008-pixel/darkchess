import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  optimizeDeps: {
    exclude: ['banqi'],
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
  },
});
