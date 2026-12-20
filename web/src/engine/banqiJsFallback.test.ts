import { describe, expect, it } from 'vitest';
import { BanqiEngineAdapter, encodeAction } from './banqiAdapter';
import { createBanqiJsFallback } from './banqiJsFallback';
import { loadBanqiNode } from './nodeLoader';
import { CELL_EMPTY, CELL_FACE_DOWN } from './types';

const wasmMod = loadBanqiNode();
const jsMod = createBanqiJsFallback();

function makePosition(
  cells: number[],
  side: 0 | 1 = 0,
  p0Color: 0 | 1 = 1,
  p1Color: 0 | 1 = 0,
  noCap = 0
): Int16Array {
  const s = new Int16Array(66);
  for (let i = 0; i < 32; i++) s[i] = cells[i] ?? CELL_EMPTY;
  s[32] = side;
  s[33] = noCap;
  s[34] = 2;
  s[35] = 32;
  s[64] = p0Color;
  s[65] = p1Color;
  return s;
}

describe('Cross-Engine Parity: BanqiJsFallback vs npm banqi WASM', () => {
  it('matches WASM legalActions 100% across the entire 7x7 adjacent capture matrix', () => {
    const wasmEngine = new BanqiEngineAdapter(wasmMod);
    const jsEngine = new BanqiEngineAdapter(jsMod);

    for (let a = 1; a <= 7; a++) {
      for (let d = 8; d <= 14; d++) {
        const cells = new Array(32).fill(CELL_EMPTY);
        cells[0] = a;
        cells[1] = d;
        const pos = makePosition(cells, 0, 1, 0);
        wasmEngine.loadRawState(pos);
        jsEngine.loadRawState(pos);

        const wLegal = wasmEngine.getLegalActions().sort((x, y) => x - y);
        const jLegal = jsEngine.getLegalActions().sort((x, y) => x - y);
        expect(jLegal).toEqual(wLegal);
      }
    }
  });

  it('matches WASM legalActions 100% for Cannon jump over face-up, face-down, friendly and enemy screens', () => {
    const wasmEngine = new BanqiEngineAdapter(wasmMod);
    const jsEngine = new BanqiEngineAdapter(jsMod);

    const cells = new Array(32).fill(CELL_EMPTY);
    cells[9] = 6; // Red Cannon at (1,1)
    cells[10] = CELL_FACE_DOWN; // Screen right
    cells[12] = 8; // Target right (Black General)
    cells[13] = 14; // Behind target (should NOT be capturable)
    cells[1] = 7; // Friendly screen up
    cells[17] = 11; // Adjacent enemy down (Cannon cannot capture adjacent)
    cells[25] = 10; // Target down behind enemy screen at 17!

    const pos = makePosition(cells, 0, 1, 0);
    wasmEngine.loadRawState(pos);
    jsEngine.loadRawState(pos);

    expect(jsEngine.getLegalActions().sort((x, y) => x - y)).toEqual(
      wasmEngine.getLegalActions().sort((x, y) => x - y)
    );
    expect(jsEngine.isActionLegal(encodeAction(9, 12))).toBe(true);
    expect(jsEngine.isActionLegal(encodeAction(9, 13))).toBe(false);
    expect(jsEngine.isActionLegal(encodeAction(9, 17))).toBe(false);
    expect(jsEngine.isActionLegal(encodeAction(9, 25))).toBe(true);
  });

  it('stays bit-for-bit stateHash synchronized with WASM over a 30-ply mixed flip/move/capture game', () => {
    const wasmEngine = new BanqiEngineAdapter(wasmMod, 'cross-device-mqtt-seed');
    const jsEngine = new BanqiEngineAdapter(jsMod, 'cross-device-mqtt-seed');

    for (let ply = 0; ply < 30; ply++) {
      const wSnap = wasmEngine.getSnapshot();
      const jSnap = jsEngine.getSnapshot();
      expect(jSnap.stateHash).toBe(wSnap.stateHash);
      expect(jSnap.status).toBe(wSnap.status);
      expect(jSnap.legalActions.slice().sort((a, b) => a - b)).toEqual(
        wSnap.legalActions.slice().sort((a, b) => a - b)
      );
      if (wSnap.status !== 'ongoing') break;

      // Deterministically pick a legal move (preferring non-flips when available to stress moves & captures)
      const nonFlips = wSnap.legalActions.filter((a) => Math.floor(a / 32) !== a % 32);
      const pool = nonFlips.length > 0 ? nonFlips : wSnap.legalActions;
      const action = pool[(ply * 7 + 3) % pool.length];

      const wOut = wasmEngine.applyAction(action);
      const jOut = jsEngine.applyAction(action);
      expect(jOut.snapshot.stateHash).toBe(wOut.snapshot.stateHash);
      expect(jOut.record.notation).toBe(wOut.record.notation);
    }
  });

  it('chooses legal AI moves in JS fallback mode across all difficulties', () => {
    const jsEngine = new BanqiEngineAdapter(jsMod, 'fallback-ai-test');
    jsEngine.applyAction(encodeAction(0, 0));
    jsEngine.applyAction(encodeAction(1, 1));
    for (const diff of ['easy', 'medium', 'hard'] as const) {
      const choice = jsEngine.chooseAiAction(diff, () => 0.3);
      expect(jsEngine.isActionLegal(choice.action)).toBe(true);
    }
  });
});
