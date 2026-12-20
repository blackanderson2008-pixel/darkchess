import {
  BOARD_COLS,
  BOARD_ROWS,
  BOARD_SIZE,
  CELL_EMPTY,
  CELL_FACE_DOWN,
  type BanqiGameWasmInstance,
  type BanqiWasmModule,
} from './types';

const NO_CAPTURE_DRAW_PLIES = 60;
const DIRS: readonly [number, number][] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

// Piece base values for fallback alpha-beta AI (帥仕相俥傌炮兵)
const PIECE_VALUES = [0, 32, 18, 13, 10, 7, 17, 4.5];

function pieceColorCode(pieceId: number): 0 | 1 {
  return pieceId <= 7 ? 1 : 0;
}

function pieceRankIndex(pieceId: number): number {
  // 1..7 (1=General, 2=Advisor, 3=Elephant, 4=Chariot, 5=Horse, 6=Cannon, 7=Soldier)
  return pieceId <= 7 ? pieceId : pieceId - 7;
}

function isSquareAttackedBy(
  state: Int16Array,
  targetIdx: number,
  attackerColor: 0 | 1
): boolean {
  const target = state[targetIdx];
  if (target < 1 || target > 14) return false;
  const r = Math.floor(targetIdx / BOARD_COLS);
  const c = targetIdx % BOARD_COLS;

  // Adjacent attackers (non-cannon)
  for (const [dr, dc] of DIRS) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr < 0 || nr >= BOARD_ROWS || nc < 0 || nc >= BOARD_COLS) continue;
    const p = state[nr * BOARD_COLS + nc];
    if (p >= 1 && p <= 14 && pieceColorCode(p) === attackerColor && canAdjacentCapture(p, target)) {
      return true;
    }
  }

  // Cannon attackers along row/col (exactly one screen between cannon and target)
  for (const [dr, dc] of DIRS) {
    let nr = r + dr;
    let nc = c + dc;
    let screenFound = false;
    while (nr >= 0 && nr < BOARD_ROWS && nc >= 0 && nc < BOARD_COLS) {
      const p = state[nr * BOARD_COLS + nc];
      if (p !== CELL_EMPTY) {
        if (!screenFound) {
          screenFound = true;
        } else {
          if (p >= 1 && p <= 14 && pieceColorCode(p) === attackerColor && pieceRankIndex(p) === 6) {
            return true;
          }
          break;
        }
      }
      nr += dr;
      nc += dc;
    }
  }

  return false;
}

function countRemainingByColorAndRank(state: Int16Array, color: 0 | 1): number[] {
  const counts = [0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < BOARD_SIZE; i++) {
    const cell = state[i];
    if (cell >= 1 && cell <= 14 && pieceColorCode(cell) === color) {
      counts[pieceRankIndex(cell)]++;
    }
  }
  for (let i = 0; i < 14; i++) {
    const pid = i + 1;
    if (pieceColorCode(pid) === color) {
      counts[pieceRankIndex(pid)] += state[36 + i];
    }
  }
  return counts;
}

function predatorCount(rank: number, enemyCounts: number[]): number {
  let preds = 0;
  for (let e = 1; e <= 7; e++) {
    if (enemyCounts[e] <= 0 || e === 6) continue;
    // Mirror canAdjacentCapture
    if (e === 7) {
      if (rank === 1 || rank === 7) preds += enemyCounts[e];
    } else if (!(e === 1 && rank === 7) && e <= rank) {
      preds += enemyCounts[e];
    }
  }
  return preds;
}

function dynamicPieceValue(rank: number, enemyCounts: number[]): number {
  const base = PIECE_VALUES[rank];
  if (rank === 6) return base;
  const preds = predatorCount(rank, enemyCounts);
  // Boost piece value when few or zero non-cannon predators remain
  if (preds === 0) return base * 1.45;
  if (preds === 1) return base * 1.18;
  return base;
}

function flipRiskScore(state: Int16Array, idx: number, myColor: 0 | 1): number {
  const r = Math.floor(idx / BOARD_COLS);
  const c = idx % BOARD_COLS;
  let score = 0;
  const enemyCounts = countRemainingByColorAndRank(state, (1 - myColor) as 0 | 1);
  let enemyUnflippedSoldiers = 0;
  for (let i = 0; i < 14; i++) {
    if (pieceColorCode(i + 1) !== myColor && pieceRankIndex(i + 1) === 7) {
      enemyUnflippedSoldiers += state[36 + i];
    }
  }

  for (const [dr, dc] of DIRS) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr < 0 || nr >= BOARD_ROWS || nc < 0 || nc >= BOARD_COLS) continue;
    const neighbor = state[nr * BOARD_COLS + nc];
    if (neighbor < 1 || neighbor > 14) continue;
    const nRank = pieceRankIndex(neighbor);
    if (pieceColorCode(neighbor) === myColor) {
      // Avoid flipping right beside our General when enemy soldiers are still hidden
      if (nRank === 1 && enemyUnflippedSoldiers > 0) score -= 4.5;
      // Avoid flipping next to an undefended high-value piece when stronger enemies remain unflipped
      else if (nRank <= 3 && predatorCount(nRank, enemyCounts) > 0) score -= 1.2;
      // Safer near own mid/low rank pieces (especially soldiers/horses)
      else if (nRank >= 5) score += 0.6;
    } else {
      // Flipping adjacent to an enemy piece can give us a target or free attack
      if (nRank === 1 && enemyCounts[1] > 0) score += 0.2;
      score += 0.25;
    }
  }
  return score;
}

function evaluateState(state: Int16Array, perspectiveSeat: 0 | 1): number {
  const myColor = state[64 + perspectiveSeat];
  if (myColor === -1) return 0;
  const oppColor = (1 - myColor) as 0 | 1;

  const myCounts = countRemainingByColorAndRank(state, myColor as 0 | 1);
  const oppCounts = countRemainingByColorAndRank(state, oppColor);

  let score = 0;
  const myPieces: { idx: number; id: number; rank: number; r: number; c: number }[] = [];
  const oppPieces: { idx: number; id: number; rank: number; r: number; c: number }[] = [];
  let unflippedTotal = 0;

  for (let i = 0; i < BOARD_SIZE; i++) {
    const cell = state[i];
    if (cell === CELL_FACE_DOWN) {
      unflippedTotal++;
      continue;
    }
    if (cell >= 1 && cell <= 14) {
      const r = Math.floor(i / BOARD_COLS);
      const c = i % BOARD_COLS;
      const rank = pieceRankIndex(cell);
      if (pieceColorCode(cell) === myColor) {
        const val = dynamicPieceValue(rank, oppCounts);
        score += val;
        myPieces.push({ idx: i, id: cell, rank, r, c });
      } else {
        const val = dynamicPieceValue(rank, myCounts);
        score -= val;
        oppPieces.push({ idx: i, id: cell, rank, r, c });
      }
    }
  }

  // Include unflipped pool material at 0.88 weight so flips never create phantom swings
  for (let i = 0; i < 14; i++) {
    const cnt = state[36 + i];
    if (cnt > 0) {
      const pid = i + 1;
      const rank = pieceRankIndex(pid);
      if (pieceColorCode(pid) === myColor) {
        score += dynamicPieceValue(rank, oppCounts) * 0.88 * cnt;
      } else {
        score -= dynamicPieceValue(rank, myCounts) * 0.88 * cnt;
      }
    }
  }

  // Tactical hanging/attacked penalties (discounted since next mover may resolve)
  const turnSeat = (state[32] === 1 ? 1 : 0) as 0 | 1;
  const myTurn = turnSeat === perspectiveSeat;
  for (const p of myPieces) {
    if (isSquareAttackedBy(state, p.idx, oppColor)) {
      score -= dynamicPieceValue(p.rank, oppCounts) * (myTurn ? 0.16 : 0.45);
    }
  }
  for (const p of oppPieces) {
    if (isSquareAttackedBy(state, p.idx, myColor as 0 | 1)) {
      score += dynamicPieceValue(p.rank, myCounts) * (myTurn ? 0.45 : 0.16);
    }
  }

  // Endgame hunter bonus: move pieces closer to prey they can capture
  if (unflippedTotal <= 4 && myPieces.length > 0 && oppPieces.length > 0) {
    let chaseBonus = 0;
    for (const mp of myPieces) {
      let bestDist = 12;
      for (const op of oppPieces) {
        if (canAdjacentCapture(mp.id, op.id)) {
          const dist = Math.abs(mp.r - op.r) + Math.abs(mp.c - op.c);
          if (dist < bestDist) bestDist = dist;
        }
      }
      if (bestDist < 12) {
        chaseBonus += (12 - bestDist) * 0.08;
      }
    }
    score += chaseBonus;
  }

  // Subtle mobility / anti-no-progress incentive when ahead
  if (state[33] > 20 && score > 4) {
    score *= Math.max(0.4, 1 - (state[33] - 20) / 60);
  }

  return score;
}

/**
 * Exact Taiwan / TCGA adjacent capture predicate matching `banqi` WASM:
 * - Rank order: 1(帥) > 2(仕) > 3(相) > 4(俥) > 5(傌) > 6(炮) > 7(兵)
 * - Exceptions: 1(帥) cannot capture 7(兵); 7(兵) captures 1(帥) and 7(兵); 6(炮) never captures adjacently.
 */
function canAdjacentCapture(attackerId: number, defenderId: number): boolean {
  if (attackerId < 1 || attackerId > 14 || defenderId < 1 || defenderId > 14) return false;
  if (pieceColorCode(attackerId) === pieceColorCode(defenderId)) return false;

  const a = pieceRankIndex(attackerId);
  const d = pieceRankIndex(defenderId);

  if (a === 6) return false; // Cannon must jump a screen
  if (a === 7) return d === 1 || d === 7; // Soldier captures General or Soldier
  if (a === 1 && d === 7) return false; // General cannot capture Soldier
  return a <= d; // Lower rank index = higher piece rank
}

function generateLegalActions(state: Int16Array): number[] {
  const actions: number[] = [];
  const side = state[32] === 1 ? 1 : 0;
  const myColor = state[64 + side];

  for (let i = 0; i < BOARD_SIZE; i++) {
    const cell = state[i];
    if (cell === CELL_FACE_DOWN) {
      actions.push(i * BOARD_SIZE + i);
      continue;
    }
    if (cell < 1 || cell > 14 || myColor === -1) continue;
    if (pieceColorCode(cell) !== myColor) continue;

    const r = Math.floor(i / BOARD_COLS);
    const c = i % BOARD_COLS;
    const rank = pieceRankIndex(cell);

    // Orthogonal 1-step quiet moves and (for non-cannon) adjacent captures
    for (const [dr, dc] of DIRS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= BOARD_ROWS || nc < 0 || nc >= BOARD_COLS) continue;
      const targetIdx = nr * BOARD_COLS + nc;
      const target = state[targetIdx];
      if (target === CELL_EMPTY) {
        actions.push(i * BOARD_SIZE + targetIdx);
      } else if (target >= 1 && target <= 14 && canAdjacentCapture(cell, target)) {
        actions.push(i * BOARD_SIZE + targetIdx);
      }
    }

    // Cannon jump-over-screen capture along row or column
    if (rank === 6) {
      for (const [dr, dc] of DIRS) {
        let nr = r + dr;
        let nc = c + dc;
        let screenFound = false;
        while (nr >= 0 && nr < BOARD_ROWS && nc >= 0 && nc < BOARD_COLS) {
          const targetIdx = nr * BOARD_COLS + nc;
          const target = state[targetIdx];
          if (target !== CELL_EMPTY) {
            if (!screenFound) {
              screenFound = true;
            } else {
              // First piece beyond the screen: must be a face-up enemy piece
              if (target >= 1 && target <= 14 && pieceColorCode(target) !== myColor) {
                actions.push(i * BOARD_SIZE + targetIdx);
              }
              break;
            }
          }
          nr += dr;
          nc += dc;
        }
      }
    }
  }

  return actions;
}

function drawFromPool(state: Int16Array, seed: bigint): number {
  let total = 0;
  for (let i = 0; i < 14; i++) total += state[36 + i];
  if (total <= 0) return 0;

  let pick = Number(((seed < 0n ? -seed : seed) % BigInt(total)));
  for (let i = 0; i < 14; i++) {
    const count = state[36 + i];
    if (pick < count) return i + 1;
    pick -= count;
  }
  return 0;
}

function applyStepInternal(
  prevState: Int16Array,
  action: number,
  seed: bigint
): { done: boolean; draw: boolean; reward: number; state: Int16Array; winner: number } {
  const next = new Int16Array(prevState);
  const from = Math.floor(action / BOARD_SIZE);
  const to = action % BOARD_SIZE;
  const side = prevState[32] === 1 ? 1 : 0;

  let captured = false;

  if (from === to) {
    // Flip
    const revealed = drawFromPool(next, seed);
    next[from] = revealed;
    if (revealed >= 1 && revealed <= 14) {
      next[36 + (revealed - 1)] -= 1;
      if (next[64] === -1) {
        const c = pieceColorCode(revealed);
        next[64 + side] = c;
        next[64 + (1 - side)] = 1 - c;
      }
    }
    next[33] = prevState[33] + 1;
  } else {
    const mover = next[from];
    const target = next[to];
    next[from] = CELL_EMPTY;
    next[to] = mover;
    if (target >= 1 && target <= 14) {
      captured = true;
      next[50 + (target - 1)] += 1;
      next[33] = 0;
    } else {
      next[33] = prevState[33] + 1;
    }
  }

  next[32] = 1 - side;
  next[34] = prevState[34] + 1;

  // Check terminal conditions matching `banqi` WASM
  const nextLegal = generateLegalActions(next);
  if (nextLegal.length === 0) {
    return { done: true, draw: false, reward: 1, state: next, winner: side };
  }
  if (!captured && next[33] >= NO_CAPTURE_DRAW_PLIES) {
    return { done: true, draw: true, reward: 0, state: next, winner: -1 };
  }

  return { done: false, draw: false, reward: 0, state: next, winner: -1 };
}

function alphabeta(
  state: Int16Array,
  depth: number,
  alpha: number,
  beta: number,
  deadlineMs: number,
  inQuiescence = false
): number {
  const side = (state[32] === 1 ? 1 : 0) as 0 | 1;
  const legal = generateLegalActions(state);
  if (legal.length === 0) return -1000 - depth;
  if (state[33] >= NO_CAPTURE_DRAW_PLIES) return 0;

  if (depth <= 0 || Date.now() >= deadlineMs) {
    const standPat = evaluateState(state, side);
    if (inQuiescence || Date.now() >= deadlineMs) return standPat;
    // One-ply quiescence on captures prevents blundering into immediate recaptures
    const qCaptures = legal.filter((act) => {
      const from = Math.floor(act / BOARD_SIZE);
      const to = act % BOARD_SIZE;
      return from !== to && state[to] >= 1 && state[to] <= 14;
    });
    if (qCaptures.length === 0) return standPat;
    let bestQ = standPat;
    let qa = Math.max(alpha, standPat);
    if (qa >= beta) return bestQ;
    for (const act of qCaptures.slice(0, 6)) {
      const step = applyStepInternal(state, act, 1n);
      const val = step.done
        ? step.draw
          ? 0
          : 1000
        : -alphabeta(step.state, 0, -beta, -qa, deadlineMs, true);
      if (val > bestQ) bestQ = val;
      if (bestQ > qa) qa = bestQ;
      if (qa >= beta) break;
    }
    return bestQ;
  }

  // Order captures first (highest-value victim first), then quiet moves, then flips
  const captures: number[] = [];
  const quiets: number[] = [];
  const flips: number[] = [];
  for (const act of legal) {
    const from = Math.floor(act / BOARD_SIZE);
    const to = act % BOARD_SIZE;
    if (from === to) flips.push(act);
    else if (state[to] >= 1 && state[to] <= 14) captures.push(act);
    else quiets.push(act);
  }
  captures.sort((x, y) => {
    const vx = PIECE_VALUES[pieceRankIndex(state[x % BOARD_SIZE])];
    const vy = PIECE_VALUES[pieceRankIndex(state[y % BOARD_SIZE])];
    return vy - vx;
  });

  const ordered = [...captures, ...quiets, ...flips.slice(0, 2)];
  let best = -Infinity;
  let a = alpha;

  for (const act of ordered) {
    const from = Math.floor(act / BOARD_SIZE);
    const to = act % BOARD_SIZE;
    let val: number;
    if (from === to) {
      // Approximate chance node with current dynamic expectation
      val = evaluateState(state, side);
    } else {
      const step = applyStepInternal(state, act, 1n);
      if (step.done) {
        val = step.draw ? 0 : 1000 + depth;
      } else {
        val = -alphabeta(step.state, depth - 1, -beta, -a, deadlineMs, false);
      }
    }
    if (val > best) best = val;
    if (best > a) a = best;
    if (a >= beta) break;
  }

  return best;
}

class BanqiGameJsFallback implements BanqiGameWasmInstance {
  private readonly st: Int16Array;

  constructor(state: Int16Array) {
    this.st = new Int16Array(state);
  }

  state(): Int16Array {
    return new Int16Array(this.st);
  }

  legalActions(): Int32Array {
    return Int32Array.from(generateLegalActions(this.st));
  }

  applyStep(action: number, seed: bigint) {
    const res = applyStepInternal(this.st, action, seed);
    return {
      ...res,
      free() {},
    };
  }

  minimaxScores(depth: number, _evalMode: string, timeLimitMs?: bigint | null): Float32Array {
    const scores = new Float32Array(BOARD_SIZE * BOARD_SIZE);
    scores.fill(-1e9);

    const legal = generateLegalActions(this.st);
    const budget = timeLimitMs ? Number(timeLimitMs) : 1200;
    const deadline = Date.now() + Math.min(budget, 2200);
    const searchDepth = Math.min(Math.max(depth, 1), 3);
    const side = (this.st[32] === 1 ? 1 : 0) as 0 | 1;
    const myColor = this.st[64 + side];

    const baseFlipEval = evaluateState(this.st, side) + 0.1;

    for (const act of legal) {
      const from = Math.floor(act / BOARD_SIZE);
      const to = act % BOARD_SIZE;
      if (from === to) {
        // Combine expected material with positional flip safety
        const safety = myColor === -1 ? 0 : flipRiskScore(this.st, from, myColor as 0 | 1);
        scores[act] = baseFlipEval + safety * 0.45;
      } else {
        const step = applyStepInternal(this.st, act, 1n);
        if (step.done) {
          scores[act] = step.draw ? 0 : 1000;
        } else {
          scores[act] = -alphabeta(step.state, searchDepth - 1, -1e6, 1e6, deadline, false);
        }
      }
    }

    return scores;
  }

  free(): void {}
}

/**
 * Pure JS fallback implementing the exact `BanqiWasmModule` interface & Taiwan/TCGA rules
 * for legacy Android WebViews (e.g. Android 8.1 WebView 69) that cannot decode WebAssembly Multi-Value.
 */
export function createBanqiJsFallback(): BanqiWasmModule {
  return {
    BanqiGameWasm: {
      makeTest(_seed: bigint, _revealCount: number): BanqiGameWasmInstance {
        const s = new Int16Array(66);
        for (let i = 0; i < BOARD_SIZE; i++) s[i] = CELL_FACE_DOWN;
        s[35] = BOARD_SIZE;
        const counts = [1, 2, 2, 2, 2, 2, 5];
        for (let i = 0; i < 7; i++) {
          s[36 + i] = counts[i];
          s[43 + i] = counts[i];
        }
        s[64] = -1;
        s[65] = -1;
        return new BanqiGameJsFallback(s);
      },
      fromState(state: Int16Array): BanqiGameWasmInstance {
        return new BanqiGameJsFallback(state);
      },
      softmaxPolicy(scores: Float32Array, temperature: number): Float32Array {
        const t = Math.max(temperature, 1e-4);
        let maxVal = -Infinity;
        for (let i = 0; i < scores.length; i++) {
          if (scores[i] > maxVal) maxVal = scores[i];
        }
        const exps = new Float32Array(scores.length);
        let sum = 0;
        for (let i = 0; i < scores.length; i++) {
          const e = Math.exp((scores[i] - maxVal) / t);
          exps[i] = e;
          sum += e;
        }
        if (sum > 0) {
          for (let i = 0; i < exps.length; i++) exps[i] /= sum;
        }
        return exps;
      },
    },
    VariantSpecWasm: {
      standard() {
        return {
          noCaptureDrawPlies: NO_CAPTURE_DRAW_PLIES,
          boardHeight: BOARD_ROWS,
          boardWidth: BOARD_COLS,
          boardSize: BOARD_SIZE,
          free() {},
        };
      },
    },
  };
}
