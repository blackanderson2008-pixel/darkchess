import { createRequire } from 'node:module';
import type { BanqiWasmModule } from './types';

const require = createRequire(import.meta.url);

/**
 * Loads the Node CJS entry of `banqi` (for Vitest unit tests).
 */
export function loadBanqiNode(): BanqiWasmModule {
  return require('banqi') as BanqiWasmModule;
}
