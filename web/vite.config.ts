import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  optimizeDeps: {
    exclude: ['banqi'],
  },
  worker: {
    format: 'iife',
  },
  build: {
    target: 'chrome69',
  },
});
