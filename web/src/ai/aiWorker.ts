if (typeof globalThis === 'undefined') {
  (self as unknown as { globalThis: unknown }).globalThis = self;
}
if (typeof queueMicrotask === 'undefined') {
  (self as unknown as { queueMicrotask: (cb: () => void) => void }).queueMicrotask = (cb) => {
    Promise.resolve().then(cb);
  };
}

import { BanqiEngineAdapter } from '../engine/banqiAdapter';
import type { AiDifficulty } from '../engine/types';
import { loadBanqiWeb } from '../engine/webLoader';

export interface AiWorkerRequest {
  id: number;
  type: 'choose' | 'hint';
  rawState: Int16Array;
  difficulty: AiDifficulty;
}

export interface AiWorkerResponse {
  id: number;
  ok: true;
  action: number;
  score: number;
}

export interface AiWorkerErrorResponse {
  id: number;
  ok: false;
  error: string;
}

let adapterPromise: Promise<BanqiEngineAdapter> | null = null;

function getAdapter(): Promise<BanqiEngineAdapter> {
  if (!adapterPromise) {
    adapterPromise = loadBanqiWeb().then((mod) => new BanqiEngineAdapter(mod));
  }
  return adapterPromise;
}

self.onmessage = async (event: MessageEvent<AiWorkerRequest>) => {
  const req = event.data;
  try {
    const adapter = await getAdapter();
    adapter.loadRawState(req.rawState);
    const diff: AiDifficulty = req.type === 'hint' ? 'medium' : req.difficulty;
    const result = adapter.chooseAiAction(diff);
    const res: AiWorkerResponse = {
      id: req.id,
      ok: true,
      action: result.action,
      score: result.score,
    };
    self.postMessage(res);
  } catch (err) {
    const res: AiWorkerErrorResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(res);
  }
};
