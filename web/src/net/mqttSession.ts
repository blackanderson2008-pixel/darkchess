import type { Seat } from '../engine/types';
import {
  generateRandomHex,
  generateRoomId,
  roomTopics,
  sha256Hex,
  type BusConnectionStatus,
  type ControlMessage,
  type MessageBus,
  type MoveMessage,
  type MqttBrokerConfig,
  type PresenceMessage,
  type SyncMessage,
} from './protocol';

export type SessionRole = 'host' | 'guest';

export type RoomPhase =
  | 'idle'
  | 'connecting'
  | 'waiting_opponent'
  | 'handshaking'
  | 'playing'
  | 'error';

export interface MatchStartPayload {
  matchId: string;
  gameSeed: string;
  mySeat: Seat;
  hostSeat: Seat;
  hostName: string;
  guestName: string;
  actions?: number[];
}

export interface MqttSessionCallbacks {
  onPhaseChange?: (phase: RoomPhase, detail?: string) => void;
  onConnectionChange?: (status: BusConnectionStatus, broker?: MqttBrokerConfig, error?: string) => void;
  onOpponentPresence?: (online: boolean, opponentName: string) => void;
  onMatchStart?: (payload: MatchStartPayload) => void;
  onRemoteMove?: (msg: MoveMessage) => void;
  onRemoteResign?: () => void;
  onRemoteDrawOffer?: () => void;
  onRemoteDrawAccept?: () => void;
  onRemoteDrawDecline?: () => void;
  onSyncRequested?: (lastPly: number) => void;
  onSyncReceived?: (payload: MatchStartPayload) => void;
  onSecurityWarning?: (message: string) => void;
}

/**
 * Manages an online Banqi room over a public MQTT broker:
 * - Room join / retry handshake
 * - Commit-Reveal shared seed derivation (neither side can rig the deal alone)
 * - LWT presence monitoring
 * - Move relay & reconnect state sync
 */
export class MqttSession {
  readonly clientId: string;
  private readonly bus: MessageBus;
  private readonly callbacks: MqttSessionCallbacks;

  private role: SessionRole = 'host';
  private roomId = '';
  private nickname = '玩家';
  private opponentId = '';
  private opponentName = '對手';
  private opponentOnline = false;
  private phase: RoomPhase = 'idle';

  // Active match & Commit-Reveal state
  private matchId = '';
  private hostSeat: Seat = 0;
  private nonceA = '';
  private expectedHashA = '';
  private nonceB = '';
  private gameSeed = '';
  private hostName = '';
  private guestName = '';

  private joinRetryTimer: ReturnType<typeof setInterval> | null = null;
  private activeBroker: MqttBrokerConfig | null = null;

  constructor(bus: MessageBus, callbacks: MqttSessionCallbacks, clientId?: string) {
    this.bus = bus;
    this.callbacks = callbacks;
    this.clientId = clientId ?? `agb_${generateRandomHex(6)}`;
  }

  getRoomId(): string {
    return this.roomId;
  }

  getRole(): SessionRole {
    return this.role;
  }

  getPhase(): RoomPhase {
    return this.phase;
  }

  getMatchId(): string {
    return this.matchId;
  }

  getActiveBroker(): MqttBrokerConfig | null {
    return this.activeBroker;
  }

  getMySeat(): Seat {
    return this.role === 'host' ? this.hostSeat : ((1 - this.hostSeat) as Seat);
  }

  isOpponentOnline(): boolean {
    return this.opponentOnline;
  }

  async createRoom(opts: {
    nickname: string;
    preferredBrokerId?: string;
    roomId?: string;
  }): Promise<{ roomId: string; broker: MqttBrokerConfig }> {
    const roomId = (opts.roomId ?? generateRoomId()).toUpperCase();
    await this.enterRoom('host', roomId, opts.nickname, opts.preferredBrokerId);
    return { roomId, broker: this.activeBroker! };
  }

  async joinRoom(opts: {
    roomId: string;
    nickname: string;
    preferredBrokerId?: string;
  }): Promise<{ roomId: string; broker: MqttBrokerConfig }> {
    const roomId = opts.roomId.trim().toUpperCase();
    if (!roomId) throw new Error('請輸入有效房號');
    await this.enterRoom('guest', roomId, opts.nickname, opts.preferredBrokerId);
    return { roomId, broker: this.activeBroker! };
  }

  async sendMove(ply: number, action: number, stateHash: string): Promise<void> {
    if (this.phase !== 'playing' || !this.matchId) return;
    const topics = roomTopics(this.roomId, this.clientId);
    const msg: MoveMessage = {
      type: 'MOVE',
      senderId: this.clientId,
      matchId: this.matchId,
      ply,
      action,
      stateHash,
    };
    await this.bus.publish(topics.moves, JSON.stringify(msg), { qos: 1 });
  }

  async sendResign(): Promise<void> {
    if (!this.matchId) return;
    await this.publishControl({
      type: 'RESIGN',
      senderId: this.clientId,
      matchId: this.matchId,
    });
  }

  async sendDrawOffer(): Promise<void> {
    if (!this.matchId) return;
    await this.publishControl({
      type: 'DRAW_OFFER',
      senderId: this.clientId,
      matchId: this.matchId,
    });
  }

  async sendDrawResponse(accept: boolean): Promise<void> {
    if (!this.matchId) return;
    await this.publishControl({
      type: accept ? 'DRAW_ACCEPT' : 'DRAW_DECLINE',
      senderId: this.clientId,
      matchId: this.matchId,
    });
  }

  async requestRematch(): Promise<void> {
    if (!this.roomId) return;
    if (this.role === 'host') {
      // Swap starting seat on rematch and initiate a fresh Commit-Reveal
      this.hostSeat = (1 - this.hostSeat) as Seat;
      await this.startHostCommit();
    } else {
      await this.publishControl({
        type: 'REMATCH_REQ',
        senderId: this.clientId,
        matchId: this.matchId,
      });
    }
  }

  async requestSync(lastPly: number): Promise<void> {
    if (!this.roomId || !this.matchId) return;
    const topics = roomTopics(this.roomId, this.clientId);
    const msg: SyncMessage = {
      type: 'SYNC_REQ',
      senderId: this.clientId,
      matchId: this.matchId,
      lastPly,
    };
    await this.bus.publish(topics.sync, JSON.stringify(msg), { qos: 1 });
  }

  async sendSyncResponse(actions: number[]): Promise<void> {
    if (!this.roomId || !this.matchId || !this.gameSeed) return;
    const topics = roomTopics(this.roomId, this.clientId);
    const msg: SyncMessage = {
      type: 'SYNC_RES',
      senderId: this.clientId,
      matchId: this.matchId,
      gameSeed: this.gameSeed,
      hostSeat: this.hostSeat,
      actions,
      hostName: this.hostName,
      guestName: this.guestName,
    };
    await this.bus.publish(topics.sync, JSON.stringify(msg), { qos: 1 });
  }

  async leave(): Promise<void> {
    this.stopJoinRetry();
    if (this.roomId) {
      const topics = roomTopics(this.roomId, this.clientId);
      const offlinePayload: PresenceMessage = {
        clientId: this.clientId,
        nickname: this.nickname,
        online: false,
        ts: Date.now(),
      };
      try {
        await this.bus.publish(topics.presence, JSON.stringify(offlinePayload), {
          qos: 1,
          retain: true,
        });
      } catch {
        // ignore publish failure during teardown
      }
    }
    await this.bus.disconnect();
    this.roomId = '';
    this.matchId = '';
    this.opponentId = '';
    this.opponentOnline = false;
    this.activeBroker = null;
    this.setPhase('idle');
  }

  private async enterRoom(
    role: SessionRole,
    roomId: string,
    nickname: string,
    preferredBrokerId?: string
  ): Promise<void> {
    await this.leave();
    this.role = role;
    this.roomId = roomId;
    this.nickname = nickname.trim() || (role === 'host' ? '房主' : '訪客');
    this.hostSeat = 0;
    this.opponentId = '';
    this.opponentOnline = false;
    this.setPhase('connecting', '正在連線公開 MQTT 伺服器...');

    const topics = roomTopics(roomId, this.clientId);
    const willPayload: PresenceMessage = {
      clientId: this.clientId,
      nickname: this.nickname,
      online: false,
      ts: Date.now(),
    };

    try {
      const broker = await this.bus.connect({
        clientId: this.clientId,
        preferredBrokerId,
        will: {
          topic: topics.presence,
          payload: JSON.stringify(willPayload),
          qos: 1,
          retain: true,
        },
        onMessage: (topic, payload) => {
          void this.handleIncoming(topic, payload);
        },
        onStatusChange: (status, b, err) => {
          if (b) this.activeBroker = b;
          this.callbacks.onConnectionChange?.(status, b, err);
          if (status === 'connected' && this.phase === 'playing' && this.matchId) {
            // Re-announce online presence after reconnect
            void this.publishPresence(true);
          }
        },
      });
      this.activeBroker = broker;
      await this.bus.subscribe(topics.wildcard);
      await this.publishPresence(true);

      if (role === 'host') {
        this.hostName = this.nickname;
        this.setPhase('waiting_opponent', `等待對手加入房號 ${roomId}`);
      } else {
        this.guestName = this.nickname;
        this.setPhase('handshaking', `正在向房號 ${roomId} 請求握手...`);
        await this.sendJoin();
        this.startJoinRetry();
      }
    } catch (err) {
      this.setPhase('error', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  private async publishPresence(online: boolean): Promise<void> {
    if (!this.roomId) return;
    const topics = roomTopics(this.roomId, this.clientId);
    const msg: PresenceMessage = {
      clientId: this.clientId,
      nickname: this.nickname,
      online,
      ts: Date.now(),
    };
    await this.bus.publish(topics.presence, JSON.stringify(msg), { qos: 1, retain: true });
  }

  private async publishControl(msg: ControlMessage): Promise<void> {
    const topics = roomTopics(this.roomId, this.clientId);
    await this.bus.publish(topics.control, JSON.stringify(msg), { qos: 1 });
  }

  private async sendJoin(): Promise<void> {
    await this.publishControl({
      type: 'JOIN',
      senderId: this.clientId,
      nickname: this.nickname,
      roomId: this.roomId,
    });
  }

  private startJoinRetry(): void {
    this.stopJoinRetry();
    this.joinRetryTimer = setInterval(() => {
      if (this.phase === 'handshaking' && this.role === 'guest') {
        void this.sendJoin();
      } else {
        this.stopJoinRetry();
      }
    }, 2500);
  }

  private stopJoinRetry(): void {
    if (this.joinRetryTimer) {
      clearInterval(this.joinRetryTimer);
      this.joinRetryTimer = null;
    }
  }

  private async startHostCommit(): Promise<void> {
    this.matchId = `m_${generateRandomHex(6)}`;
    this.nonceA = generateRandomHex(16);
    const hashA = await sha256Hex(this.nonceA);
    this.nonceB = '';
    this.gameSeed = '';
    this.setPhase('handshaking', '正在交換公平發牌種子 (Commit-Reveal)...');

    await this.publishControl({
      type: 'COMMIT',
      senderId: this.clientId,
      nickname: this.nickname,
      matchId: this.matchId,
      hashA,
      hostSeat: this.hostSeat,
    });
  }

  private async handleIncoming(topic: string, rawPayload: string): Promise<void> {
    if (!this.roomId) return;
    const topics = roomTopics(this.roomId, this.clientId);

    let data: unknown;
    try {
      data = JSON.parse(rawPayload);
    } catch {
      return;
    }

    if (topic.startsWith(topics.presencePrefix)) {
      const p = data as PresenceMessage;
      if (!p || p.clientId === this.clientId) return;
      if (this.opponentId && p.clientId !== this.opponentId) return;
      if (!this.opponentId && !p.online) return; // ignore stale offline wills from previous guests
      if (p.nickname) this.opponentName = p.nickname;
      this.opponentOnline = Boolean(p.online);
      this.callbacks.onOpponentPresence?.(this.opponentOnline, this.opponentName);
      return;
    }

    if (topic === topics.control) {
      await this.handleControl(data as ControlMessage);
      return;
    }

    if (topic === topics.moves) {
      const move = data as MoveMessage;
      if (!move || move.senderId === this.clientId) return;
      if (move.matchId !== this.matchId) return;
      this.callbacks.onRemoteMove?.(move);
      return;
    }

    if (topic === topics.sync) {
      this.handleSync(data as SyncMessage);
    }
  }

  private async handleControl(msg: ControlMessage): Promise<void> {
    if (!msg || msg.senderId === this.clientId) return;

    switch (msg.type) {
      case 'JOIN': {
        if (this.role !== 'host') return;
        // Accept first guest, or the same guest re-requesting handshake
        if (this.opponentId && this.opponentId !== msg.senderId && this.phase === 'playing') {
          return;
        }
        this.opponentId = msg.senderId;
        this.opponentName = msg.nickname || '訪客';
        this.guestName = this.opponentName;
        this.opponentOnline = true;
        this.callbacks.onOpponentPresence?.(true, this.opponentName);
        await this.startHostCommit();
        break;
      }

      case 'COMMIT': {
        if (this.role !== 'guest') return;
        this.stopJoinRetry();
        this.opponentId = msg.senderId;
        this.opponentName = msg.nickname || '房主';
        this.hostName = this.opponentName;
        this.opponentOnline = true;
        this.callbacks.onOpponentPresence?.(true, this.opponentName);

        this.matchId = msg.matchId;
        this.expectedHashA = msg.hashA;
        this.hostSeat = msg.hostSeat;
        this.nonceB = generateRandomHex(16);
        this.setPhase('handshaking', '已收到房主承諾雜湊，回傳己方亂數...');

        await this.publishControl({
          type: 'NONCE_B',
          senderId: this.clientId,
          nickname: this.nickname,
          matchId: this.matchId,
          nonceB: this.nonceB,
        });
        break;
      }

      case 'NONCE_B': {
        if (this.role !== 'host') return;
        if (msg.matchId !== this.matchId) return;
        this.opponentId = msg.senderId;
        this.opponentName = msg.nickname || this.opponentName;
        this.guestName = this.opponentName;
        this.nonceB = msg.nonceB;
        this.gameSeed = await sha256Hex(`${this.nonceA}:${this.nonceB}`);

        await this.publishControl({
          type: 'REVEAL_A',
          senderId: this.clientId,
          matchId: this.matchId,
          nonceA: this.nonceA,
        });

        this.setPhase('playing', '對局開始');
        this.callbacks.onMatchStart?.({
          matchId: this.matchId,
          gameSeed: this.gameSeed,
          mySeat: this.getMySeat(),
          hostSeat: this.hostSeat,
          hostName: this.hostName,
          guestName: this.guestName,
        });
        break;
      }

      case 'REVEAL_A': {
        if (this.role !== 'guest') return;
        if (msg.matchId !== this.matchId) return;
        const verifiedHash = await sha256Hex(msg.nonceA);
        if (verifiedHash !== this.expectedHashA) {
          this.callbacks.onSecurityWarning?.('偵測到發牌承諾雜湊不一致，已拒絕本局開局！');
          this.setPhase('error', '發牌驗證失敗（Commit-Reveal 不符）');
          return;
        }
        this.nonceA = msg.nonceA;
        this.gameSeed = await sha256Hex(`${this.nonceA}:${this.nonceB}`);
        const gameSeedHash = await sha256Hex(this.gameSeed);

        await this.publishControl({
          type: 'READY',
          senderId: this.clientId,
          matchId: this.matchId,
          gameSeedHash,
        });

        this.setPhase('playing', '對局開始');
        this.callbacks.onMatchStart?.({
          matchId: this.matchId,
          gameSeed: this.gameSeed,
          mySeat: this.getMySeat(),
          hostSeat: this.hostSeat,
          hostName: this.hostName,
          guestName: this.guestName,
        });
        break;
      }

      case 'READY': {
        // Optional confirmation from guest; match already started on host
        break;
      }

      case 'RESIGN': {
        if (msg.matchId === this.matchId) {
          this.callbacks.onRemoteResign?.();
        }
        break;
      }

      case 'DRAW_OFFER': {
        if (msg.matchId === this.matchId) {
          this.callbacks.onRemoteDrawOffer?.();
        }
        break;
      }

      case 'DRAW_ACCEPT': {
        if (msg.matchId === this.matchId) {
          this.callbacks.onRemoteDrawAccept?.();
        }
        break;
      }

      case 'DRAW_DECLINE': {
        if (msg.matchId === this.matchId) {
          this.callbacks.onRemoteDrawDecline?.();
        }
        break;
      }

      case 'REMATCH_REQ': {
        if (this.role === 'host') {
          this.hostSeat = (1 - this.hostSeat) as Seat;
          await this.startHostCommit();
        }
        break;
      }
    }
  }

  private handleSync(msg: SyncMessage): void {
    if (!msg || msg.senderId === this.clientId) return;
    if (msg.type === 'SYNC_REQ') {
      if (msg.matchId === this.matchId && this.phase === 'playing') {
        this.callbacks.onSyncRequested?.(msg.lastPly);
      }
    } else if (msg.type === 'SYNC_RES') {
      if (msg.matchId === this.matchId) {
        this.gameSeed = msg.gameSeed;
        this.hostSeat = msg.hostSeat;
        this.hostName = msg.hostName;
        this.guestName = msg.guestName;
        this.setPhase('playing', '已重新同步盤面');
        this.callbacks.onSyncReceived?.({
          matchId: msg.matchId,
          gameSeed: msg.gameSeed,
          mySeat: this.getMySeat(),
          hostSeat: msg.hostSeat,
          hostName: msg.hostName,
          guestName: msg.guestName,
          actions: msg.actions,
        });
      }
    }
  }

  private setPhase(phase: RoomPhase, detail?: string): void {
    this.phase = phase;
    this.callbacks.onPhaseChange?.(phase, detail);
  }
}
