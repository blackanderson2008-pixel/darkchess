import initBanqi, { BanqiGameWasm, VariantSpecWasm } from 'banqi/web';
import type { BanqiWasmModule } from './types';

let initPromise: Promise<BanqiWasmModule> | null = null;

/**
 * Lazily initializes the precompiled `banqi/web` WASM engine once per browser/worker context.
 */
export function loadBanqiWeb(): Promise<BanqiWasmModule> {
  if (!initPromise) {
    initPromise = initBanqi().then(() => ({
      BanqiGameWasm,
      VariantSpecWasm,
    }));
  }
  return initPromise;
}
