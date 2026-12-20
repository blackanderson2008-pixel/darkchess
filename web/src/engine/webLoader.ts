import initBanqi, { BanqiGameWasm, VariantSpecWasm } from 'banqi/web';
import { createBanqiJsFallback } from './banqiJsFallback';
import type { BanqiWasmModule } from './types';

let initPromise: Promise<BanqiWasmModule> | null = null;
let usingJsFallback = false;

export function isUsingJsFallback(): boolean {
  return usingJsFallback;
}

/**
 * Lazily initializes the precompiled `banqi/web` WASM engine once per browser/worker context.
 * Automatically falls back to the parity-verified JS implementation on legacy WebViews
 * (e.g. Android 8.1 WebView 69) that lack WebAssembly Multi-Value / Reference Types support.
 */
export function loadBanqiWeb(): Promise<BanqiWasmModule> {
  if (!initPromise) {
    initPromise = initBanqi()
      .then((): BanqiWasmModule => {
        usingJsFallback = false;
        return { BanqiGameWasm, VariantSpecWasm };
      })
      .catch((err) => {
        console.warn('[Banqi] WASM unavailable on this WebView, using parity-verified JS fallback:', err);
        usingJsFallback = true;
        return createBanqiJsFallback();
      });
  }
  return initPromise;
}
