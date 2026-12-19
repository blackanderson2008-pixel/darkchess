import { describe, expect, it } from 'vitest';
import {
  BanqiEngineAdapter,
  computeStateHash,
  createInitialRawState,
  deriveTurnSeed,
  encodeAction,
} from './banqiAdapter';
import { loadBanqiNode } from './nodeLoader';
import { CELL_EMPTY, CELL_FACE_DOWN } from './types';

const banqiMod = loadBanqiNode();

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

describe('BanqiEngineAdapter (Taiwan / TCGA standard rules via npm banqi WASM)', () => {
  it('starts with 32 face-down pieces and 32 legal flip actions', () => {
    const engine = new BanqiEngineAdapter(banqiMod, 'test-seed-1');
    const snap = engine.getSnapshot();
    expect(snap.cells).toHaveLength(32);
    expect(snap.cells.every((c) => c === CELL_FACE_DOWN)).toBe(true);
    expect(snap.legalActions).toHaveLength(32);
    expect(snap.playerColors).toEqual([-1, -1]);
    expect(snap.status).toBe('ongoing');
  });

  it('assigns colors on the first flip and stays 100% deterministic with the same seed', () => {
    const e1 = new BanqiEngineAdapter(banqiMod, 'shared-seed-abc');
    const e2 = new BanqiEngineAdapter(banqiMod, 'shared-seed-abc');

    const r1 = e1.applyAction(encodeAction(5, 5));
    const r2 = e2.applyAction(encodeAction(5, 5));

    expect(r1.record.isFlip).toBe(true);
    expect(r1.record.revealedPieceId).toBe(r2.record.revealedPieceId);
    expect(r1.snapshot.stateHash).toBe(r2.snapshot.stateHash);
    expect(r1.snapshot.playerColors[0]).not.toBe(-1);
    expect(r1.snapshot.playerColors[0] + r1.snapshot.playerColors[1]).toBe(1);
    expect(r1.snapshot.turnSeat).toBe(1);
  });

  it('enforces General cannot capture Soldier, while Soldier captures General', () => {
    const engine = new BanqiEngineAdapter(banqiMod);

    // Red General (1) at 0 vs Black Soldier (14) at 1
    const cells1 = new Array(32).fill(CELL_EMPTY);
    cells1[0] = 1;
    cells1[1] = 14;
    engine.loadRawState(makePosition(cells1, 0, 1, 0));
    expect(engine.isActionLegal(encodeAction(0, 1))).toBe(false);

    // Red Soldier (7) at 0 vs Black General (8) at 1
    const cells2 = new Array(32).fill(CELL_EMPTY);
    cells2[0] = 7;
    cells2[1] = 8;
    engine.loadRawState(makePosition(cells2, 0, 1, 0));
    expect(engine.isActionLegal(encodeAction(0, 1))).toBe(true);

    // Red Soldier (7) at 0 vs Black Cannon (13) at 1 -> Soldier cannot capture Cannon
    const cells3 = new Array(32).fill(CELL_EMPTY);
    cells3[0] = 7;
    cells3[1] = 13;
    engine.loadRawState(makePosition(cells3, 0, 1, 0));
    expect(engine.isActionLegal(encodeAction(0, 1))).toBe(false);
  });

  it('enforces Cannon screen-jump capture and forbids adjacent Cannon capture', () => {
    const engine = new BanqiEngineAdapter(banqiMod);

    // Red Cannon (6) at 0, face-down screen at 1, empty at 2, Black General (8) at 3, Black Soldier (14) at 8 (adjacent vertically)
    const cells = new Array(32).fill(CELL_EMPTY);
    cells[0] = 6;
    cells[1] = CELL_FACE_DOWN;
    cells[3] = 8;
    cells[8] = 14;
    engine.loadRawState(makePosition(cells, 0, 1, 0));

    // Cannot capture adjacent Black Soldier at 8
    expect(engine.isActionLegal(encodeAction(0, 8))).toBe(false);
    // Can jump over exactly one face-down screen at 1 to capture Black General at 3
    expect(engine.isActionLegal(encodeAction(0, 3))).toBe(true);
    // Cannot jump to empty square 2 without capturing
    expect(engine.isActionLegal(encodeAction(0, 2))).toBe(false);
  });

  it('detects win when opponent has no remaining pieces / moves', () => {
    const engine = new BanqiEngineAdapter(banqiMod);
    const cells = new Array(32).fill(CELL_EMPTY);
    cells[0] = 7; // Red Soldier
    cells[1] = 8; // Black General (last black piece)
    engine.loadRawState(makePosition(cells, 0, 1, 0));

    const { snapshot } = engine.applyAction(encodeAction(0, 1));
    expect(snapshot.status).toBe('win');
    expect(snapshot.winnerSeat).toBe(0);
    expect(snapshot.endReason).toBe('no_moves');
  });

  it('detects draw when reaching no-capture ply limit', () => {
    const engine = new BanqiEngineAdapter(banqiMod);
    const cells = new Array(32).fill(CELL_EMPTY);
    cells[0] = 4; // Red Chariot
    cells[31] = 11; // Black Chariot
    engine.loadRawState(makePosition(cells, 0, 1, 0, 59));

    const { snapshot } = engine.applyAction(encodeAction(0, 1));
    expect(snapshot.status).toBe('draw');
    expect(snapshot.winnerSeat).toBeNull();
    expect(snapshot.endReason).toBe('no_progress');
  });

  it('supports undo and deterministic replay from actions', () => {
    const engine = new BanqiEngineAdapter(banqiMod, 'replay-seed-99');
    const s0 = engine.getSnapshot();
    const m1 = engine.applyAction(encodeAction(0, 0));
    const m2 = engine.applyAction(encodeAction(1, 1));
    const actions = engine.getActionHistory();

    const afterUndo = engine.undo(1);
    expect(afterUndo.stateHash).toBe(m1.snapshot.stateHash);
    expect(afterUndo.ply).toBe(1);

    const afterUndoAll = engine.undo(1);
    expect(afterUndoAll.stateHash).toBe(s0.stateHash);

    const engine2 = new BanqiEngineAdapter(banqiMod);
    const replayed = engine2.replayFromActions('replay-seed-99', actions);
    expect(replayed.stateHash).toBe(m2.snapshot.stateHash);
  });

  it('produces valid AI moves across easy/medium/hard difficulties', () => {
    const engine = new BanqiEngineAdapter(banqiMod, 'ai-seed');
    engine.applyAction(encodeAction(12, 12));
    engine.applyAction(encodeAction(13, 13));

    for (const diff of ['easy', 'medium', 'hard'] as const) {
      const choice = engine.chooseAiAction(diff, () => 0.42);
      expect(engine.isActionLegal(choice.action)).toBe(true);
      expect(Number.isFinite(choice.score)).toBe(true);
    }
  });

  it('derives distinct non-zero turn seeds and stable state hashes', () => {
    const s0 = deriveTurnSeed('room-seed', 0);
    const s1 = deriveTurnSeed('room-seed', 1);
    expect(s0).not.toBe(0n);
    expect(s1).not.toBe(0n);
    expect(s0).not.toBe(s1);
    expect(computeStateHash(createInitialRawState())).toMatch(/^[0-9a-f]{8}$/);
  });
});
