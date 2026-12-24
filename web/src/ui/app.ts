import lobbyBgUrl from '../assets/lobby-bg.jpg';
import { decodeAction } from '../engine/banqiAdapter';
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
  setOrientation?: (mode: 'portrait' | 'landscape' | 'auto') => void;
  setFullscreen?: (enabled: boolean) => void;
}

declare global {
  interface Window {
    AndroidBridge?: AndroidBridgeApi;
    __banqiBackPressed?: () => boolean;
    __banqiOpenRoom?: (roomId: string, brokerId?: string) => void;
  }
}

const NICKNAME_STORAGE_KEY = 'ag_banqi_nickname_v1';

function loadSavedNickname(): string {
  try {
    const val = localStorage.getItem(NICKNAME_STORAGE_KEY)?.trim();
    if (val) return val.slice(0, 16);
  } catch {
    // ignore storage errors
  }
  return '棋友';
}

function saveNickname(name: string): void {
  try {
    const trimmed = name.trim();
    if (trimmed) {
      localStorage.setItem(NICKNAME_STORAGE_KEY, trimmed.slice(0, 16));
    }
  } catch {
    // ignore storage errors
  }
}

export class BanqiAppView {
  private readonly root: HTMLElement;
  private readonly controller: GameController;
  private showRulesModal = false;
  private lobbyModal: 'none' | 'ai' | 'online' = 'none';
  private boardFullscreen = false;
  private createRoomPrivate = false;
  private lastGamePlaying = false;

  // Persistent lobby form state
  private nickname = loadSavedNickname();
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
      this.lobbyModal = 'online';
      this.controller.startLobbyDirectory();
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
      if (this.boardFullscreen) {
        this.setBoardFullscreen(false);
        return true;
      }
      if (this.controller.getViewState().mode === 'lobby' && this.lobbyModal !== 'none') {
        this.lobbyModal = 'none';
        void this.controller.stopLobbyDirectory();
        this.render(this.controller.getViewState());
        return true;
      }
      if (this.controller.getViewState().mode !== 'lobby') {
        const st = this.controller.getViewState();
        const preserve =
          st.mode === 'online' &&
          st.online?.phase === 'playing' &&
          st.snapshot.status === 'ongoing';
        void this.controller.returnToLobby(preserve);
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
    window.addEventListener('resize', () => {
      this.fitBoardToViewport(true);
      setTimeout(() => this.fitBoardToViewport(true), 220);
    });

    this.controller.subscribe((state) => this.render(state));
  }

  private lastOrientation: 'portrait' | 'landscape' | null = null;
  private lastBoardLayoutKey = '';
  private cachedBoardWidth = 0;
  private cachedBoardHeight = 0;
  private lastAnimatedFlipPly = -1;
  private lastGameRenderKey = '';

  private render(state: ControllerViewState, forceFull = false): void {
    // Auto-switch Android screen orientation: portrait for lobby artwork, landscape for 8x4 match play
    const desiredOrientation: 'portrait' | 'landscape' = state.mode === 'lobby' ? 'portrait' : 'landscape';
    if (desiredOrientation !== this.lastOrientation) {
      this.lastOrientation = desiredOrientation;
      window.AndroidBridge?.setOrientation?.(desiredOrientation);
      if (state.mode === 'lobby' && this.boardFullscreen) {
        this.boardFullscreen = false;
        window.AndroidBridge?.setFullscreen?.(false);
      }
    }

    // Default to fullscreen automatically when a match begins playing
    const isNowPlaying =
      (state.mode === 'ai' || state.mode === 'local') ||
      (state.mode === 'online' && state.online?.phase === 'playing');
    if (isNowPlaying && !this.lastGamePlaying) {
      this.boardFullscreen = true;
      this.lastAnimatedFlipPly = -1;
      window.AndroidBridge?.setFullscreen?.(true);
    } else if (!isNowPlaying && this.lastGamePlaying) {
      this.boardFullscreen = false;
      this.lastAnimatedFlipPly = -1;
      window.AndroidBridge?.setFullscreen?.(false);
    }
    this.lastGamePlaying = isNowPlaying;

    // When the online setup modal is already open, update only the live room list & toast
    // so the user's active text input (nickname / room code) never loses focus.
    if (!forceFull && state.mode === 'lobby' && this.lobbyModal === 'online' && !this.showRulesModal) {
      const existingList = this.root.querySelector<HTMLElement>('#open-rooms-body');
      const existingStatus = this.root.querySelector<HTMLElement>('#open-rooms-status');
      const toastSlot = this.root.querySelector<HTMLElement>('#toast-slot');
      if (existingList && existingStatus && toastSlot) {
        existingList.innerHTML = this.renderOpenRoomsListBody(state);
        existingStatus.innerHTML = this.renderOpenRoomsStatusText(state);
        toastSlot.innerHTML = state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : '';
        return;
      }
    }

    // Fast-path: when only the toast or disconnect countdown changed during an active game,
    // update those small nodes in place without destroying/re-rendering the chessboard DOM.
    const gameKey =
      state.mode !== 'lobby'
        ? JSON.stringify([
            state.mode,
            state.snapshot.stateHash,
            state.snapshot.status,
            state.selectedSquare,
            state.hintAction,
            state.aiThinking,
            state.soundMuted,
            this.boardFullscreen,
            state.online?.phase,
            state.online?.connectionStatus,
            state.online?.opponentState,
            state.online?.incomingDrawOffer,
            state.online?.outgoingDrawOffer,
            this.showRulesModal,
          ])
        : '';

    if (
      !forceFull &&
      state.mode !== 'lobby' &&
      !this.showRulesModal &&
      gameKey === this.lastGameRenderKey
    ) {
      const toastSlot = this.root.querySelector<HTMLElement>('#toast-slot');
      if (toastSlot) {
        toastSlot.innerHTML = state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : '';
      }
      const discSecEl = this.root.querySelector<HTMLElement>('#disconnect-sec');
      if (discSecEl && state.online?.disconnectRemainingSec !== null && state.online?.disconnectRemainingSec !== undefined) {
        discSecEl.textContent = `剩餘 ${state.online.disconnectRemainingSec} 秒`;
      }
      this.updateTurnTimerNodes(state.turnRemainingSec);
      return;
    }
    this.lastGameRenderKey = gameKey;

    const html =
      state.mode === 'lobby'
        ? `
          ${this.renderLobby(state)}
          <div id="toast-slot">${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ''}</div>
          ${this.lobbyModal === 'ai' ? this.renderAiSetupModal() : ''}
          ${this.lobbyModal === 'online' ? this.renderOnlineSetupModal(state) : ''}
          ${this.showRulesModal ? this.renderRulesModal() : ''}
        `
        : `
          <div class="app-shell in-game ${this.boardFullscreen ? 'board-fullscreen' : ''}">
            ${this.renderHeader(state)}
            ${this.renderGame(state)}
          </div>
          <div id="toast-slot">${state.toast ? `<div class="toast">${escapeHtml(state.toast)}</div>` : ''}</div>
          ${this.showRulesModal ? this.renderRulesModal() : ''}
        `;
    this.root.innerHTML = html;
    this.fitBoardToViewport(false);
  }

  private setBoardFullscreen(enabled: boolean): void {
    this.boardFullscreen = enabled;
    this.lastBoardLayoutKey = '';
    window.AndroidBridge?.setFullscreen?.(enabled);
    this.render(this.controller.getViewState(), true);
    setTimeout(() => this.fitBoardToViewport(true), 320);
  }

  private fitBoardToViewport(forceMeasure = false): void {
    const grid = this.root.querySelector<HTMLElement>('.board-grid');
    if (!grid) return;
    const isLandscapePhone =
      this.boardFullscreen || (window.innerWidth > window.innerHeight && window.innerHeight <= 620);
    if (!isLandscapePhone) {
      grid.style.width = '';
      grid.style.height = '';
      this.lastBoardLayoutKey = '';
      this.cachedBoardWidth = 0;
      this.cachedBoardHeight = 0;
      return;
    }

    const layoutKey = `${window.innerWidth}x${window.innerHeight}:${this.boardFullscreen}`;
    if (!forceMeasure && layoutKey === this.lastBoardLayoutKey && this.cachedBoardWidth > 0) {
      grid.style.width = `${this.cachedBoardWidth}px`;
      grid.style.height = `${this.cachedBoardHeight}px`;
      return;
    }

    const frame = grid.closest<HTMLElement>('.board-frame');
    if (!frame) return;

    const prevW = grid.style.width;
    const prevH = grid.style.height;
    grid.style.width = '0px';
    grid.style.height = '0px';
    const pad = this.boardFullscreen ? 12 : 16;
    const availH = Math.max(140, frame.clientHeight - pad);
    const availW = Math.max(260, frame.clientWidth - pad);
    const boardH = Math.min(availH, availW / 2);
    const boardW = boardH * 2;
    this.cachedBoardWidth = Math.floor(boardW);
    this.cachedBoardHeight = Math.floor(boardH);
    this.lastBoardLayoutKey = layoutKey;

    if (prevW !== `${this.cachedBoardWidth}px` || prevH !== `${this.cachedBoardHeight}px`) {
      grid.style.width = `${this.cachedBoardWidth}px`;
      grid.style.height = `${this.cachedBoardHeight}px`;
    } else {
      grid.style.width = prevW;
      grid.style.height = prevH;
    }
  }

  private renderHeader(state: ControllerViewState): string {
    return `
      <header class="top-bar">
        <div class="brand">
          <div class="brand-seal">暗</div>
          <div class="brand-text">
            <h1>台灣暗棋</h1>
            <span>經典標準規則 ・ 單機 ＆ 線上對戰</span>
          </div>
        </div>
        <div class="top-actions">
          ${
            state.mode !== 'lobby'
              ? `<button class="btn btn-sm btn-primary" data-action="toggle-fullscreen">${this.boardFullscreen ? '退出全螢幕' : '⛶ 全螢幕'}</button>`
              : ''
          }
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

  private renderLobby(state: ControllerViewState): string {
    return `
      <main class="lobby-stage" style="background-image: url('${lobbyBgUrl}');">
        <div class="lobby-vignette"></div>

        <div class="lobby-floating-actions">
          <button class="icon-fab" data-action="open-rules" aria-label="規則說明" title="規則說明">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.8" />
              <path d="M9.6 9.3a2.6 2.6 0 1 1 4.1 2.1c-.9.6-1.7 1.1-1.7 2.2v.4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />
              <circle cx="12" cy="17.2" r="1.15" fill="currentColor" />
            </svg>
          </button>
          <button class="icon-fab" data-action="toggle-mute" aria-label="音效開關" title="音效開關">
            ${
              state.soundMuted
                ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M16 9l5 6m0-6l-5 6" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`
                : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.8a8.5 8.5 0 0 1 0 12.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`
            }
          </button>
        </div>

        <div class="lobby-content">
          <div class="lobby-emblem-wrap">
            <div class="lobby-emblem">
              <span>暗</span>
            </div>
            <h1 class="lobby-title">台灣暗棋</h1>
            <p class="lobby-subtitle">經典棋藝 ・ 對弈天下</p>
          </div>

          ${
            state.resumableMatch
              ? `
                <div class="resume-banner">
                  <div class="resume-info">
                    <strong>偵測到未結束對局</strong>
                    <span>房號 ${escapeHtml(state.resumableMatch.roomId)} ・ 已進行 ${state.resumableMatch.actions.length} 手</span>
                  </div>
                  <div class="resume-actions">
                    <button type="button" class="btn btn-sm btn-primary" data-action="resume-match">回到原房間</button>
                    <button type="button" class="btn btn-sm" data-action="discard-match">放棄</button>
                  </div>
                </div>
              `
              : ''
          }

          <nav class="graphic-menu" aria-label="選擇遊戲模式">
            <button class="graphic-tile tile-ai" data-action="open-ai-modal">
              <div class="tile-icon-wrap">
                <svg class="tile-svg" viewBox="0 0 64 64" aria-hidden="true">
                  <circle cx="32" cy="34" r="21" fill="url(#aiDiscGrad)" stroke="#f0c980" stroke-width="2.5" />
                  <circle cx="32" cy="34" r="16" fill="none" stroke="#b91c1c" stroke-width="1.6" stroke-dasharray="3 2" />
                  <rect x="21" y="25" width="22" height="17" rx="5" fill="#1b3b33" stroke="#f0c980" stroke-width="2" />
                  <circle cx="27.5" cy="33.5" r="2.7" fill="#5eead4" />
                  <circle cx="36.5" cy="33.5" r="2.7" fill="#5eead4" />
                  <line x1="32" y1="25" x2="32" y2="17" stroke="#f0c980" stroke-width="2.4" stroke-linecap="round" />
                  <circle cx="32" cy="14" r="3.4" fill="#f0c980" />
                  <path d="M27 38.5h10" stroke="#f0c980" stroke-width="2" stroke-linecap="round" />
                  <defs>
                    <radialGradient id="aiDiscGrad" cx="35%" cy="30%" r="70%">
                      <stop offset="0%" stop-color="#fff8e7" />
                      <stop offset="100%" stop-color="#c9a66b" />
                    </radialGradient>
                  </defs>
                </svg>
              </div>
              <span class="tile-label">人機對戰</span>
              <span class="tile-badge">AI</span>
            </button>

            <button class="graphic-tile tile-local" data-action="start-local">
              <div class="tile-icon-wrap">
                <svg class="tile-svg" viewBox="0 0 64 64" aria-hidden="true">
                  <circle cx="23" cy="35" r="16.5" fill="url(#pRedGrad)" stroke="#991b1b" stroke-width="2.2" />
                  <circle cx="23" cy="35" r="12" fill="none" stroke="#b91c1c" stroke-width="1.5" />
                  <text x="23" y="41" text-anchor="middle" fill="#b91c1c" font-family="Noto Serif TC, serif" font-weight="900" font-size="16">帥</text>
                  <circle cx="41" cy="29" r="16.5" fill="url(#pBlackGrad)" stroke="#1f2937" stroke-width="2.2" />
                  <circle cx="41" cy="29" r="12" fill="none" stroke="#18202c" stroke-width="1.5" />
                  <text x="41" y="35" text-anchor="middle" fill="#18202c" font-family="Noto Serif TC, serif" font-weight="900" font-size="16">將</text>
                  <defs>
                    <radialGradient id="pRedGrad" cx="32%" cy="28%" r="72%">
                      <stop offset="0%" stop-color="#fffaf0" />
                      <stop offset="100%" stop-color="#d7b680" />
                    </radialGradient>
                    <radialGradient id="pBlackGrad" cx="32%" cy="28%" r="72%">
                      <stop offset="0%" stop-color="#fffdf7" />
                      <stop offset="100%" stop-color="#cdb17f" />
                    </radialGradient>
                  </defs>
                </svg>
              </div>
              <span class="tile-label">雙人對戰</span>
              <span class="tile-badge">2P</span>
            </button>

            <button class="graphic-tile tile-online" data-action="open-online-modal">
              <div class="tile-icon-wrap">
                <svg class="tile-svg" viewBox="0 0 64 64" aria-hidden="true">
                  <path d="M12 24a26 26 0 0 1 40 0" fill="none" stroke="rgba(240,201,128,0.45)" stroke-width="2.4" stroke-linecap="round" />
                  <path d="M18 30a18 18 0 0 1 28 0" fill="none" stroke="rgba(94,234,212,0.85)" stroke-width="2.6" stroke-linecap="round" />
                  <circle cx="32" cy="40" r="16" fill="url(#netDiscGrad)" stroke="#d9b672" stroke-width="2.4" />
                  <ellipse cx="32" cy="40" rx="7" ry="15" fill="none" stroke="#f0c980" stroke-width="1.4" opacity="0.8" />
                  <line x1="17" y1="40" x2="47" y2="40" stroke="#f0c980" stroke-width="1.4" opacity="0.8" />
                  <line x1="19" y1="33" x2="45" y2="33" stroke="#f0c980" stroke-width="1.2" opacity="0.6" />
                  <line x1="19" y1="47" x2="45" y2="47" stroke="#f0c980" stroke-width="1.2" opacity="0.6" />
                  <circle cx="32" cy="20" r="3" fill="#5eead4" />
                  <defs>
                    <radialGradient id="netDiscGrad" cx="35%" cy="28%" r="72%">
                      <stop offset="0%" stop-color="#2e6b5b" />
                      <stop offset="100%" stop-color="#0f2c25" />
                    </radialGradient>
                  </defs>
                </svg>
              </div>
              <span class="tile-label">連網對戰</span>
              <span class="tile-badge badge-live">線上</span>
            </button>
          </nav>
        </div>
      </main>
    `;
  }

  private renderAiSetupModal(): string {
    return `
      <div class="modal-backdrop" data-action="close-lobby-modal">
        <div class="modal-card setup-sheet">
          <div class="sheet-header">
            <h3>人機對戰設定</h3>
            <button type="button" class="sheet-close" data-action="close-lobby-modal" aria-label="關閉">✕</button>
          </div>
          <div class="field-group">
            <label>電腦難度</label>
            <div class="pill-grid cols-3">
              ${(['easy', 'medium', 'hard'] as const)
                .map(
                  (d) => `
                    <button
                      type="button"
                      class="choice-pill ${this.selectedAiDiff === d ? 'active' : ''}"
                      data-action="pick-ai-diff"
                      data-value="${d}"
                    >${d === 'easy' ? '初級' : d === 'medium' ? '中級' : '困難'}</button>
                  `
                )
                .join('')}
            </div>
          </div>
          <div class="field-group">
            <label>先後手</label>
            <div class="pill-grid cols-2">
              <button
                type="button"
                class="choice-pill ${this.selectedHumanSeat === 0 ? 'active' : ''}"
                data-action="pick-human-seat"
                data-value="0"
              >玩家先手</button>
              <button
                type="button"
                class="choice-pill ${this.selectedHumanSeat === 1 ? 'active' : ''}"
                data-action="pick-human-seat"
                data-value="1"
              >電腦先手</button>
            </div>
          </div>
          <button type="button" class="btn btn-primary btn-lg" data-action="start-ai">立即開局</button>
        </div>
      </div>
    `;
  }

  private renderOnlineSetupModal(state: ControllerViewState): string {
    return `
      <div class="modal-backdrop" data-action="close-lobby-modal">
        <div class="modal-card setup-sheet online-sheet" id="online-setup-sheet">
          <div class="sheet-header">
            <h3>線上連網對戰</h3>
            <button type="button" class="sheet-close" data-action="close-lobby-modal" aria-label="關閉">✕</button>
          </div>

          <div class="field-group">
            <label for="online-nick">您的玩家名稱</label>
            <input id="online-nick" class="input" data-bind="nickname" maxlength="16" value="${escapeHtml(this.nickname)}" placeholder="輸入您的名稱" />
          </div>

          <div class="open-rooms-box">
            <div class="open-rooms-header">
              <span class="open-rooms-title">目前缺人的房間</span>
              <div class="open-rooms-meta">
                <span id="open-rooms-status" class="open-rooms-status">${this.renderOpenRoomsStatusText(state)}</span>
                <button type="button" class="btn-refresh" data-action="refresh-rooms" title="重新整理">↻ 刷新</button>
              </div>
            </div>
            <div id="open-rooms-body" class="open-rooms-list">
              ${this.renderOpenRoomsListBody(state)}
            </div>
          </div>

          <div class="field-group">
            <label>建立房間類型</label>
            <div class="pill-grid cols-2">
              <button
                type="button"
                class="choice-pill ${!this.createRoomPrivate ? 'active' : ''}"
                data-action="pick-room-type"
                data-value="public"
              >🌐 公開房</button>
              <button
                type="button"
                class="choice-pill ${this.createRoomPrivate ? 'active' : ''}"
                data-action="pick-room-type"
                data-value="private"
              >🔒 私人房</button>
            </div>
          </div>

          <button type="button" class="btn btn-primary btn-lg" data-action="create-room">
            ${this.createRoomPrivate ? '＋ 建立私人房（產生房號）' : '＋ 建立公開房'}
          </button>

          <div class="divider-label">或輸入私人房號加入</div>
          <div class="row-inline">
            <input
              id="join-room-code"
              class="input room-input"
              data-bind="joinRoomCode"
              maxlength="8"
              value="${escapeHtml(this.joinRoomCode)}"
              placeholder="6 碼房號"
            />
            <button type="button" class="btn" data-action="join-room">加入</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderOpenRoomsStatusText(state: ControllerViewState): string {
    if (state.lobbyStatus === 'connecting' || state.lobbyStatus === 'reconnecting') {
      return '搜尋房間中...';
    }
    if (state.lobbyStatus === 'error') {
      return '連線失敗，請點刷新';
    }
    if (state.lobbyStatus === 'connected') {
      return `等待中 ${state.openRooms.length} 間`;
    }
    return '準備中...';
  }

  private renderOpenRoomsListBody(state: ControllerViewState): string {
    if (state.lobbyStatus === 'connecting') {
      return `<div class="open-rooms-empty">正在搜尋目前開放的房間...</div>`;
    }
    if (state.lobbyStatus === 'error') {
      return `<div class="open-rooms-empty">無法連上對戰大廳，請檢查網路後點「刷新」。</div>`;
    }
    if (state.openRooms.length === 0) {
      return `<div class="open-rooms-empty">目前沒有缺人的房間，按下方「建立新房間」開局等人挑戰吧！</div>`;
    }
    return state.openRooms
      .map(
        (room) => `
          <div class="open-room-item">
            <div class="open-room-info">
              <div class="open-room-avatar">棋</div>
              <div class="open-room-text">
                <span class="open-room-host">${escapeHtml(room.hostName)}</span>
                <span class="open-room-sub">公開房 ・ 缺 1 人</span>
              </div>
            </div>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              data-action="join-listed-room"
              data-room="${escapeHtml(room.roomId)}"
              data-line="${escapeHtml(room.brokerId)}"
            >參戰</button>
          </div>
        `
      )
      .join('');
  }

  private renderTurnTimerPill(sec: number | null): string {
    if (sec === null) return '';
    const tier = sec <= 5 ? 'timer-urgent' : sec <= 10 ? 'timer-warn' : 'timer-normal';
    return `
      <span class="turn-timer-pill ${tier}" data-turn-timer="1" aria-label="剩餘思考時間 ${sec} 秒">
        <svg class="turn-timer-icon" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="13" r="8" fill="none" stroke="currentColor" stroke-width="2" />
          <path d="M12 9v4l2.8 1.8M9 2h6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span class="turn-timer-val">${sec}s</span>
      </span>
    `;
  }

  private updateTurnTimerNodes(sec: number | null): void {
    const nodes = this.root.querySelectorAll<HTMLElement>('[data-turn-timer]');
    if (nodes.length === 0) return;
    if (sec === null) {
      nodes.forEach((n) => {
        n.style.display = 'none';
      });
      return;
    }
    const tier = sec <= 5 ? 'timer-urgent' : sec <= 10 ? 'timer-warn' : 'timer-normal';
    nodes.forEach((n) => {
      n.style.display = '';
      n.classList.remove('timer-normal', 'timer-warn', 'timer-urgent');
      n.classList.add(tier);
      const val = n.querySelector<HTMLElement>('.turn-timer-val');
      if (val) val.textContent = `${sec}s`;
    });
  }

  private renderGame(state: ControllerViewState): string {
    const snap = state.snapshot;
    const seat0Name = this.getSeatLabel(state, 0);
    const seat1Name = this.getSeatLabel(state, 1);
    const turnText = this.getTurnStatusText(state);

    return `
      ${state.online ? this.renderOnlineBanner(state) : ''}
      ${
        state.online &&
        state.online.phase === 'playing' &&
        snap.status === 'ongoing' &&
        state.online.disconnectRemainingSec !== null
          ? `
            <div class="disconnect-bar">
              <span>⚠️ 對手「${escapeHtml(state.online.opponentName)}」${state.online.opponentState === 'away' ? '暫時離開畫面' : '連線中斷'}，等待返回中...</span>
              <strong id="disconnect-sec">剩餘 ${state.online.disconnectRemainingSec} 秒</strong>
            </div>
          `
          : ''
      }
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
        ${
          this.boardFullscreen
            ? `
              <div class="fs-floating-bar">
                <div class="fs-turn-wrap">
                  <span class="fs-turn">${escapeHtml(turnText)}</span>
                  ${snap.status === 'ongoing' ? this.renderTurnTimerPill(state.turnRemainingSec) : ''}
                </div>
                <button type="button" class="btn btn-sm fs-exit-btn" data-action="toggle-fullscreen">🗗 退出全螢幕</button>
              </div>
            `
            : ''
        }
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
            <div class="turn-status-group">
              <div class="turn-indicator">${escapeHtml(turnText)}</div>
              ${snap.status === 'ongoing' ? this.renderTurnTimerPill(state.turnRemainingSec) : ''}
            </div>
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
    const connText =
      o.connectionStatus === 'connected'
        ? '連線正常'
        : o.connectionStatus === 'error'
          ? '連線中斷'
          : '連線中...';
    const oppClass =
      o.opponentState === 'online'
        ? 'online'
        : o.opponentState === 'away'
          ? ''
          : 'offline';
    const oppLabel =
      o.opponentState === 'online'
        ? '（在線）'
        : o.opponentState === 'away'
          ? '（暫離）'
          : '（離線）';

    return `
      <div class="online-banner">
        <div class="room-code-badge">
          ${
            o.isPrivate
              ? `
                <span>私人房號</span>
                <span class="room-code-value">${escapeHtml(o.roomId || '------')}</span>
                ${o.roomId ? `<button class="btn btn-sm" data-action="copy-invite">📋 邀請好友</button>` : ''}
              `
              : `<span>🌐 公開對戰房</span>`
          }
        </div>
        <div class="controls-group">
          <span class="conn-pill">
            <span class="conn-dot ${connClass}"></span>
            ${connText}
          </span>
          <span class="conn-pill">
            <span class="conn-dot ${oppClass}"></span>
            對手：${escapeHtml(o.opponentName)}${oppLabel}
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
    const animateFlipIdx =
      last && last.isFlip && last.ply !== this.lastAnimatedFlipPly ? last.to : -1;
    if (animateFlipIdx !== -1 && last) {
      this.lastAnimatedFlipPly = last.ply;
    }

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
        pieceHtml = `
          <div class="piece-slot">
            <div class="piece face-down"></div>
          </div>
        `;
      } else if (val >= 1 && val <= 14) {
        const meta = PIECE_TABLE[val];
        const flipAnimClass = idx === animateFlipIdx ? 'just-flipped' : '';
        pieceHtml = `
          <div class="piece-slot">
            <div class="piece revealed ${meta.color} ${flipAnimClass}">
              <div class="piece-inner">
                <span class="piece-ring"></span>
                <span class="piece-char">${meta.char}</span>
              </div>
            </div>
          </div>
        `;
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
        >
          ${pieceHtml}
        </div>
      `);
    }

    const sizeStyle =
      this.cachedBoardWidth > 0 && (this.boardFullscreen || (window.innerWidth > window.innerHeight && window.innerHeight <= 620))
        ? ` style="width: ${this.cachedBoardWidth}px; height: ${this.cachedBoardHeight}px;"`
        : '';
    return `<div class="board-grid"${sizeStyle}>${cellsHtml.join('')}</div>`;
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
              ? o.isPrivate
                ? `等待好友加入私人房 ${escapeHtml(o.roomId)}`
                : '公開房等待對手參戰中...'
              : o.phase === 'error'
                ? '連線發生問題'
                : '連線準備中...'
          }</h3>
          <p>${escapeHtml(o.phaseDetail)}</p>
          ${
            o.phase === 'waiting_opponent' && o.isPrivate && o.roomId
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
              ? '對手離線逾時判負'
              : snap.endReason === 'turn_timeout'
                ? '落子逾時判負'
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
        <div class="modal-card">
          <h3>台灣暗棋標準規則</h3>
          <p>本遊戲採用台灣傳統標準暗棋規則：</p>
          <ul>
            <li><strong>開局定色</strong>：4×8 共 32 枚棋子背面朝上覆蓋，先手翻開的第一顆棋子顏色即為其陣營。</li>
            <li><strong>回合動作</strong>：每回合三選一：翻開任一暗棋、將己方明棋上下左右走一格至空格、或依規吃子（單回合限吃一子，無連吃、不可吃暗棋）。</li>
            <li><strong>標準階級</strong>：帥/將 &gt; 仕/士 &gt; 相/象 &gt; 俥/車 &gt; 傌/馬 &gt; 炮/包 &gt; 兵/卒（大吃小、同級互吃）。</li>
            <li><strong>兵帥相剋</strong>：兵/卒可吃將/帥；但將/帥<strong>不能</strong>吃兵/卒，兵/卒亦不能吃炮/包。</li>
            <li><strong>炮隔山打牛</strong>：炮/包不可鄰格吃子，必須在直線隔著<strong>恰好一顆</strong>任意棋子（明/暗、敵/我皆可）跳吃後方敵方明棋，大小通吃。</li>
            <li><strong>勝負與和局</strong>：對手全滅或無合法步可走即勝；雙方合計連續 60 步無吃子則判和。</li>
          </ul>
          <p><strong>線上公平洗牌</strong>：連線對戰時由雙方共同亂數決定牌局，任何一方皆無法單獨預知或操控發牌。</p>
          <button type="button" class="btn btn-primary" data-action="close-rules">知道了</button>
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
    if (bind === 'nickname') {
      this.nickname = el.value;
      saveNickname(el.value);
    }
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
        if (actionEl.classList.contains('modal-backdrop') && target !== actionEl) return;
        this.showRulesModal = false;
        this.render(this.controller.getViewState());
        break;
      case 'toggle-mute':
        this.controller.toggleMute();
        break;
      case 'toggle-fullscreen':
        this.setBoardFullscreen(!this.boardFullscreen);
        break;
      case 'open-ai-modal':
        this.lobbyModal = 'ai';
        this.render(this.controller.getViewState());
        break;
      case 'open-online-modal':
        this.lobbyModal = 'online';
        this.render(this.controller.getViewState());
        this.controller.startLobbyDirectory();
        break;
      case 'close-lobby-modal':
        if (actionEl.classList.contains('modal-backdrop') && target !== actionEl) return;
        this.lobbyModal = 'none';
        void this.controller.stopLobbyDirectory();
        this.render(this.controller.getViewState());
        break;
      case 'refresh-rooms':
        this.controller.refreshLobbyDirectory();
        break;
      case 'pick-room-type': {
        this.createRoomPrivate = actionEl.dataset.value === 'private';
        this.render(this.controller.getViewState(), true);
        break;
      }
      case 'join-listed-room': {
        const listedRoom = actionEl.dataset.room?.trim().toUpperCase();
        const lineId = actionEl.dataset.line || this.selectedBrokerId;
        if (!listedRoom) return;
        this.lobbyModal = 'none';
        void this.controller
          .joinOnlineRoom(listedRoom, this.nickname, lineId, false)
          .catch(() => {});
        break;
      }
      case 'pick-ai-diff': {
        const val = actionEl.dataset.value;
        if (val === 'easy' || val === 'medium' || val === 'hard') {
          this.selectedAiDiff = val;
          this.render(this.controller.getViewState());
        }
        break;
      }
      case 'pick-human-seat': {
        const val = actionEl.dataset.value;
        this.selectedHumanSeat = (val === '1' ? 1 : 0) as Seat;
        this.render(this.controller.getViewState());
        break;
      }
      case 'back-lobby': {
        this.lobbyModal = 'none';
        void this.controller.stopLobbyDirectory();
        const st = this.controller.getViewState();
        const preserve =
          st.mode === 'online' &&
          st.online?.phase === 'playing' &&
          st.snapshot.status === 'ongoing';
        void this.controller.returnToLobby(preserve);
        break;
      }
      case 'resume-match':
        void this.controller.resumeSavedMatch();
        break;
      case 'discard-match':
        this.controller.discardSavedMatch();
        break;
      case 'start-ai':
        this.lobbyModal = 'none';
        void this.controller.stopLobbyDirectory();
        void this.controller.startAiGame(this.selectedAiDiff, this.selectedHumanSeat);
        break;
      case 'start-local':
        this.lobbyModal = 'none';
        void this.controller.stopLobbyDirectory();
        void this.controller.startLocalGame();
        break;
      case 'create-room':
        this.lobbyModal = 'none';
        void this.controller
          .createOnlineRoom(this.nickname, this.selectedBrokerId, this.createRoomPrivate)
          .catch(() => {});
        break;
      case 'join-room':
        if (!this.joinRoomCode.trim()) {
          this.controller.notify('請先輸入 6 碼房間代號');
          return;
        }
        this.lobbyModal = 'none';
        void this.controller
          .joinOnlineRoom(this.joinRoomCode, this.nickname, this.selectedBrokerId, true)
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
      const hostLabel = state.online?.myName || this.nickname || '棋友';
      const shareMessage = `來下一盤台灣暗棋！\n房主：${hostLabel}\n房間代號：${roomId}\n點此加入：darkchess://join?room=${roomId}`;
      window.AndroidBridge.copyText?.(roomId);
      window.AndroidBridge.shareText('邀請你玩台灣暗棋', shareMessage);
      this.controller.notify(`已複製房號 ${roomId} 並開啟分享`);
      return;
    }

    const url = new URL(window.location.href);
    url.searchParams.set('room', roomId);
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
