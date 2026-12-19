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
import { MqttJsBus } from '../net/mqttBus';
import { MqttSession, type RoomPhase } from '../net/mqttSession';
import {
  generateRandomHex,
  type BusConnectionStatus,
  type MqttBrokerConfig,
} from '../net/protocol';

export type GameMode = 'lobby' | 'ai' | 'local' | 'online';

export interface OnlineUiState {
  role: 'host' | 'guest';
  roomId: string;
  phase: RoomPhase;
  phaseDetail: string;
  connectionStatus: BusConnectionStatus;
  brokerName: string;
  mySeat: Seat;
  myName: string;
  opponentName: string;
  opponentOnline: boolean;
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

  private listeners = new Set<Listener>();

  constructor(wasmMod: BanqiWasmModule) {
    this.engine = new BanqiEngineAdapter(wasmMod, generateRandomHex(8));
    this.aiClient = new AiClient(this.engine);
    this.sound = new SoundEffects();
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
    };
  }

  toggleMute(): void {
    this.sound.toggleMute();
    this.emit();
  }

  notify(message: string): void {
    this.showToast(message);
    this.emit();
  }

  async returnToLobby(): Promise<void> {
    this.cancelAi();
    if (this.session) {
      await this.session.leave();
      this.session = null;
    }
    this.onlineState = null;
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
    this.showToast(
      humanSeat === 0 ? '人機對戰開始，您執先手請翻棋！' : '人機對戰開始，電腦執先手思考中...'
    );
    this.emit();
    this.maybeTriggerAiTurn();
  }

  async createOnlineRoom(nickname: string, preferredBrokerId?: string): Promise<string> {
    this.cancelAi();
    await this.cleanupOnline();
    this.mode = 'online';
    this.selectedSquare = null;
    this.hintAction = null;

    const myName = nickname.trim() || '房主';
    this.onlineState = {
      role: 'host',
      roomId: '',
      phase: 'connecting',
      phaseDetail: '正在連線公開 MQTT 伺服器...',
      connectionStatus: 'connecting',
      brokerName: '',
      mySeat: 0,
      myName,
      opponentName: '等待對手加入...',
      opponentOnline: false,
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
    preferredBrokerId?: string
  ): Promise<void> {
    this.cancelAi();
    await this.cleanupOnline();
    this.mode = 'online';
    this.selectedSquare = null;
    this.hintAction = null;

    const myName = nickname.trim() || '訪客';
    const cleanRoom = roomId.trim().toUpperCase();
    this.onlineState = {
      role: 'guest',
      roomId: cleanRoom,
      phase: 'connecting',
      phaseDetail: '正在連線公開 MQTT 伺服器...',
      connectionStatus: 'connecting',
      brokerName: '',
      mySeat: 1,
      myName,
      opponentName: '連線房主中...',
      opponentOnline: false,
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
      this.engine.forceEnd('win', winner, 'resign');
      void this.session.sendResign();
      this.showToast('您已認輸');
      this.emit();
      return;
    }

    if (this.mode === 'ai') {
      this.cancelAi();
      const winner = (1 - this.humanSeatInAi) as Seat;
      this.engine.forceEnd('win', winner, 'resign');
      this.showToast('您已認輸');
      this.emit();
      return;
    }

    if (this.mode === 'local') {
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
    void this.session.requestSync(this.engine.getSnapshot().ply);
    this.showToast('已向對手請求同步最新盤面...');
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
      void this.session.sendMove(record.ply, action, snapshot.stateHash);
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
        this.onlineState?.phase === 'playing' && snap.turnSeat === this.onlineState.mySeat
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
      onOpponentPresence: (online, opponentName) => {
        if (!this.onlineState) return;
        this.onlineState.opponentOnline = online;
        this.onlineState.opponentName = opponentName;
        if (this.onlineState.phase === 'playing') {
          this.showToast(online ? `${opponentName} 已連線` : `${opponentName} 似乎斷線了，等待重連中...`);
        }
        this.emit();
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
          this.onlineState.incomingDrawOffer = false;
          this.onlineState.outgoingDrawOffer = false;
        }
        this.showToast(
          payload.mySeat === 0 ? '對局開始！您執先手，請翻第一顆棋' : '對局開始！對手執先手，請稍候'
        );
        this.emit();
      },
      onRemoteMove: (msg) => {
        const snap = this.engine.getSnapshot();
        if (snap.status !== 'ongoing') return;
        if (msg.ply !== snap.ply) {
          // Out-of-order or missed ply -> request full replay sync
          void this.session?.requestSync(snap.ply);
          return;
        }
        if (!this.engine.isActionLegal(msg.action)) {
          this.showToast('收到對手非法著法，正在重新同步盤面...');
          void this.session?.requestSync(snap.ply);
          return;
        }
        const { snapshot, record } = this.engine.applyAction(msg.action);
        this.playSoundForRecord(record, snapshot);
        if (snapshot.stateHash !== msg.stateHash) {
          this.showToast('盤面校驗碼不一致，自動同步中...');
          void this.session?.requestSync(snapshot.ply);
        }
        this.emit();
      },
      onRemoteResign: () => {
        if (!this.onlineState || this.engine.getSnapshot().status !== 'ongoing') return;
        this.engine.forceEnd('win', this.onlineState.mySeat, 'resign');
        this.sound.playWin();
        this.showToast('對手已認輸，恭喜獲勝！');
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
        void this.session?.sendSyncResponse(this.engine.getActionHistory());
      },
      onSyncReceived: (payload) => {
        this.engine.replayFromActions(payload.gameSeed, payload.actions ?? []);
        this.selectedSquare = null;
        if (this.onlineState) {
          this.onlineState.mySeat = payload.mySeat;
        }
        this.showToast('盤面已與對手完成同步');
        this.emit();
      },
      onSecurityWarning: (warning) => {
        this.showToast(warning);
        this.emit();
      },
    });
  }

  private async cleanupOnline(): Promise<void> {
    if (this.session) {
      await this.session.leave();
      this.session = null;
    }
    this.onlineState = null;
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
