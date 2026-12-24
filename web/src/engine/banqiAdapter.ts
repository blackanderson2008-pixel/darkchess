import {
  BOARD_COLS,
  BOARD_SIZE,
  CELL_EMPTY,
  CELL_FACE_DOWN,
  PIECE_TABLE,
  type AiDifficulty,
  type BanqiWasmModule,
  type DecodedAction,
  type GameSnapshot,
  type GameStatus,
  type MoveRecord,
  type PlayerColorAssignment,
  type Seat,
} from './types';

export function encodeAction(from: number, to: number): number {
  return from * BOARD_SIZE + to;
}

export function decodeAction(action: number): DecodedAction {
  const from = Math.floor(action / BOARD_SIZE);
  const to = action % BOARD_SIZE;
  return { action, from, to, isFlip: from === to };
}

export function squareLabel(index: number): string {
  const row = Math.floor(index / BOARD_COLS);
  const col = index % BOARD_COLS;
  const file = String.fromCharCode(97 + col); // a..h
  const rank = row + 1; // 1..4
  return `${file}${rank}`;
}

export function formatPiece(pieceId: number): string {
  const meta = PIECE_TABLE[pieceId];
  if (!meta) return '?';
  return `${meta.color === 'red' ? '紅' : '黑'}${meta.char}`;
}

/**
 * Deterministic 64-bit seed derivation from (gameSeed, ply).
 * Ensures Host and Guest pass identical BigInt seeds to `banqi` WASM on every turn.
 */
export function deriveTurnSeed(gameSeed: string, ply: number): bigint {
  let h1 = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask64 = 0xffffffffffffffffn;
  const input = `${gameSeed}#ply:${ply}`;
  for (let i = 0; i < input.length; i++) {
    h1 ^= BigInt(input.charCodeAt(i));
    h1 = (h1 * prime) & mask64;
  }
  // SplitMix64 finalizer for strong avalanche even for consecutive plies
  let z = (h1 + 0x9e3779b97f4a7c15n) & mask64;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & mask64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & mask64;
  z = (z ^ (z >> 31n)) & mask64;
  return z === 0n ? 1n : z;
}

/**
 * Deterministic FNV-1a 32-bit hex hash of the 66-element canonical WASM state.
 * Used to verify bit-exact synchronization across MQTT peers after every move.
 */
export function computeStateHash(state: Int16Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < state.length; i++) {
    const val = state[i] & 0xffff;
    hash ^= val & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= (val >> 8) & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function createInitialRawState(): Int16Array {
  const s = new Int16Array(66);
  for (let i = 0; i < BOARD_SIZE; i++) {
    s[i] = CELL_FACE_DOWN;
  }
  s[32] = 0; // side: Seat 0 starts
  s[33] = 0; // no-capture ply counter
  s[34] = 0; // ply
  s[35] = BOARD_SIZE;
  // Standard Taiwan Banqi unflipped pool (indices 36..49 -> piece IDs 1..14)
  const counts = [1, 2, 2, 2, 2, 2, 5];
  for (let i = 0; i < 7; i++) {
    s[36 + i] = counts[i]; // Red 1..7
    s[43 + i] = counts[i]; // Black 8..14
  }
  // Captured counts (50..63) default to 0
  s[64] = -1; // Seat 0 color unassigned
  s[65] = -1; // Seat 1 color unassigned
  return s;
}

export interface StepOutcome {
  snapshot: GameSnapshot;
  record: MoveRecord;
}

/**
 * Adapter around the precompiled `banqi` WASM rule engine.
 * Owns canonical game state, move history (for undo & replay), and rule validation.
 */
export class BanqiEngineAdapter {
  private readonly mod: BanqiWasmModule;
  private readonly noCaptureLimit: number;
  private gameSeed: string;
  private rawState: Int16Array;
  private status: GameStatus = 'ongoing';
  private winnerSeat: Seat | null = null;
  private endReason: GameSnapshot['endReason'] = '';
  private history: MoveRecord[] = [];
  private stateStack: Int16Array[] = [];

  constructor(mod: BanqiWasmModule, gameSeed = 'default-seed') {
    this.mod = mod;
    const spec = mod.VariantSpecWasm.standard();
    try {
      this.noCaptureLimit = spec.noCaptureDrawPlies;
    } finally {
      spec.free();
    }
    this.gameSeed = gameSeed;
    this.rawState = createInitialRawState();
  }

  getGameSeed(): string {
    return this.gameSeed;
  }

  getHistory(): MoveRecord[] {
    return [...this.history];
  }

  getActionHistory(): number[] {
    return this.history.map((m) => m.action);
  }

  reset(gameSeed: string): GameSnapshot {
    this.gameSeed = gameSeed;
    this.rawState = createInitialRawState();
    this.status = 'ongoing';
    this.winnerSeat = null;
    this.endReason = '';
    this.history = [];
    this.stateStack = [];
    return this.getSnapshot();
  }

  /**
   * Load an arbitrary raw 66-element state (primarily for unit testing specific positions).
   */
  loadRawState(rawState: Int16Array, gameSeed = this.gameSeed): GameSnapshot {
    if (rawState.length !== 66) {
      throw new Error(`Invalid raw state length: ${rawState.length}`);
    }
    this.gameSeed = gameSeed;
    this.rawState = new Int16Array(rawState);
    this.status = 'ongoing';
    this.winnerSeat = null;
    this.endReason = '';
    this.history = [];
    this.stateStack = [];
    return this.getSnapshot();
  }

  /**
   * Replay a game from scratch using a shared seed and action list (used for MQTT reconnect sync).
   */
  replayFromActions(gameSeed: string, actions: number[]): GameSnapshot {
    this.reset(gameSeed);
    for (const action of actions) {
      this.applyAction(action);
    }
    return this.getSnapshot();
  }

  getLegalActions(): number[] {
    if (this.status !== 'ongoing') return [];
    const game = this.mod.BanqiGameWasm.fromState(this.rawState);
    try {
      return Array.from(game.legalActions());
    } finally {
      game.free();
    }
  }

  getLegalTargetsFrom(from: number): number[] {
    const legal = this.getLegalActions();
    const targets: number[] = [];
    for (const action of legal) {
      const decoded = decodeAction(action);
      if (decoded.from === from) {
        targets.push(decoded.to);
      }
    }
    return targets;
  }

  isActionLegal(action: number): boolean {
    if (this.status !== 'ongoing') return false;
    return this.getLegalActions().includes(action);
  }

  /**
   * Apply a move or flip validated strictly by the `banqi` WASM engine.
   */
  applyAction(action: number): StepOutcome {
    if (this.status !== 'ongoing') {
      throw new Error('對局已結束，無法繼續落子');
    }

    const legal = this.getLegalActions();
    if (!legal.includes(action)) {
      const { from, to } = decodeAction(action);
      throw new Error(`非法著法：${squareLabel(from)} -> ${squareLabel(to)} (action=${action})`);
    }

    const prevState = new Int16Array(this.rawState);
    const prevSeat = (prevState[32] === 1 ? 1 : 0) as Seat;
    const prevPly = prevState[34];
    const { from, to, isFlip } = decodeAction(action);
    const movedPieceId = !isFlip ? prevState[from] : undefined;
    const targetBefore = !isFlip ? prevState[to] : undefined;
    const capturedPieceId =
      targetBefore && targetBefore >= 1 && targetBefore <= 14 ? targetBefore : undefined;

    const turnSeed = deriveTurnSeed(this.gameSeed, prevPly);

    let nextState: Int16Array;
    let revealedPieceId: number | undefined;
    let isDone = false;
    let isDraw = false;
    let winner = -1;

    if (isFlip) {
      // Deterministic uniform draw from unflippedPool ensures 100% identical flip reveals
      // across both WASM devices and legacy WebView JS fallback devices over MQTT.
      nextState = new Int16Array(prevState);
      let totalUnflipped = 0;
      for (let i = 0; i < 14; i++) totalUnflipped += nextState[36 + i];
      let pick = totalUnflipped > 0 ? Number(turnSeed % BigInt(totalUnflipped)) : 0;
      let chosen = 1;
      for (let i = 0; i < 14; i++) {
        const count = nextState[36 + i];
        if (pick < count) {
          chosen = i + 1;
          break;
        }
        pick -= count;
      }
      revealedPieceId = chosen;
      nextState[from] = chosen;
      nextState[36 + (chosen - 1)] -= 1;
      if (nextState[64] === -1) {
        const c = chosen <= 7 ? 1 : 0;
        nextState[64 + prevSeat] = c;
        nextState[64 + (1 - prevSeat)] = 1 - c;
      }
      nextState[32] = 1 - prevSeat;
      nextState[33] = prevState[33] + 1;
      nextState[34] = prevPly + 1;

      const checkGame = this.mod.BanqiGameWasm.fromState(nextState);
      try {
        const nextLegalLen = checkGame.legalActions().length;
        if (nextLegalLen === 0) {
          isDone = true;
          winner = prevSeat;
        } else if (nextState[33] >= this.noCaptureLimit) {
          isDone = true;
          isDraw = true;
        }
      } finally {
        checkGame.free();
      }
    } else {
      const game = this.mod.BanqiGameWasm.fromState(prevState);
      let stepResult: ReturnType<typeof game.applyStep> | null = null;
      try {
        stepResult = game.applyStep(action, turnSeed);
        nextState = new Int16Array(stepResult.state);
        isDone = stepResult.done;
        isDraw = stepResult.draw;
        winner = stepResult.winner;
      } finally {
        stepResult?.free();
        game.free();
      }
    }

    this.stateStack.push(prevState);
    this.rawState = nextState;

    if (isDone) {
      if (isDraw) {
        this.status = 'draw';
        this.winnerSeat = null;
        this.endReason = 'no_progress';
      } else {
        this.status = 'win';
        this.winnerSeat = (winner === 1 ? 1 : 0) as Seat;
        this.endReason = 'no_moves';
      }
    } else {
      this.status = 'ongoing';
      this.winnerSeat = null;
      this.endReason = '';
    }

    const notation = this.buildNotation({
      from,
      to,
      isFlip,
      revealedPieceId,
      movedPieceId,
      capturedPieceId,
    });

    const record: MoveRecord = {
      ply: prevPly,
      seat: prevSeat,
      action,
      from,
      to,
      isFlip,
      revealedPieceId,
      movedPieceId,
      capturedPieceId,
      notation,
      stateHash: computeStateHash(nextState),
    };
    this.history.push(record);

    return { snapshot: this.getSnapshot(), record };
  }

  /**
   * Undo `steps` plies (for single-player / local pass-and-play).
   */
  undo(steps = 1): GameSnapshot {
    const count = Math.min(steps, this.stateStack.length);
    if (count <= 0) return this.getSnapshot();
    let restored = this.rawState;
    for (let i = 0; i < count; i++) {
      restored = this.stateStack.pop()!;
      this.history.pop();
    }
    this.rawState = restored;
    this.status = 'ongoing';
    this.winnerSeat = null;
    this.endReason = '';
    return this.getSnapshot();
  }

  canUndo(): boolean {
    return this.stateStack.length > 0;
  }

  forceEnd(
    status: 'win' | 'draw',
    winnerSeat: Seat | null,
    reason: 'resign' | 'agreement' | 'disconnect' | 'turn_timeout'
  ): GameSnapshot {
    this.status = status;
    this.winnerSeat = winnerSeat;
    this.endReason = reason;
    return this.getSnapshot();
  }

  /**
   * Compute an AI move using `banqi`'s built-in Minimax + Alpha-Beta + Softmax policy.
   */
  chooseAiAction(difficulty: AiDifficulty, rng: () => number = Math.random): {
    action: number;
    score: number;
  } {
    const legal = this.getLegalActions();
    if (legal.length === 0) {
      throw new Error('無合法著法可供 AI 選擇');
    }

    const config: Record<
      AiDifficulty,
      { depth: number; evalMode: 'static' | 'dynamic'; temperature: number; timeLimitMs: bigint }
    > = {
      easy: { depth: 1, evalMode: 'static', temperature: 3.0, timeLimitMs: 400n },
      medium: { depth: 3, evalMode: 'dynamic', temperature: 0.12, timeLimitMs: 2200n },
      hard: { depth: 3, evalMode: 'dynamic', temperature: 0.03, timeLimitMs: 3200n },
    };

    const { depth, evalMode, temperature, timeLimitMs } = config[difficulty];
    const game = this.mod.BanqiGameWasm.fromState(this.rawState);
    try {
      const scores = game.minimaxScores(depth, evalMode, timeLimitMs, null);

      if (difficulty === 'hard') {
        // Pick among near-best moves within a tiny epsilon for slight natural variety
        let bestScore = -Infinity;
        for (const act of legal) {
          if (scores[act] > bestScore) bestScore = scores[act];
        }
        const topMoves = legal.filter((act) => scores[act] >= bestScore - 0.05);
        const chosen = topMoves[Math.floor(rng() * topMoves.length)] ?? legal[0];
        return { action: chosen, score: scores[chosen] };
      }

      // Mask illegal moves to -Infinity before sampling with softmax
      const legalScores = new Float32Array(legal.length);
      for (let i = 0; i < legal.length; i++) {
        legalScores[i] = scores[legal[i]];
      }
      const probs = this.mod.BanqiGameWasm.softmaxPolicy(legalScores, temperature);
      const r = rng();
      let acc = 0;
      let chosenIdx = legal.length - 1;
      for (let i = 0; i < probs.length; i++) {
        acc += probs[i];
        if (r <= acc) {
          chosenIdx = i;
          break;
        }
      }
      const chosen = legal[chosenIdx] ?? legal[0];
      return { action: chosen, score: scores[chosen] };
    } finally {
      game.free();
    }
  }

  getSnapshot(): GameSnapshot {
    const s = this.rawState;
    const cells = Array.from(s.slice(0, BOARD_SIZE));
    const unflippedPool = Array.from(s.slice(36, 50));
    const capturedCounts = Array.from(s.slice(50, 64));
    const p0 = (s[64] === 0 || s[64] === 1 ? s[64] : -1) as PlayerColorAssignment;
    const p1 = (s[65] === 0 || s[65] === 1 ? s[65] : -1) as PlayerColorAssignment;
    const legalActions = this.getLegalActions();

    return {
      rawState: new Int16Array(s),
      cells,
      turnSeat: (s[32] === 1 ? 1 : 0) as Seat,
      noCapturePlies: s[33],
      noCaptureLimit: this.noCaptureLimit,
      ply: s[34],
      unflippedPool,
      capturedCounts,
      playerColors: [p0, p1],
      legalActions,
      status: this.status,
      winnerSeat: this.winnerSeat,
      endReason: this.endReason,
      stateHash: computeStateHash(s),
      lastMove: this.history.length > 0 ? this.history[this.history.length - 1] : null,
    };
  }

  private buildNotation(params: {
    from: number;
    to: number;
    isFlip: boolean;
    revealedPieceId?: number;
    movedPieceId?: number;
    capturedPieceId?: number;
  }): string {
    const fromLbl = squareLabel(params.from);
    if (params.isFlip) {
      return `${fromLbl} 翻 ${params.revealedPieceId ? formatPiece(params.revealedPieceId) : '?'}`;
    }
    const toLbl = squareLabel(params.to);
    const mover = params.movedPieceId ? PIECE_TABLE[params.movedPieceId]?.char ?? '' : '';
    if (params.capturedPieceId && params.capturedPieceId !== CELL_EMPTY) {
      return `${mover}${fromLbl}×${toLbl} 吃${formatPiece(params.capturedPieceId)}`;
    }
    return `${mover}${fromLbl}-${toLbl}`;
  }
}
