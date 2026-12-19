import { decodeAction, squareLabel } from '../engine/banqiAdapter';
import {
  BOARD_COLS,
  CELL_EMPTY,
  CELL_FACE_DOWN,
  PIECE_TABLE,
  type AiDifficulty,
  type PlayerColorAssignment,
  type Seat,
} from '../engine/types';
import type { ControllerViewState, GameController } from '../game/controller';
import { PUBLIC_MQTT_BROKERS } from '../net/protocol';

const DIFFICULTY_LABELS: Record<AiDifficulty, string> = {
  easy: '初級（輕鬆）',
  medium: '中級（均衡）',
  hard: '困難（深入搜尋）',
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colorLabel(code: PlayerColorAssignment): string {
  if (code === 1) return '紅方';
  if (code === 0) return '黑方';
  return '未定色';
}

function colorClass(code: PlayerColorAssignment): string {
  if (code === 1) return 'red';
  if (code === 0) return 'black';
  return '';
}

interface AndroidBridgeApi {
  copyText?: (text: string) => void;
  shareText?: (title: string, text: string) => void;
}

declare global {
  interface Window {
    AndroidBridge?: AndroidBridgeApi;
    __banqiBackPressed?: () => boolean;
    __banqiOpenRoom?: (roomId: string, brokerId?: string) => void;
  }
}

export class BanqiAppView {
  private readonly root: HTMLElement;
  private readonly controller: GameController;
  private showRulesModal = false;

  // Persistent lobby form state
  private nickname = '棋友';
  private joinRoomCode = '';
  private selectedBrokerId = PUBLIC_MQTT_BROKERS[0].id;
  private selectedAiDiff: AiDifficulty = 'medium';
  private selectedHumanSeat: Seat = 0;

  constructor(root: HTMLElement, controller: GameController) {
    this.root = root;
    this.controller = controller;

    // Pre-fill room & broker if opened via invite URL (?room=XXXXXX&broker=emqx)
    const params = new URLSearchParams(window.location.search);
    const urlRoom = params.get('room');
    const urlBroker = params.get('broker');
    if (urlRoom) {
      this.joinRoomCode = urlRoom.toUpperCase();
    }
    if (urlBroker && PUBLIC_MQTT_BROKERS.some((b) => b.id === urlBroker)) {
      this.selectedBrokerId = urlBroker;
    }

    // Native Android hardware/gesture Back hook
    window.__banqiBackPressed = () => {
      if (this.showRulesModal) {
        this.showRulesModal = false;
        this.render(this.controller.getViewState());
        return true;
      }
      if (this.controller.getViewState().mode !== 'lobby') {
        void this.controller.returnToLobby();
        return true;
      }
      return false;
    };

    // Native Android deep link hook (darkchess://join?room=XXXXXX&broker=emqx)
    window.__banqiOpenRoom = (roomId: string, brokerId?: string) => {
      const clean = roomId.trim().toUpperCase();
      if (!clean) return;
      this.joinRoomCode = clean;
      if (brokerId && PUBLIC_MQTT_BROKERS.some((b) => b.id === brokerId)) {
        this.selectedBrokerId = brokerId;
      }
      void this.controller
        .joinOnlineRoom(this.joinRoomCode, this.nickname, this.selectedBrokerId)
        .catch(() => {});
    };

    this.root.addEventListener('click', (e) => this.onClick(e));
    this.root.addEventListener('input', (e) => this.onInput(e));
    this.root.addEventListener('change', (e) => this.onChange(e));

    this.controller.subscribe((state) => this.render(state));
  }

  private render(state: ControllerViewState): void {
    const html = `
      <div class="app-shell">
        ${this.renderHeader(state)}
        ${state.mode === 'lobby' ? this.renderLobby() : this.renderGame(state)}
      </div>
      ${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ''}
      ${this.showRulesModal ? this.renderRulesModal() : ''}
    `;
    this.root.innerHTML = html;

    // Keep move log scrolled to latest move
    const logEl = this.root.querySelector<HTMLElement>('.move-log');
    if (logEl) {
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  private renderHeader(state: ControllerViewState): string {
    return `
      <header class="top-bar">
        <div class="brand">
          <div class="brand-seal">暗</div>
          <div class="brand-text">
            <h1>台灣暗棋 Banqi</h1>
            <span>現成 TCGA 標準規則引擎 (banqi WASM) ・ 單機 ＆ 公開 MQTT 連網</span>
          </div>
        </div>
        <div class="top-actions">
          <button class="btn btn-sm" data-action="open-rules">規則說明</button>
          <button class="btn btn-sm" data-action="toggle-mute">${state.soundMuted ? '🔇 靜音中' : '🔊 音效開'}</button>
          ${
            state.mode !== 'lobby'
              ? `<button class="btn btn-sm" data-action="back-lobby">返回大廳</button>`
              : ''
          }
        </div>
      </header>
    `;
  }

  private renderLobby(): string {
    const brokerOptions = PUBLIC_MQTT_BROKERS.map(
      (b) =>
        `<option value="${b.id}" ${b.id === this.selectedBrokerId ? 'selected' : ''}>${escapeHtml(b.name)}</option>`
    ).join('');

    return `
      <section class="lobby-hero">
        <h2>選擇對戰模式</h2>
        <p>直接採用開源 <code>banqi</code> WASM 引擎執行台灣／TCGA 官方標準暗棋規則，零後端即可透過免費公開 MQTT 連線對弈</p>
      </section>

      <section class="lobby-grid">
        <div class="mode-card">
          <h3>🤖 單人對戰電腦 (AI)</h3>
          <p class="mode-desc">
            由 <code>banqi</code> 內建 Minimax + Alpha-Beta 搜尋引擎於 Web Worker 非同步思考，支援悔棋與著法提示。
          </p>
          <div class="field-group">
            <label for="ai-diff">電腦難度</label>
            <select id="ai-diff" class="select" data-bind="aiDiff">
              <option value="easy" ${this.selectedAiDiff === 'easy' ? 'selected' : ''}>${DIFFICULTY_LABELS.easy}</option>
              <option value="medium" ${this.selectedAiDiff === 'medium' ? 'selected' : ''}>${DIFFICULTY_LABELS.medium}</option>
              <option value="hard" ${this.selectedAiDiff === 'hard' ? 'selected' : ''}>${DIFFICULTY_LABELS.hard}</option>
            </select>
          </div>
          <div class="field-group">
            <label for="ai-seat">先後手設定</label>
            <select id="ai-seat" class="select" data-bind="humanSeat">
              <option value="0" ${this.selectedHumanSeat === 0 ? 'selected' : ''}>玩家先手（先翻第一子）</option>
              <option value="1" ${this.selectedHumanSeat === 1 ? 'selected' : ''}>電腦先手</option>
            </select>
          </div>
          <div class="card-spacer"></div>
          <button class="btn btn-primary" data-action="start-ai">開始人機對戰</button>
        </div>

        <div class="mode-card">
          <h3>👥 本機雙人同機對戰</h3>
          <p class="mode-desc">
            在同一台電腦或手機上輪流操作，自動套用標準規則高亮合法步與炮跳吃目標，適合現場面對面切磋。
          </p>
          <div class="card-spacer"></div>
          <button class="btn btn-primary" data-action="start-local">開始本機雙人</button>
        </div>

        <div class="mode-card highlight">
          <h3>🌐 公開 MQTT 連網對戰</h3>
          <p class="mode-desc">
            使用免費公開 WSS MQTT 伺服器連線（EMQX 主站＋Mosquitto／HiveMQ 自動備援），透過 Commit-Reveal 雙方公平發牌。
          </p>
          <div class="field-group">
            <label for="mqtt-nick">您的暱稱</label>
            <input id="mqtt-nick" class="input" data-bind="nickname" maxlength="16" value="${escapeHtml(this.nickname)}" placeholder="輸入暱稱" />
          </div>
          <div class="field-group">
            <label for="mqtt-broker">公開免費 MQTT 伺服器 (WSS)</label>
            <select id="mqtt-broker" class="select" data-bind="brokerId">
              ${brokerOptions}
            </select>
          </div>
          <button class="btn btn-primary" data-action="create-room">建立房間（產生房號與邀請連結）</button>
          <div class="divider-label">或加入好友房間</div>
          <div class="row-inline">
            <input
              id="join-room-code"
              class="input room-input"
              data-bind="joinRoomCode"
              maxlength="8"
              value="${escapeHtml(this.joinRoomCode)}"
              placeholder="輸入 6 碼房號"
            />
            <button class="btn" data-action="join-room">加入</button>
          </div>
        </div>
      </section>
    `;
  }

  private renderGame(state: ControllerViewState): string {
    const snap = state.snapshot;
    const seat0Name = this.getSeatLabel(state, 0);
    const seat1Name = this.getSeatLabel(state, 1);
    const turnText = this.getTurnStatusText(state);

    return `
      ${state.online ? this.renderOnlineBanner(state) : ''}
      ${
        state.online?.incomingDrawOffer
          ? `
            <div class="draw-offer-bar">
              <span>🤝 對手「${escapeHtml(state.online.opponentName)}」提議和局，是否接受？</span>
              <div class="controls-group">
                <button class="btn btn-sm btn-primary" data-action="draw-accept">接受和局</button>
                <button class="btn btn-sm btn-danger" data-action="draw-decline">繼續下棋</button>
              </div>
            </div>
          `
          : ''
      }

      <div class="game-layout">
        <div class="board-column">
          <div class="status-banner">
            <div class="player-badges">
              <div class="player-pill ${snap.status === 'ongoing' && snap.turnSeat === 0 ? 'active-turn' : ''}">
                <span class="color-dot ${colorClass(snap.playerColors[0])}"></span>
                <span><strong>${escapeHtml(seat0Name)}</strong>（${colorLabel(snap.playerColors[0])}）</span>
              </div>
              <div class="player-pill ${snap.status === 'ongoing' && snap.turnSeat === 1 ? 'active-turn' : ''}">
                <span class="color-dot ${colorClass(snap.playerColors[1])}"></span>
                <span><strong>${escapeHtml(seat1Name)}</strong>（${colorLabel(snap.playerColors[1])}）</span>
              </div>
            </div>
            <div class="turn-indicator">${escapeHtml(turnText)}</div>
          </div>

          <div class="board-frame">
            ${this.renderBoard(state)}
            ${this.renderBoardOverlay(state)}
          </div>

          <div class="controls-row">
            <div class="controls-group">
              ${
                state.mode !== 'online'
                  ? `
                    <button class="btn btn-sm" data-action="undo" ${state.canUndo ? '' : 'disabled'}>↩ 悔棋</button>
                    <button class="btn btn-sm" data-action="hint" ${snap.status === 'ongoing' && !state.aiThinking ? '' : 'disabled'}>💡 AI 提示</button>
                    <button class="btn btn-sm" data-action="rematch">🔄 重新開局</button>
                  `
                  : `
                    <button class="btn btn-sm" data-action="offer-draw" ${snap.status === 'ongoing' && state.online?.phase === 'playing' && !state.online.outgoingDrawOffer ? '' : 'disabled'}>🤝 提議和局</button>
                    <button class="btn btn-sm" data-action="sync-board" ${state.online?.phase === 'playing' ? '' : 'disabled'}>🔁 同步盤面</button>
                  `
              }
            </div>
            <div class="controls-group">
              <button class="btn btn-sm btn-danger" data-action="resign" ${snap.status === 'ongoing' && (state.mode !== 'online' || state.online?.phase === 'playing') ? '' : 'disabled'}>🏳 認輸</button>
            </div>
          </div>
        </div>

        <aside class="side-panel">
          <div class="panel-box">
            <h4>
              <span>無吃子進度</span>
              <span>${snap.noCapturePlies} / ${snap.noCaptureLimit} 步</span>
            </h4>
            <div class="progress-bar">
              <div style="width: ${Math.min(100, (snap.noCapturePlies / snap.noCaptureLimit) * 100)}%"></div>
            </div>
            <div class="progress-meta">
              <span>第 ${snap.ply} 手</span>
              <span>剩餘暗棋：${snap.cells.filter((c) => c === CELL_FACE_DOWN).length} 顆</span>
            </div>
          </div>

          <div class="panel-box">
            <h4>陣亡棋子（已吃）</h4>
            ${this.renderCapturedPieces(snap.capturedCounts)}
          </div>

          <div class="panel-box">
            <h4>
              <span>對局棋譜</span>
              <span class="empty-muted">${state.history.length} 步</span>
            </h4>
            <div class="move-log">
              ${
                state.history.length === 0
                  ? '<span class="empty-muted">尚未落子，點擊任一暗棋開始。</span>'
                  : state.history
                      .map(
                        (m) => `
                          <div class="move-item">
                            <span class="move-ply">#${m.ply + 1}</span>
                            <span>${escapeHtml(m.notation)}</span>
                          </div>
                        `
                      )
                      .join('')
              }
            </div>
          </div>
        </aside>
      </div>
    `;
  }

  private renderOnlineBanner(state: ControllerViewState): string {
    const o = state.online!;
    const connClass =
      o.connectionStatus === 'connected'
        ? 'online'
        : o.connectionStatus === 'error'
          ? 'offline'
          : '';
    const oppClass = o.opponentOnline ? 'online' : 'offline';

    return `
      <div class="online-banner">
        <div class="room-code-badge">
          <span>房間代號</span>
          <span class="room-code-value">${escapeHtml(o.roomId || '------')}</span>
          ${
            o.roomId
              ? `<button class="btn btn-sm" data-action="copy-invite">📋 複製邀請連結</button>`
              : ''
          }
        </div>
        <div class="controls-group">
          <span class="conn-pill">
            <span class="conn-dot ${connClass}"></span>
            ${escapeHtml(o.brokerName || '連線中...')}
          </span>
          <span class="conn-pill">
            <span class="conn-dot ${oppClass}"></span>
            對手：${escapeHtml(o.opponentName)}${o.opponentOnline ? '（在線）' : '（離線/等待中）'}
          </span>
        </div>
      </div>
    `;
  }

  private renderBoard(state: ControllerViewState): string {
    const snap = state.snapshot;
    const legalSet = new Set(state.legalTargets);
    const hintDecoded = state.hintAction !== null ? decodeAction(state.hintAction) : null;
    const last = snap.lastMove;

    const cellsHtml: string[] = [];
    for (let idx = 0; idx < 32; idx++) {
      const row = Math.floor(idx / BOARD_COLS); // 0..3
      const col = idx % BOARD_COLS; // 0..7
      const val = snap.cells[idx];

      const isSelected = state.selectedSquare === idx;
      const isTarget = legalSet.has(idx);
      const isCaptureTarget = isTarget && val >= 1 && val <= 14;
      const isQuietTarget = isTarget && val === CELL_EMPTY;
      const isLastFrom = last && !last.isFlip && last.from === idx;
      const isLastTo = last && last.to === idx;
      const isHint =
        hintDecoded !== null && (hintDecoded.from === idx || hintDecoded.to === idx);

      const classes = [
        'cell',
        isSelected ? 'selected' : '',
        isCaptureTarget ? 'capture-target' : '',
        isLastFrom ? 'last-from' : '',
        isLastTo ? 'last-to' : '',
        isHint ? 'hint-cell' : '',
      ]
        .filter(Boolean)
        .join(' ');

      let pieceHtml = '';
      if (val === CELL_FACE_DOWN) {
        pieceHtml = `<div class="piece face-down"></div>`;
      } else if (val >= 1 && val <= 14) {
        const meta = PIECE_TABLE[val];
        pieceHtml = `<div class="piece revealed ${meta.color}">${meta.char}</div>`;
      } else if (isQuietTarget) {
        pieceHtml = `<div class="target-dot"></div>`;
      }

      // Portrait rotation CSS custom properties keep orthogonal neighbors 100% accurate
      const portraitCol = row + 1;
      const portraitRow = col + 1;

      cellsHtml.push(`
        <div
          class="${classes}"
          data-square="${idx}"
          style="--portrait-col: ${portraitCol}; --portrait-row: ${portraitRow};"
          title="${squareLabel(idx)}"
        >
          <span class="cell-coord">${squareLabel(idx)}</span>
          ${pieceHtml}
        </div>
      `);
    }

    return `<div class="board-grid">${cellsHtml.join('')}</div>`;
  }

  private renderBoardOverlay(state: ControllerViewState): string {
    const snap = state.snapshot;

    // Waiting / connecting overlay for online mode
    if (state.mode === 'online' && state.online && state.online.phase !== 'playing') {
      const o = state.online;
      return `
        <div class="board-overlay">
          ${o.phase === 'error' ? '' : '<div class="boot-spinner"></div>'}
          <h3>${
            o.phase === 'waiting_opponent'
              ? `等待好友加入房號 ${escapeHtml(o.roomId)}`
              : o.phase === 'error'
                ? '連線發生問題'
                : '連線準備中...'
          }</h3>
          <p>${escapeHtml(o.phaseDetail)}</p>
          ${
            o.phase === 'waiting_opponent' && o.roomId
              ? `<button class="btn btn-primary" data-action="copy-invite">📋 複製邀請連結傳給朋友</button>`
              : ''
          }
          ${
            o.phase === 'error'
              ? `<button class="btn btn-primary" data-action="back-lobby">返回大廳重試</button>`
              : ''
          }
        </div>
      `;
    }

    // Game ended overlay
    if (snap.status !== 'ongoing') {
      let title = '和局';
      let reasonText = '';

      if (snap.status === 'win' && snap.winnerSeat !== null) {
        const winnerName = this.getSeatLabel(state, snap.winnerSeat);
        title = `🏆 ${winnerName} 獲勝！`;
        reasonText =
          snap.endReason === 'resign'
            ? '對手認輸'
            : snap.endReason === 'disconnect'
              ? '對手離線判負'
              : '對方已無任何合法棋步（全滅或困斃）';
      } else {
        title = '🤝 本局和棋';
        reasonText =
          snap.endReason === 'agreement'
            ? '雙方協議和局'
            : `連續 ${snap.noCaptureLimit} 步無吃子判和`;
      }

      return `
        <div class="board-overlay">
          <h3>${escapeHtml(title)}</h3>
          <p>${escapeHtml(reasonText)}（共 ${snap.ply} 手）</p>
          <div class="controls-group">
            <button class="btn btn-primary" data-action="rematch">再來一局</button>
            <button class="btn" data-action="back-lobby">返回大廳</button>
          </div>
        </div>
      `;
    }

    return '';
  }

  private renderCapturedPieces(capturedCounts: number[]): string {
    const redCaptured: string[] = [];
    const blackCaptured: string[] = [];

    for (let id = 1; id <= 7; id++) {
      const count = capturedCounts[id - 1] ?? 0;
      for (let k = 0; k < count; k++) {
        redCaptured.push(`<span class="mini-piece red">${PIECE_TABLE[id].char}</span>`);
      }
    }
    for (let id = 8; id <= 14; id++) {
      const count = capturedCounts[id - 1] ?? 0;
      for (let k = 0; k < count; k++) {
        blackCaptured.push(`<span class="mini-piece black">${PIECE_TABLE[id].char}</span>`);
      }
    }

    return `
      <div class="captured-section">
        <div class="captured-row">
          <span class="empty-muted">紅陣亡：</span>
          ${redCaptured.length > 0 ? redCaptured.join('') : '<span class="empty-muted">無</span>'}
        </div>
        <div class="captured-row">
          <span class="empty-muted">黑陣亡：</span>
          ${blackCaptured.length > 0 ? blackCaptured.join('') : '<span class="empty-muted">無</span>'}
        </div>
      </div>
    `;
  }

  private renderRulesModal(): string {
    return `
      <div class="modal-backdrop" data-action="close-rules">
        <div class="modal-card" onclick="event.stopPropagation()">
          <h3>台灣／TCGA 標準暗棋規則</h3>
          <p>本遊戲不自訂規則，所有合法步、吃子與勝負和判定皆直接由開源 MIT 套件 <code>banqi</code>（WASM 引擎）執行：</p>
          <ul>
            <li><strong>開局定色</strong>：4×8 共 32 枚棋子全覆蓋，先手翻開的第一顆棋子顏色即為其陣營。</li>
            <li><strong>回合動作</strong>：每回合三選一：翻開任一暗棋、將己方明棋上下左右走一格至空格、或依規吃子（單回合限吃一子，無連吃、不可吃暗棋）。</li>
            <li><strong>標準階級</strong>：帥/將 &gt; 仕/士 &gt; 相/象 &gt; 俥/車 &gt; 傌/馬 &gt; 炮/包 &gt; 兵/卒（大吃小、同級互吃）。</li>
            <li><strong>兵帥相剋</strong>：兵/卒可吃將/帥；但將/帥<strong>不能</strong>吃兵/卒，兵/卒亦不能吃炮/包。</li>
            <li><strong>炮隔山打牛</strong>：炮/包不可鄰格吃子，必須在直線隔著<strong>恰好一顆</strong>任意棋子（明/暗、敵/我皆可）跳吃後方敵方明棋，大小通吃。</li>
            <li><strong>勝負與和局</strong>：對手全滅或無合法步可走即勝；雙方合計連續 60 步無吃子則判和。</li>
          </ul>
          <p><strong>MQTT 連網公平機制</strong>：對戰雙方透過公開免費 WSS MQTT 伺服器交換 <code>Commit-Reveal</code> 隨機雜湊，合併產生開局種子，任一方皆無法單獨操縱發牌。</p>
          <button class="btn btn-primary" data-action="close-rules">知道了</button>
        </div>
      </div>
    `;
  }

  private getSeatLabel(state: ControllerViewState, seat: Seat): string {
    if (state.mode === 'ai') {
      return seat === state.humanSeatInAi ? '您' : `電腦 (${DIFFICULTY_LABELS[state.aiDifficulty].slice(0, 2)})`;
    }
    if (state.mode === 'online' && state.online) {
      return seat === state.online.mySeat
        ? `${state.online.myName}（您）`
        : state.online.opponentName;
    }
    return seat === 0 ? '玩家一（先手）' : '玩家二（後手）';
  }

  private getTurnStatusText(state: ControllerViewState): string {
    const snap = state.snapshot;
    if (snap.status !== 'ongoing') return '對局已結束';
    if (state.aiThinking) return '🤖 AI 思考中...';
    if (state.mode === 'online' && state.online) {
      if (state.online.phase !== 'playing') return state.online.phaseDetail;
      return snap.turnSeat === state.online.mySeat ? '👉 輪到您落子' : '⏳ 等待對手落子...';
    }
    return `輪到：${this.getSeatLabel(state, snap.turnSeat)}`;
  }

  private onInput(e: Event): void {
    const el = e.target as HTMLInputElement;
    const bind = el?.dataset?.bind;
    if (!bind) return;
    if (bind === 'nickname') this.nickname = el.value;
    if (bind === 'joinRoomCode') this.joinRoomCode = el.value.toUpperCase();
  }

  private onChange(e: Event): void {
    const el = e.target as HTMLSelectElement;
    const bind = el?.dataset?.bind;
    if (!bind) return;
    if (bind === 'aiDiff') this.selectedAiDiff = el.value as AiDifficulty;
    if (bind === 'humanSeat') this.selectedHumanSeat = (Number(el.value) === 1 ? 1 : 0) as Seat;
    if (bind === 'brokerId') this.selectedBrokerId = el.value;
  }

  private onClick(e: Event): void {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const squareEl = target.closest<HTMLElement>('[data-square]');
    if (squareEl) {
      const idx = Number(squareEl.dataset.square);
      if (Number.isInteger(idx)) {
        this.controller.handleSquareClick(idx);
      }
      return;
    }

    const actionEl = target.closest<HTMLElement>('[data-action]');
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    switch (action) {
      case 'open-rules':
        this.showRulesModal = true;
        this.render(this.controller.getViewState());
        break;
      case 'close-rules':
        this.showRulesModal = false;
        this.render(this.controller.getViewState());
        break;
      case 'toggle-mute':
        this.controller.toggleMute();
        break;
      case 'back-lobby':
        void this.controller.returnToLobby();
        break;
      case 'start-ai':
        void this.controller.startAiGame(this.selectedAiDiff, this.selectedHumanSeat);
        break;
      case 'start-local':
        void this.controller.startLocalGame();
        break;
      case 'create-room':
        void this.controller.createOnlineRoom(this.nickname, this.selectedBrokerId).catch(() => {});
        break;
      case 'join-room':
        if (!this.joinRoomCode.trim()) {
          this.controller.notify('請先輸入 6 碼房間代號');
          return;
        }
        void this.controller
          .joinOnlineRoom(this.joinRoomCode, this.nickname, this.selectedBrokerId)
          .catch(() => {});
        break;
      case 'copy-invite':
        this.copyInviteLink();
        break;
      case 'undo':
        this.controller.undo();
        break;
      case 'hint':
        void this.controller.requestHint();
        break;
      case 'resign':
        this.controller.resign();
        break;
      case 'offer-draw':
        this.controller.offerDraw();
        break;
      case 'draw-accept':
        this.controller.respondDrawOffer(true);
        break;
      case 'draw-decline':
        this.controller.respondDrawOffer(false);
        break;
      case 'rematch':
        this.controller.requestRematch();
        break;
      case 'sync-board':
        this.controller.requestOnlineSync();
        break;
    }
  }

  private copyInviteLink(): void {
    const state = this.controller.getViewState();
    const roomId = state.online?.roomId;
    if (!roomId) return;

    // Inside Android app: copy room code & open native Android Share sheet
    if (window.AndroidBridge?.shareText) {
      const shareMessage = `來下一盤台灣暗棋！\n房間代號：${roomId}\n伺服器：${state.online?.brokerName || this.selectedBrokerId}\nApp 連結：darkchess://join?room=${roomId}&broker=${this.selectedBrokerId}`;
      window.AndroidBridge.copyText?.(roomId);
      window.AndroidBridge.shareText('邀請你玩台灣暗棋', shareMessage);
      this.controller.notify(`已複製房號 ${roomId} 並開啟分享`);
      return;
    }

    const url = new URL(window.location.href);
    url.searchParams.set('room', roomId);
    url.searchParams.set('broker', this.selectedBrokerId);
    const shareText = url.toString();

    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(shareText)
        .then(() => {
          this.controller.notify(`已複製邀請連結（房號：${roomId}）`);
        })
        .catch(() => {
          window.prompt('請複製以下邀請連結傳給對手：', shareText);
        });
    } else {
      window.prompt('請複製以下邀請連結傳給對手：', shareText);
    }
  }
}
