import type { BanqiEngineAdapter } from '../engine/banqiAdapter';
import type { AiDifficulty } from '../engine/types';
import type { AiWorkerErrorResponse, AiWorkerRequest, AiWorkerResponse } from './aiWorker';

type PendingEntry = {
  resolve: (val: { action: number; score: number }) => void;
  reject: (err: Error) => void;
};

/**
 * Manages asynchronous AI move/hint computation in a Web Worker,
 * with automatic fallback to main-thread WASM if Worker creation fails.
 */
export class AiClient {
  private worker: Worker | null = null;
  private workerFailed = false;
  private nextId = 1;
  private pending = new Map<number, PendingEntry>();
  private fallbackAdapter: BanqiEngineAdapter | null;

  constructor(fallbackAdapter: BanqiEngineAdapter | null = null) {
    this.fallbackAdapter = fallbackAdapter;
  }

  private ensureWorker(): Worker | null {
    if (this.workerFailed) return null;
    if (this.worker) return this.worker;
    if (typeof Worker === 'undefined') {
      this.workerFailed = true;
      return null;
    }
    try {
      const worker = new Worker(new URL('./aiWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<AiWorkerResponse | AiWorkerErrorResponse>) => {
        const msg = event.data;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve({ action: msg.action, score: msg.score });
        } else {
          entry.reject(new Error(msg.error));
        }
      };
      worker.onerror = () => {
        this.workerFailed = true;
        this.worker?.terminate();
        this.worker = null;
        for (const [, entry] of this.pending) {
          entry.reject(new Error('AI Worker error'));
        }
        this.pending.clear();
      };
      this.worker = worker;
      return worker;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  async chooseMove(
    rawState: Int16Array,
    difficulty: AiDifficulty
  ): Promise<{ action: number; score: number }> {
    return this.request('choose', rawState, difficulty);
  }

  async getHint(rawState: Int16Array): Promise<{ action: number; score: number }> {
    return this.request('hint', rawState, 'medium');
  }

  cancelAll(): void {
    for (const [, entry] of this.pending) {
      entry.reject(new Error('CANCELLED'));
    }
    this.pending.clear();
  }

  dispose(): void {
    this.cancelAll();
    this.worker?.terminate();
    this.worker = null;
  }

  private async request(
    type: 'choose' | 'hint',
    rawState: Int16Array,
    difficulty: AiDifficulty
  ): Promise<{ action: number; score: number }> {
    const worker = this.ensureWorker();
    if (!worker) {
      if (!this.fallbackAdapter) {
        throw new Error('AI 引擎尚未就緒');
      }
      // Run on next macrotask so UI updates before computing
      await new Promise((r) => setTimeout(r, 40));
      return this.fallbackAdapter.chooseAiAction(type === 'hint' ? 'medium' : difficulty);
    }

    const id = this.nextId++;
    const payload: AiWorkerRequest = {
      id,
      type,
      rawState: new Int16Array(rawState),
      difficulty,
    };

    try {
      return await new Promise<{ action: number; score: number }>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        worker.postMessage(payload);
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED') {
        throw err;
      }
      if (this.fallbackAdapter) {
        return this.fallbackAdapter.chooseAiAction(type === 'hint' ? 'medium' : difficulty);
      }
      throw err;
    }
  }
}
