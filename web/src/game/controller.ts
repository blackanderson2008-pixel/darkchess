import { AiClient } from '../ai/aiClient';
import { SoundEffects } from '../audio/sound';
import {
  BanqiEngineAdapter,
  decodeAction,
  encodeAction,
} from '../engine/banqiAdapter';
import {
  CELL_FACE_DOWN,
  PIECE_TABLE,
  type AiDifficulty,
  type BanqiWasmModule,
  type GameSnapshot,
  type MoveRecord,
  type Seat,
} from '../engine/types';
import { LobbyDirectory } from '../net/lobbyDirectory';
import { MqttJsBus } from '../net/mqttBus';
import { MqttSession, type RoomPhase } from '../net/mqttSession';
import {
  generateRandomHex,
  type BusConnectionStatus,
  type MqttBrokerConfig,
  type OpenRoomInfo,
} from '../net/protocol';

export type GameMode = 'lobby' | 'ai' | 'local' | 'online';

const ACTIVE_MATCH_KEY = 'ag_banqi_active_match_v1';
const HEARTBEAT_SILENCE_MS = 10_000;
const DISCONNECT_TIMEOUT_SEC = 30;
const RESUME_MAX_AGE_MS = 90_000;
const TURN_TIME_LIMIT_SEC = 30;
const OPPONENT_TURN_GRACE_MS = 2_000;
const MOVE_RESEND_DELAY_MS = 2_200;
const SYNC_RETRY_DELAY_MS = 2_500;
const SYNC_TIMEOUT_MS = 5_500;
const SYNC_THROTTLE_MS = 2_000;

export interface SavedMatchRecord {
  role: 'host' | 'guest';
  roomId: string;
  matchId: string;
  gameSeed: string;
  hostSeat: Seat;
  mySeat: Seat;
  nickname: string;
  hostName: string;
  guestName: string;
  brokerId: string;
  actions: number[];
  turnStartedAtMs?: number;
  updatedAtMs: number;
}

export interface OnlineUiState {
  role: 'host' | 'guest';
  roomId: string;
  isPrivate: boolean;
  phase: RoomPhase;
  phaseDetail: string;
  connectionStatus: BusConnectionStatus;
  brokerName: string;
  mySeat: Seat;
  myName: string;
  opponentName: string;
  opponentOnline: boolean;
  opponentState: 'online' | 'away' | 'offline';
  disconnectRemainingSec: number | null;
  incomingDrawOffer: boolean;
  outgoingDrawOffer: boolean;
}

export interface ControllerViewState {
  mode: GameMode;
  snapshot: GameSnapshot;
  history: MoveRecord[];
  selectedSquare: number | null;
  legalTargets: number[];
  hintAction: number | null;
  aiDifficulty: AiDifficulty;
  humanSeatInAi: Seat;
  aiThinking: boolean;
  canUndo: boolean;
  soundMuted: boolean;
  toast: string | null;
  online: OnlineUiState | null;
  openRooms: OpenRoomInfo[];
  lobbyStatus: BusConnectionStatus;
  resumableMatch: SavedMatchRecord | null;
  turnRemainingSec: number | null;
}

type Listener = (state: ControllerViewState) => void;

export class GameController {
  private readonly engine: BanqiEngineAdapter;
  private readonly aiClient: AiClient;
  readonly sound: SoundEffects;

  private mode: GameMode = 'lobby';
  private aiDifficulty: AiDifficulty = 'medium';
  private humanSeatInAi: Seat = 0;
  private aiThinking = false;
  private aiRunToken = 0;

  private selectedSquare: number | null = null;
  private hintAction: number | null = null;
  private toast: string | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  private session: MqttSession | null = null;
  private onlineState: OnlineUiState | null = null;
  private activeMatchMeta: Omit<SavedMatchRecord, 'actions' | 'updatedAtMs'> | null = null;
  private lobbyDir: LobbyDirectory | null = null;
  private openRooms: OpenRoomInfo[] = [];
  private lobbyStatus: BusConnectionStatus = 'disconnected';
  private lastOpponentBeatMs = 0;
  private disconnectDeadlineMs: number | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private isSyncing = false;
  private syncRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private moveResendTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSyncReqMs = 0;
  private lastSyncPushMs = 0;
  private turnStartedAtMs: number | null = null;
  private turnRemainingSec: number | null = null;
  private turnTimer: ReturnType<typeof setInterval> | null = null;

  private listeners = new Set<Listener>();

  constructor(wasmMod: BanqiWasmModule) {
    this.engine = new BanqiEngineAdapter(wasmMod, generateRandomHex(8));
    this.aiClient = new AiClient(this.engine);
    this.sound = new SoundEffects();

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (this.mode === 'online' && this.session) {
          this.session.setAppVisibility(document.hidden);
        }
      });
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getViewState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getViewState(): ControllerViewState {
    const snapshot = this.engine.getSnapshot();
    const legalTargets =
      this.selectedSquare !== null ? this.engine.getLegalTargetsFrom(this.selectedSquare) : [];

    return {
      mode: this.mode,
      snapshot,
      history: this.engine.getHistory(),
      selectedSquare: this.selectedSquare,
      legalTargets,
      hintAction: this.hintAction,
      aiDifficulty: this.aiDifficulty,
      humanSeatInAi: this.humanSeatInAi,
      aiThinking: this.aiThinking,
      canUndo:
        (this.mode === 'local' || this.mode === 'ai') &&
        !this.aiThinking &&
        this.engine.canUndo(),
      soundMuted: this.sound.isMuted(),
      toast: this.toast,
      online: this.onlineState ? { ...this.onlineState } : null,
      openRooms: [...this.openRooms],
      lobbyStatus: this.lobbyStatus,
      resumableMatch: this.mode === 'lobby' ? this.loadSavedMatch() : null,
      turnRemainingSec: this.turnRemainingSec,
    };
  }

  discardSavedMatch(): void {
    const saved = this.loadSavedMatch();
    this.clearSavedMatch();
    this.emit();

    // Immediately notify the opponent that we forfeited/abandoned so they don't wait 30s
    if (saved) {
      void this.notifyAbandonedMatch(saved);
    }
  }

  private async notifyAbandonedMatch(saved: SavedMatchRecord): Promise<void> {
    const bus = new MqttJsBus();
    const clientId = `agb_drop_${generateRandomHex(4)}`;
    const topic = `ag-banqi/v1/rooms/${saved.roomId}/control`;
    try {
      await bus.connect({
        clientId,
        preferredBrokerId: saved.brokerId,
        onMessage: () => {},
        onStatusChange: () => {},
      });
      await bus.publish(
        topic,
        JSON.stringify({
          type: 'RESIGN',
          senderId: clientId,
          matchId: saved.matchId,
        }),
        { qos: 1 }
      );
      await new Promise((r) => setTimeout(r, 200));
    } catch {
      // ignore if offline; opponent's timeout fallback still handles it
    } finally {
      await bus.disconnect();
    }
  }

  async resumeSavedMatch(): Promise<void> {
    const saved = this.loadSavedMatch();
    if (!saved) {
      this.showToast('找不到可恢復的對局（可能已逾時結束）');
      this.emit();
      return;
    }

    this.cancelAi();
    await this.stopLobbyDirectory();
    await this.cleanupOnline(false);

    this.mode = 'online';
    this.selectedSquare = null;
    this.hintAction = null;
    this.engine.replayFromActions(saved.gameSeed, saved.actions);

    this.activeMatchMeta = {
      role: saved.role,
      roomId: saved.roomId,
      matchId: saved.matchId,
      gameSeed: saved.gameSeed,
      hostSeat: saved.hostSeat,
      mySeat: saved.mySeat,
      nickname: saved.nickname,
      hostName: saved.hostName,
      guestName: saved.guestName,
      brokerId: saved.brokerId,
    };

    const opponentName = saved.role === 'host' ? saved.guestName : saved.hostName;
    this.onlineState = {
      role: saved.role,
      roomId: saved.roomId,
      isPrivate: true,
      phase: 'connecting',
      phaseDetail: '正在回到原對局...',
      connectionStatus: 'connecting',
      brokerName: '',
      mySeat: saved.mySeat,
      myName: saved.nickname,
      opponentName,
      opponentOnline: true,
      opponentState: 'online',
      disconnectRemainingSec: null,
      incomingDrawOffer: false,
      outgoingDrawOffer: false,
    };
    this.emit();

    const session = this.buildSession(saved.nickname);
    this.session = session;
    try {
      const { broker } = await session.resumeRoom({
        role: saved.role,
        roomId: saved.roomId,
        matchId: saved.matchId,
        gameSeed: saved.gameSeed,
        hostSeat: saved.hostSeat,
        nickname: saved.nickname,
        hostName: saved.hostName,
        guestName: saved.guestName,
        preferredBrokerId: saved.brokerId,
        lastPly: saved.actions.length,
      });
      if (this.onlineState) {
        this.onlineState.brokerName = broker.name;
      }
      this.startWatchdog();
      this.startTurnTimer(saved.turnStartedAtMs ?? Date.now());
      this.showToast(`已回到房號 ${saved.roomId}，正在同步最新盤面...`);
      this.emit();
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : '無法回到原對局');
      this.emit();
    }
  }

  startLobbyDirectory(): void {
    if (this.lobbyDir) {
      void this.lobbyDir.refresh();
      return;
    }
    const dir = new LobbyDirectory(new MqttJsBus(), {
      onUpdate: (rooms, status) => {
        this.openRooms = rooms;
        this.lobbyStatus = status;
        this.emit();
      },
    });
    this.lobbyDir = dir;
    void dir.start();
  }

  refreshLobbyDirectory(): void {
    if (!this.lobbyDir) {
      this.startLobbyDirectory();
      return;
    }
    void this.lobbyDir.refresh();
  }

  async stopLobbyDirectory(): Promise<void> {
    const dir = this.lobbyDir;
    this.lobbyDir = null;
    this.openRooms = [];
    this.lobbyStatus = 'disconnected';
    if (dir) {
      await dir.stop();
    }
  }

  toggleMute(): void {
    this.sound.toggleMute();
    this.emit();
  }

  notify(message: string): void {
    this.showToast(message);
    this.emit();
  }

  async returnToLobby(preserveForResume = false): Promise<void> {
    this.cancelAi();
    this.stopWatchdog();
    this.stopTurnTimer();
    if (!preserveForResume) {
      this.clearSavedMatch();
    }
    if (this.session) {
      await this.session.leave();
      this.session = null;
    }
    this.onlineState = null;
    this.activeMatchMeta = null;
    this.selectedSquare = null;
    this.hintAction = null;
    this.mode = 'lobby';
    this.emit();
  }

  async startLocalGame(): Promise<void> {
    await this.cleanupOnline();
    this.cancelAi();
    this.mode = 'local';
    this.selectedSquare = null;
    this.hintAction = null;
    this.engine.reset(generateRandomHex(12));
    this.startTurnTimer(Date.now());
    this.showToast('本機雙人對戰開始，先手請翻開第一顆棋！');
    this.emit();
  }

  async startAiGame(difficulty: AiDifficulty, humanSeat: Seat = 0): Promise<void> {
    await this.cleanupOnline();
    this.cancelAi();
    this.mode = 'ai';
    this.aiDifficulty = difficulty;
    this.humanSeatInAi = humanSeat;
    this.selectedSquare = null;
    this.hintAction = null;
    this.engine.reset(generateRandomHex(12));
    this.startTurnTimer(Date.now());
    this.showToast(
      humanSeat === 0 ? '人機對戰開始，您執先手請翻棋！' : '人機對戰開始，電腦執先手思考中...'
    );
    this.emit();
    this.maybeTriggerAiTurn();
  }

  async createOnlineRoom(
    nickname: string,
    preferredBrokerId?: string,
    isPrivate = false
  ): Promise<string> {
    this.cancelAi();
    await this.stopLobbyDirectory();
    await this.cleanupOnline();
    this.mode = 'online';
    this.selectedSquare = null;
    this.hintAction = null;

    const myName = nickname.trim() || '房主';
    this.onlineState = {
      role: 'host',
      roomId: '',
      isPrivate,
      phase: 'connecting',
      phaseDetail: '正在連線至對戰大廳...',
      connectionStatus: 'connecting',
      brokerName: '',
      mySeat: 0,
      myName,
      opponentName: '等待對手加入...',
      opponentOnline: false,
      opponentState: 'offline',
      disconnectRemainingSec: null,
      incomingDrawOffer: false,
      outgoingDrawOffer: false,
    };
    this.emit();

    const session = this.buildSession(myName);
    this.session = session;
    try {
      const { roomId, broker } = await session.createRoom({
        nickname: myName,
        preferredBrokerId,
        isPrivate,
      });
      if (this.onlineState) {
        this.onlineState.roomId = roomId;
        this.onlineState.brokerName = broker.name;
      }
      this.emit();
      return roomId;
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : '建立房間失敗');
      this.emit();
      throw err;
    }
  }

  async joinOnlineRoom(
    roomId: string,
    nickname: string,
    preferredBrokerId?: string,
    isPrivate = false
  ): Promise<void> {
    this.cancelAi();
    await this.stopLobbyDirectory();
    await this.cleanupOnline();
    this.mode = 'online';
    this.selectedSquare = null;
    this.hintAction = null;

    const myName = nickname.trim() || '訪客';
    const cleanRoom = roomId.trim().toUpperCase();
    this.onlineState = {
      role: 'guest',
      roomId: cleanRoom,
      isPrivate,
      phase: 'connecting',
      phaseDetail: '正在連線至對戰大廳...',
      connectionStatus: 'connecting',
      brokerName: '',
      mySeat: 1,
      myName,
      opponentName: '連線房主中...',
      opponentOnline: false,
      opponentState: 'offline',
      disconnectRemainingSec: null,
      incomingDrawOffer: false,
      outgoingDrawOffer: false,
    };
    this.emit();

    const session = this.buildSession(myName);
    this.session = session;
    try {
      const { broker } = await session.joinRoom({
        roomId: cleanRoom,
        nickname: myName,
        preferredBrokerId,
      });
      if (this.onlineState) {
        this.onlineState.brokerName = broker.name;
      }
      this.emit();
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : '加入房間失敗');
      this.emit();
      throw err;
    }
  }

  /**
   * Handle user clicking a board square (0..31).
   * All legality is checked exclusively by the `banqi` WASM engine adapter.
   */
  handleSquareClick(squareIndex: number): void {
    const snap = this.engine.getSnapshot();
    if (snap.status !== 'ongoing') return;
    if (!this.isLocalUserTurn(snap)) return;

    const cellValue = snap.cells[squareIndex];

    // 1. If a piece is already selected and clicking a legal target -> execute move/capture
    if (this.selectedSquare !== null) {
      if (this.selectedSquare === squareIndex) {
        this.selectedSquare = null;
        this.emit();
        return;
      }
      const candidateAction = encodeAction(this.selectedSquare, squareIndex);
      if (this.engine.isActionLegal(candidateAction)) {
        this.executeLocalAction(candidateAction);
        return;
      }
    }

    // 2. Clicking a face-down piece -> flip directly
    if (cellValue === CELL_FACE_DOWN) {
      const flipAction = encodeAction(squareIndex, squareIndex);
      if (this.engine.isActionLegal(flipAction)) {
        this.executeLocalAction(flipAction);
      }
      return;
    }

    // 3. Clicking own revealed piece -> select it if it has at least one legal move
    if (cellValue >= 1 && cellValue <= 14) {
      const myColorCode = snap.playerColors[snap.turnSeat];
      const meta = PIECE_TABLE[cellValue];
      if (meta && meta.colorCode === myColorCode) {
        const targets = this.engine.getLegalTargetsFrom(squareIndex);
        if (targets.length > 0) {
          this.selectedSquare = squareIndex;
          this.emit();
        } else {
          this.selectedSquare = null;
          this.showToast('這顆棋子目前沒有合法步可走');
          this.emit();
        }
        return;
      }
    }

    // Otherwise clear selection
    if (this.selectedSquare !== null) {
      this.selectedSquare = null;
      this.emit();
    }
  }

  undo(): void {
    if (this.mode === 'online' || this.aiThinking || !this.engine.canUndo()) return;
    this.selectedSquare = null;
    this.hintAction = null;
    if (this.mode === 'ai') {
      // Undo back to human's previous turn (2 plies if possible, or 1 if human just moved/ended)
      const snap = this.engine.getSnapshot();
      const steps = snap.turnSeat === this.humanSeatInAi && snap.ply >= 2 ? 2 : 1;
      this.engine.undo(steps);
    } else {
      this.engine.undo(1);
    }
    this.startTurnTimer(Date.now());
    this.emit();
  }

  async requestHint(): Promise<void> {
    if (this.mode === 'online') return;
    const snap = this.engine.getSnapshot();
    if (snap.status !== 'ongoing' || !this.isLocalUserTurn(snap) || this.aiThinking) return;

    this.aiThinking = true;
    this.emit();
    const token = ++this.aiRunToken;
    try {
      const res = await this.aiClient.getHint(snap.rawState);
      if (token !== this.aiRunToken) return;
      this.hintAction = res.action;
      const { from, isFlip } = decodeAction(res.action);
      if (!isFlip) {
        this.selectedSquare = from;
      }
      this.showToast(isFlip ? '建議：翻開標記的暗棋' : '建議：移動高亮標記的棋子');
    } catch (err) {
      if (err instanceof Error && err.message !== 'CANCELLED') {
        this.showToast('提示計算失敗');
      }
    } finally {
      if (token === this.aiRunToken) {
        this.aiThinking = false;
        this.emit();
      }
    }
  }

  resign(): void {
    const snap = this.engine.getSnapshot();
    if (snap.status !== 'ongoing') return;

    if (this.mode === 'online' && this.onlineState && this.session) {
      const winner = (1 - this.onlineState.mySeat) as Seat;
      this.stopTurnTimer();
      this.engine.forceEnd('win', winner, 'resign');
      void this.session.sendResign();
      this.showToast('您已認輸');
      this.emit();
      return;
    }

    if (this.mode === 'ai') {
      this.cancelAi();
      this.stopTurnTimer();
      const winner = (1 - this.humanSeatInAi) as Seat;
      this.engine.forceEnd('win', winner, 'resign');
      this.showToast('您已認輸');
      this.emit();
      return;
    }

    if (this.mode === 'local') {
      this.stopTurnTimer();
      const winner = (1 - snap.turnSeat) as Seat;
      this.engine.forceEnd('win', winner, 'resign');
      this.showToast('本回合方已認輸');
      this.emit();
    }
  }

  offerDraw(): void {
    if (this.mode !== 'online' || !this.onlineState || !this.session) return;
    if (this.engine.getSnapshot().status !== 'ongoing') return;
    this.onlineState.outgoingDrawOffer = true;
    void this.session.sendDrawOffer();
    this.showToast('已向對手提出和局請求');
    this.emit();
  }

  respondDrawOffer(accept: boolean): void {
    if (this.mode !== 'online' || !this.onlineState || !this.session) return;
    this.onlineState.incomingDrawOffer = false;
    void this.session.sendDrawResponse(accept);
    if (accept) {
      this.stopTurnTimer();
      this.engine.forceEnd('draw', null, 'agreement');
      this.showToast('雙方協議和局');
    } else {
      this.showToast('已婉拒和局請求');
    }
    this.emit();
  }

  requestRematch(): void {
    if (this.mode === 'online' && this.session) {
      void this.session.requestRematch();
      this.showToast('正在請求開新局（交換先後手）...');
      this.emit();
    } else if (this.mode === 'ai') {
      void this.startAiGame(this.aiDifficulty, (1 - this.humanSeatInAi) as Seat);
    } else if (this.mode === 'local') {
      void this.startLocalGame();
    }
  }

  requestOnlineSync(): void {
    if (this.mode !== 'online' || !this.session) return;
    this.beginSyncRequest(this.engine.getSnapshot().ply, false);
    this.showToast('已向對手請求同步最新盤面...');
  }

  private beginSyncRequest(lastPly: number, throttled = true): void {
    if (this.mode !== 'online' || !this.session) return;
    if (this.engine.getSnapshot().status !== 'ongoing') return;
    const now = Date.now();
    if (throttled && now - this.lastSyncReqMs < SYNC_THROTTLE_MS) return;
    this.lastSyncReqMs = now;

    this.isSyncing = true;
    this.clearSyncTimers();
    void this.session.requestSync(lastPly);

    this.syncRetryTimer = setTimeout(() => {
      if (this.isSyncing && this.mode === 'online' && this.session && this.engine.getSnapshot().status === 'ongoing') {
        void this.session.requestSync(this.engine.getSnapshot().ply);
      }
    }, SYNC_RETRY_DELAY_MS);

    this.syncTimeoutTimer = setTimeout(() => {
      if (this.isSyncing) {
        this.isSyncing = false;
        this.clearSyncTimers();
        this.emit();
      }
    }, SYNC_TIMEOUT_MS);
  }

  private clearSyncTimers(): void {
    if (this.syncRetryTimer) {
      clearTimeout(this.syncRetryTimer);
      this.syncRetryTimer = null;
    }
    if (this.syncTimeoutTimer) {
      clearTimeout(this.syncTimeoutTimer);
      this.syncTimeoutTimer = null;
    }
  }

  private clearMoveResendTimer(): void {
    if (this.moveResendTimer) {
      clearTimeout(this.moveResendTimer);
      this.moveResendTimer = null;
    }
  }

  private executeLocalAction(action: number): void {
    const { snapshot, record } = this.engine.applyAction(action);
    this.selectedSquare = null;
    this.hintAction = null;
    this.playSoundForRecord(record, snapshot);

    if (this.mode === 'online' && this.session) {
      if (this.onlineState) {
        this.onlineState.incomingDrawOffer = false;
      }
      if (snapshot.status !== 'ongoing') {
        this.clearSavedMatch();
        this.stopWatchdog();
        this.stopTurnTimer();
      } else {
        this.startTurnTimer(Date.now());
        this.persistSavedMatch();
      }
      this.clearMoveResendTimer();
      const sentPly = record.ply;
      const sentHash = snapshot.stateHash;
      const expectedNextPly = snapshot.ply;
      void this.session.sendMove(sentPly, action, sentHash);

      // Safe single resend in case this move packet was dropped in transit
      if (snapshot.status === 'ongoing') {
        this.moveResendTimer = setTimeout(() => {
          this.moveResendTimer = null;
          if (
            this.mode === 'online' &&
            this.session &&
            this.onlineState?.phase === 'playing' &&
            this.engine.getSnapshot().status === 'ongoing' &&
            this.engine.getSnapshot().ply === expectedNextPly
          ) {
            void this.session.sendMove(sentPly, action, sentHash);
          }
        }, MOVE_RESEND_DELAY_MS);
      }
    } else if (snapshot.status !== 'ongoing') {
      this.stopTurnTimer();
    } else {
      this.startTurnTimer(Date.now());
    }

    this.emit();

    if (this.mode === 'ai') {
      this.maybeTriggerAiTurn();
    }
  }

  private isLocalUserTurn(snap: GameSnapshot): boolean {
    if (this.mode === 'local') return true;
    if (this.mode === 'ai') return snap.turnSeat === this.humanSeatInAi && !this.aiThinking;
    if (this.mode === 'online') {
      return (
        this.onlineState?.phase === 'playing' &&
        !this.isSyncing &&
        snap.turnSeat === this.onlineState.mySeat
      );
    }
    return false;
  }

  private maybeTriggerAiTurn(): void {
    if (this.mode !== 'ai') return;
    const snap = this.engine.getSnapshot();
    if (snap.status !== 'ongoing') return;
    if (snap.turnSeat === this.humanSeatInAi) return;

    this.aiThinking = true;
    this.emit();
    const token = ++this.aiRunToken;

    void (async () => {
      try {
        // Brief natural delay so human can read their own flip/move before AI responds
        await new Promise((r) => setTimeout(r, 260));
        if (token !== this.aiRunToken || this.mode !== 'ai') return;

        const currentSnap = this.engine.getSnapshot();
        const choice = await this.aiClient.chooseMove(currentSnap.rawState, this.aiDifficulty);
        if (token !== this.aiRunToken || this.mode !== 'ai') return;

        const { snapshot, record } = this.engine.applyAction(choice.action);
        this.playSoundForRecord(record, snapshot);
        if (snapshot.status !== 'ongoing') {
          this.stopTurnTimer();
        } else {
          this.startTurnTimer(Date.now());
        }
      } catch (err) {
        if (err instanceof Error && err.message !== 'CANCELLED') {
          this.showToast('AI 思考發生錯誤');
        }
      } finally {
        if (token === this.aiRunToken) {
          this.aiThinking = false;
          this.emit();
        }
      }
    })();
  }

  private cancelAi(): void {
    this.aiRunToken++;
    this.aiThinking = false;
    this.aiClient.cancelAll();
  }

  private buildSession(myName: string): MqttSession {
    return new MqttSession(new MqttJsBus(), {
      onPhaseChange: (phase, detail) => {
        if (!this.onlineState) return;
        this.onlineState.phase = phase;
        if (detail) this.onlineState.phaseDetail = detail;
        this.emit();
      },
      onConnectionChange: (status: BusConnectionStatus, broker?: MqttBrokerConfig, error?: string) => {
        if (!this.onlineState) return;
        this.onlineState.connectionStatus = status;
        if (broker) this.onlineState.brokerName = broker.name;
        if (error) this.onlineState.phaseDetail = error;
        this.emit();
      },
      getLocalProgress: () => {
        const snap = this.engine.getSnapshot();
        return {
          ply: snap.ply,
          stateHash: snap.stateHash,
          actions: this.engine.getActionHistory(),
        };
      },
      onOpponentPresence: (online, opponentName, presenceState) => {
        if (!this.onlineState) return;
        // Once the match has already ended (e.g. OPPONENT_TIMEOUT), do not overwrite opponent status
        if (this.onlineState.phase === 'playing' && this.engine.getSnapshot().status !== 'ongoing') {
          return;
        }
        const effective = presenceState ?? (online ? 'online' : 'offline');
        const prev = this.onlineState.opponentState;
        const nameChanged = this.onlineState.opponentName !== opponentName;
        this.onlineState.opponentOnline = effective === 'online';
        this.onlineState.opponentState = effective;
        this.onlineState.opponentName = opponentName;

        let changed = prev !== effective || nameChanged;

        if (this.onlineState.phase === 'playing' && this.engine.getSnapshot().status === 'ongoing') {
          if (effective === 'online') {
            this.lastOpponentBeatMs = Date.now();
            if (this.disconnectDeadlineMs !== null) {
              this.disconnectDeadlineMs = null;
              this.onlineState.disconnectRemainingSec = null;
              this.showToast(`${opponentName} 已回到對局！`);
              changed = true;
            }
          } else if (prev !== effective && this.disconnectDeadlineMs === null) {
            this.beginDisconnectCountdown(
              effective === 'away'
                ? `${opponentName} 暫時離開畫面，${DISCONNECT_TIMEOUT_SEC} 秒未返回將判勝`
                : `${opponentName} 連線中斷，${DISCONNECT_TIMEOUT_SEC} 秒未重連將判勝`
            );
            changed = true;
          }
        }
        // Skip unnecessary full re-render on steady-state 4-second online heartbeats
        if (changed) {
          this.emit();
        }
      },
      onOpponentHeartbeat: (ts, oppPly, oppHash) => {
        if (!this.onlineState || this.engine.getSnapshot().status !== 'ongoing') return;
        this.lastOpponentBeatMs = Math.max(this.lastOpponentBeatMs, ts, Date.now());
        if (this.disconnectDeadlineMs !== null) {
          this.disconnectDeadlineMs = null;
          this.onlineState.opponentOnline = true;
          this.onlineState.opponentState = 'online';
          this.onlineState.disconnectRemainingSec = null;
          this.showToast(`${this.onlineState.opponentName} 已重新連線！`);
          this.emit();
        }

        // Heartbeat self-healing: detect and repair any dropped moves or state divergence
        if (this.onlineState.phase === 'playing' && typeof oppPly === 'number') {
          const snap = this.engine.getSnapshot();
          const now = Date.now();
          if (oppPly > snap.ply) {
            this.beginSyncRequest(snap.ply, true);
          } else if (oppPly < snap.ply) {
            if (now - this.lastSyncPushMs >= SYNC_THROTTLE_MS) {
              this.lastSyncPushMs = now;
              void this.session?.sendSyncResponse(this.engine.getActionHistory());
            }
          } else if (oppHash && oppHash !== snap.stateHash) {
            this.beginSyncRequest(snap.ply, true);
          }
        }
      },
      onMatchStart: (payload) => {
        this.engine.reset(payload.gameSeed);
        this.selectedSquare = null;
        this.hintAction = null;
        if (this.onlineState) {
          this.onlineState.mySeat = payload.mySeat;
          this.onlineState.myName = myName;
          this.onlineState.opponentName =
            this.onlineState.role === 'host' ? payload.guestName : payload.hostName;
          this.onlineState.opponentOnline = true;
          this.onlineState.opponentState = 'online';
          this.onlineState.disconnectRemainingSec = null;
          this.onlineState.incomingDrawOffer = false;
          this.onlineState.outgoingDrawOffer = false;
          this.activeMatchMeta = {
            role: this.onlineState.role,
            roomId: this.onlineState.roomId,
            matchId: payload.matchId,
            gameSeed: payload.gameSeed,
            hostSeat: payload.hostSeat,
            mySeat: payload.mySeat,
            nickname: myName,
            hostName: payload.hostName,
            guestName: payload.guestName,
            brokerId: this.session?.getActiveBroker()?.id ?? 'line1',
          };
          this.persistSavedMatch();
          this.startWatchdog();
          this.startTurnTimer(Date.now());
        }
        this.showToast(
          payload.mySeat === 0 ? '對局開始！您執先手，請翻第一顆棋' : '對局開始！對手執先手，請稍候'
        );
        this.emit();
      },
      onRemoteMove: (msg) => {
        const snap = this.engine.getSnapshot();
        if (snap.status !== 'ongoing') return;
        this.lastOpponentBeatMs = Date.now();
        if (this.disconnectDeadlineMs !== null && this.onlineState) {
          this.disconnectDeadlineMs = null;
          this.onlineState.disconnectRemainingSec = null;
          this.onlineState.opponentOnline = true;
          this.onlineState.opponentState = 'online';
        }
        // Silently deduplicate resent older moves
        if (msg.ply < snap.ply) return;
        if (msg.ply > snap.ply) {
          this.beginSyncRequest(snap.ply, true);
          return;
        }
        if (!this.engine.isActionLegal(msg.action)) {
          this.showToast('收到對手非法著法，正在重新同步盤面...');
          this.beginSyncRequest(snap.ply, false);
          return;
        }
        this.clearMoveResendTimer();
        const { snapshot, record } = this.engine.applyAction(msg.action);
        this.playSoundForRecord(record, snapshot);
        if (snapshot.status !== 'ongoing') {
          this.clearSavedMatch();
          this.stopWatchdog();
          this.stopTurnTimer();
        } else {
          this.startTurnTimer(Date.now());
          this.persistSavedMatch();
        }
        if (snapshot.stateHash !== msg.stateHash) {
          this.showToast('盤面校驗碼不一致，自動同步中...');
          this.beginSyncRequest(snapshot.ply, false);
        }
        this.emit();
      },
      onRemoteResign: () => {
        if (!this.onlineState || this.engine.getSnapshot().status !== 'ongoing') return;
        this.stopTurnTimer();
        this.sound.playWin();
        const oppName = this.onlineState.opponentName;
        void this.returnToLobby(false).then(() => {
          this.showToast(`對手「${oppName}」已放棄對局，您獲勝！`);
          this.emit();
        });
      },
      onRemoteTurnTimeout: () => {
        if (!this.onlineState || this.engine.getSnapshot().status !== 'ongoing') return;
        this.stopWatchdog();
        this.stopTurnTimer();
        this.clearSavedMatch();
        this.engine.forceEnd('win', this.onlineState.mySeat, 'turn_timeout');
        this.sound.playWin();
        this.showToast(`對手「${this.onlineState.opponentName}」落子逾時，恭喜您獲勝！`);
        this.emit();
      },
      onRemoteDrawOffer: () => {
        if (!this.onlineState || this.engine.getSnapshot().status !== 'ongoing') return;
        this.onlineState.incomingDrawOffer = true;
        this.showToast('對手提議和局');
        this.emit();
      },
      onRemoteDrawAccept: () => {
        if (!this.onlineState || this.engine.getSnapshot().status !== 'ongoing') return;
        this.clearSavedMatch();
        this.stopWatchdog();
        this.stopTurnTimer();
        this.onlineState.outgoingDrawOffer = false;
        this.engine.forceEnd('draw', null, 'agreement');
        this.showToast('對手同意和局！');
        this.emit();
      },
      onRemoteDrawDecline: () => {
        if (!this.onlineState) return;
        this.onlineState.outgoingDrawOffer = false;
        this.showToast('對手婉拒了和局提議');
        this.emit();
      },
      onSyncRequested: () => {
        // Do not answer sync requests or mutate state once match has already ended
        if (this.engine.getSnapshot().status !== 'ongoing') return;
        void this.session?.sendSyncResponse(this.engine.getActionHistory());
      },
      onSyncReceived: (payload) => {
        // Do not overwrite ended match or opponent presence status with stale sync packets
        if (this.engine.getSnapshot().status !== 'ongoing') return;
        this.isSyncing = false;
        this.clearSyncTimers();
        this.engine.replayFromActions(payload.gameSeed, payload.actions ?? []);
        this.selectedSquare = null;
        this.lastOpponentBeatMs = Date.now();
        this.disconnectDeadlineMs = null;
        if (this.onlineState) {
          this.onlineState.mySeat = payload.mySeat;
          this.onlineState.disconnectRemainingSec = null;
        }
        this.persistSavedMatch();
        this.showToast('盤面已與對手完成同步');
        this.emit();
      },
      onSecurityWarning: (warning) => {
        this.showToast(warning);
        this.emit();
      },
    });
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    this.lastOpponentBeatMs = Date.now();
    this.disconnectDeadlineMs = null;
    this.watchdogTimer = setInterval(() => {
      if (this.mode !== 'online' || !this.onlineState || this.onlineState.phase !== 'playing') {
        return;
      }
      if (this.engine.getSnapshot().status !== 'ongoing') {
        this.stopWatchdog();
        return;
      }

      const now = Date.now();
      if (this.disconnectDeadlineMs === null) {
        if (now - this.lastOpponentBeatMs >= HEARTBEAT_SILENCE_MS) {
          this.onlineState.opponentOnline = false;
          this.onlineState.opponentState = 'offline';
          this.beginDisconnectCountdown(
            `${this.onlineState.opponentName} 無回應，${DISCONNECT_TIMEOUT_SEC} 秒未返回將判勝`
          );
          this.emit();
        }
      } else {
        const remaining = Math.max(0, Math.ceil((this.disconnectDeadlineMs - now) / 1000));
        this.onlineState.disconnectRemainingSec = remaining;
        if (remaining <= 0) {
          const winner = this.onlineState.mySeat;
          this.stopWatchdog();
          this.stopTurnTimer();
          this.clearSavedMatch();
          this.engine.forceEnd('win', winner, 'disconnect');
          this.sound.playWin();
          this.showToast('對手離線逾時，恭喜您獲勝！');
        }
        this.emit();
      }
    }, 1000);
  }

  private beginDisconnectCountdown(toastMsg: string): void {
    this.disconnectDeadlineMs = Date.now() + DISCONNECT_TIMEOUT_SEC * 1000;
    if (this.onlineState) {
      this.onlineState.disconnectRemainingSec = DISCONNECT_TIMEOUT_SEC;
    }
    this.showToast(toastMsg);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.disconnectDeadlineMs = null;
    this.isSyncing = false;
    this.clearSyncTimers();
    this.clearMoveResendTimer();
  }

  private startTurnTimer(startedAtMs: number): void {
    this.stopTurnTimer();
    this.turnStartedAtMs = startedAtMs;
    const elapsedInit = Math.max(0, Date.now() - startedAtMs);
    this.turnRemainingSec = Math.max(0, Math.ceil((TURN_TIME_LIMIT_SEC * 1000 - elapsedInit) / 1000));

    this.turnTimer = setInterval(() => {
      if (this.mode === 'lobby') {
        this.stopTurnTimer();
        return;
      }
      const snap = this.engine.getSnapshot();
      if (snap.status !== 'ongoing') {
        this.stopTurnTimer();
        return;
      }
      if (this.mode === 'online' && this.onlineState?.phase !== 'playing') {
        return;
      }
      // Do not penalize the human if AI is actively thinking
      if (this.mode === 'ai' && snap.turnSeat !== this.humanSeatInAi) {
        return;
      }

      const elapsedMs = Math.max(0, Date.now() - (this.turnStartedAtMs ?? Date.now()));
      const nextRemaining = Math.max(0, Math.ceil((TURN_TIME_LIMIT_SEC * 1000 - elapsedMs) / 1000));
      const changed = nextRemaining !== this.turnRemainingSec;
      this.turnRemainingSec = nextRemaining;

      const isMyTurn = this.mode === 'online' ? snap.turnSeat === this.onlineState?.mySeat : true;
      const limitMs =
        this.mode === 'online' && !isMyTurn
          ? TURN_TIME_LIMIT_SEC * 1000 + OPPONENT_TURN_GRACE_MS
          : TURN_TIME_LIMIT_SEC * 1000;

      if (elapsedMs >= limitMs) {
        this.stopTurnTimer();
        this.stopWatchdog();
        this.clearSavedMatch();
        const winner = (1 - snap.turnSeat) as Seat;
        this.engine.forceEnd('win', winner, 'turn_timeout');
        if (this.mode === 'online') {
          if (isMyTurn) {
            void this.session?.sendTurnTimeout();
            this.showToast('落子逾時，本局判負');
          } else {
            this.sound.playWin();
            this.showToast(`對手「${this.onlineState?.opponentName ?? '對手'}」落子逾時，恭喜您獲勝！`);
          }
        } else {
          this.sound.playWin();
          this.showToast('落子逾時，回合結束');
        }
        this.emit();
        return;
      }

      if (changed) {
        this.emit();
      }
    }, 250);
  }

  private stopTurnTimer(): void {
    if (this.turnTimer) {
      clearInterval(this.turnTimer);
      this.turnTimer = null;
    }
    this.turnStartedAtMs = null;
    this.turnRemainingSec = null;
  }

  private persistSavedMatch(): void {
    if (!this.activeMatchMeta || typeof localStorage === 'undefined') return;
    const record: SavedMatchRecord = {
      ...this.activeMatchMeta,
      actions: this.engine.getActionHistory(),
      turnStartedAtMs: this.turnStartedAtMs ?? Date.now(),
      updatedAtMs: Date.now(),
    };
    try {
      localStorage.setItem(ACTIVE_MATCH_KEY, JSON.stringify(record));
    } catch {
      // ignore storage quota failures
    }
  }

  private loadSavedMatch(): SavedMatchRecord | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem(ACTIVE_MATCH_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as SavedMatchRecord;
      if (!parsed || !parsed.roomId || !parsed.matchId || !parsed.gameSeed) return null;
      if (Date.now() - (parsed.updatedAtMs || 0) > RESUME_MAX_AGE_MS) {
        this.clearSavedMatch();
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private clearSavedMatch(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem(ACTIVE_MATCH_KEY);
    } catch {
      // ignore
    }
  }

  private async cleanupOnline(clearSaved = true): Promise<void> {
    this.stopWatchdog();
    this.stopTurnTimer();
    if (clearSaved) {
      this.clearSavedMatch();
    }
    if (this.session) {
      await this.session.leave();
      this.session = null;
    }
    this.onlineState = null;
    this.activeMatchMeta = null;
  }

  private playSoundForRecord(record: MoveRecord, snapshot: GameSnapshot): void {
    if (snapshot.status === 'win') {
      this.sound.playWin();
    } else if (record.isFlip) {
      this.sound.playFlip();
    } else if (record.capturedPieceId) {
      this.sound.playCapture();
    } else {
      this.sound.playMove();
    }
  }

  private showToast(msg: string): void {
    this.toast = msg;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = null;
      this.emit();
    }, 3600);
  }

  private emit(): void {
    const view = this.getViewState();
    for (const listener of this.listeners) {
      listener(view);
    }
  }
}
