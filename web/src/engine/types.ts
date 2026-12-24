/**
 * Core types for the Banqi (Taiwan / TCGA standard Chinese Dark Chess) rule adapter.
 * All rule evaluation is delegated to the `banqi` WASM engine — no custom rules defined here.
 */

export const BOARD_ROWS = 4;
export const BOARD_COLS = 8;
export const BOARD_SIZE = 32;

export const CELL_EMPTY = 0;
export const CELL_FACE_DOWN = 15;

/** Player seat: 0 = First Mover (先手), 1 = Second Mover (後手) */
export type Seat = 0 | 1;

/**
 * Piece color code used internally by `banqi` WASM:
 * - 1 = Red (pieces 1..7: 帥仕相俥傌炮兵)
 * - 0 = Black (pieces 8..14: 將士象車馬包卒)
 * - -1 = Unassigned (before the first flip)
 */
export type PieceColorCode = 0 | 1;
export type PlayerColorAssignment = PieceColorCode | -1;

export type PieceRole =
  | 'general'
  | 'advisor'
  | 'elephant'
  | 'chariot'
  | 'horse'
  | 'cannon'
  | 'soldier';

export interface PieceMeta {
  id: number; // 1..14
  color: 'red' | 'black';
  colorCode: PieceColorCode;
  role: PieceRole;
  char: string;
  rank: number; // 7 (highest) down to 1 (lowest)
}

export const PIECE_TABLE: Record<number, PieceMeta> = {
  1: { id: 1, color: 'red', colorCode: 1, role: 'general', char: '帥', rank: 7 },
  2: { id: 2, color: 'red', colorCode: 1, role: 'advisor', char: '仕', rank: 6 },
  3: { id: 3, color: 'red', colorCode: 1, role: 'elephant', char: '相', rank: 5 },
  4: { id: 4, color: 'red', colorCode: 1, role: 'chariot', char: '俥', rank: 4 },
  5: { id: 5, color: 'red', colorCode: 1, role: 'horse', char: '傌', rank: 3 },
  6: { id: 6, color: 'red', colorCode: 1, role: 'cannon', char: '炮', rank: 2 },
  7: { id: 7, color: 'red', colorCode: 1, role: 'soldier', char: '兵', rank: 1 },
  8: { id: 8, color: 'black', colorCode: 0, role: 'general', char: '將', rank: 7 },
  9: { id: 9, color: 'black', colorCode: 0, role: 'advisor', char: '士', rank: 6 },
  10: { id: 10, color: 'black', colorCode: 0, role: 'elephant', char: '象', rank: 5 },
  11: { id: 11, color: 'black', colorCode: 0, role: 'chariot', char: '車', rank: 4 },
  12: { id: 12, color: 'black', colorCode: 0, role: 'horse', char: '馬', rank: 3 },
  13: { id: 13, color: 'black', colorCode: 0, role: 'cannon', char: '包', rank: 2 },
  14: { id: 14, color: 'black', colorCode: 0, role: 'soldier', char: '卒', rank: 1 },
};

export interface DecodedAction {
  action: number;
  from: number;
  to: number;
  isFlip: boolean;
}

export interface MoveRecord {
  ply: number;
  seat: Seat;
  action: number;
  from: number;
  to: number;
  isFlip: boolean;
  revealedPieceId?: number;
  movedPieceId?: number;
  capturedPieceId?: number;
  notation: string;
  stateHash: string;
}

export type GameStatus = 'ongoing' | 'win' | 'draw';

export interface GameSnapshot {
  rawState: Int16Array;
  cells: number[]; // length 32: 0=empty, 1..14=revealed piece, 15=face-down
  turnSeat: Seat; // 0 or 1
  noCapturePlies: number;
  noCaptureLimit: number;
  ply: number;
  unflippedPool: number[]; // length 14 (piece id = index + 1)
  capturedCounts: number[]; // length 14 (piece id = index + 1)
  playerColors: [PlayerColorAssignment, PlayerColorAssignment];
  legalActions: number[];
  status: GameStatus;
  winnerSeat: Seat | null;
  endReason: '' | 'no_moves' | 'no_progress' | 'resign' | 'agreement' | 'disconnect' | 'turn_timeout';
  stateHash: string;
  lastMove: MoveRecord | null;
}

export type AiDifficulty = 'easy' | 'medium' | 'hard';

/** Minimal interface matching both `banqi` (node) and `banqi/web` (browser/worker) modules */
export interface BanqiWasmModule {
  BanqiGameWasm: {
    makeTest(seed: bigint, revealCount: number): BanqiGameWasmInstance;
    fromState(state: Int16Array): BanqiGameWasmInstance;
    softmaxPolicy(scores: Float32Array, temperature: number): Float32Array;
  };
  VariantSpecWasm: {
    standard(): {
      noCaptureDrawPlies: number;
      boardHeight: number;
      boardWidth: number;
      boardSize: number;
      free(): void;
    };
  };
}

export interface BanqiGameWasmInstance {
  state(): Int16Array;
  legalActions(): Int32Array;
  applyStep(
    action: number,
    seed: bigint
  ): {
    done: boolean;
    draw: boolean;
    reward: number;
    state: Int16Array;
    winner: number;
    free(): void;
  };
  minimaxScores(
    depth: number,
    evalMode: string,
    timeLimitMs?: bigint | null,
    actionMask?: Uint32Array | null
  ): Float32Array;
  free(): void;
}
