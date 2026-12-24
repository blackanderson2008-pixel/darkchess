import type { Seat } from '../engine/types';
import {
  LOBBY_TOPICS,
  generateRandomHex,
  generateRoomId,
  roomTopics,
  sha256Hex,
  type BusConnectionStatus,
  type ControlMessage,
  type LobbyDiscoverMessage,
  type LobbyRoomStatusMessage,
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
  onOpponentPresence?: (online: boolean, opponentName: string, state?: 'online' | 'away' | 'offline') => void;
  onOpponentHeartbeat?: (ts: number, ply?: number, stateHash?: string) => void;
  getLocalProgress?: () => { ply: number; stateHash: string; actions: number[] };
  onMatchStart?: (payload: MatchStartPayload) => void;
  onRemoteMove?: (msg: MoveMessage) => void;
  onRemoteResign?: () => void;
  onRemoteTurnTimeout?: () => void;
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
  private isPrivateRoom = false;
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
  private lobbyAnnounceTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private isAway = false;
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
    isPrivate?: boolean;
  }): Promise<{ roomId: string; broker: MqttBrokerConfig }> {
    const roomId = (opts.roomId ?? generateRoomId()).toUpperCase();
    this.isPrivateRoom = Boolean(opts.isPrivate);
    await this.enterRoom('host', roomId, opts.nickname, opts.preferredBrokerId);
    return { roomId, broker: this.activeBroker! };
  }

  getIsPrivate(): boolean {
    return this.isPrivateRoom;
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

  /**
   * Rejoin an in-progress match after accidentally leaving the screen or restarting the app.
   * Restores the exact roomId/matchId/gameSeed and triggers a sync request for missed moves.
   */
  async resumeRoom(opts: {
    role: SessionRole;
    roomId: string;
    matchId: string;
    gameSeed: string;
    hostSeat: Seat;
    nickname: string;
    hostName: string;
    guestName: string;
    preferredBrokerId?: string;
    lastPly: number;
  }): Promise<{ roomId: string; broker: MqttBrokerConfig }> {
    await this.leave();
    this.role = opts.role;
    this.roomId = opts.roomId.trim().toUpperCase();
    this.matchId = opts.matchId;
    this.gameSeed = opts.gameSeed;
    this.hostSeat = opts.hostSeat;
    this.nickname = opts.nickname.trim() || (opts.role === 'host' ? '房主' : '訪客');
    this.hostName = opts.hostName;
    this.guestName = opts.guestName;
    this.opponentName = opts.role === 'host' ? opts.guestName : opts.hostName;
    this.opponentId = '';
    this.opponentOnline = true;
    this.isAway = false;
    this.setPhase('connecting', '正在回到原對局...');

    const topics = roomTopics(this.roomId, this.clientId);
    const willPayload: PresenceMessage = {
      clientId: this.clientId,
      nickname: this.nickname,
      online: false,
      state: 'offline',
      matchId: this.matchId,
      ts: Date.now(),
    };

    try {
      const broker = await this.bus.connect({
        clientId: this.clientId,
        preferredBrokerId: opts.preferredBrokerId,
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
            void this.handleReconnectedInGame();
          }
        },
      });
      this.activeBroker = broker;
      await this.bus.subscribe(topics.wildcard);
      this.setPhase('playing', '已回到對局');
      await this.publishPresence(true, 'online');
      this.startHeartbeat();
      await this.requestSync(opts.lastPly);
      return { roomId: this.roomId, broker };
    } catch (err) {
      this.setPhase('error', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  setAppVisibility(away: boolean): void {
    this.isAway = away;
    if (!this.roomId || this.phase !== 'playing') return;
    void this.publishPresence(!away, away ? 'away' : 'online');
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

  async sendTurnTimeout(): Promise<void> {
    if (!this.matchId) return;
    await this.publishControl({
      type: 'TURN_TIMEOUT',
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
    this.stopHeartbeat();
    await this.stopLobbyAnnounce(true);
    if (this.roomId) {
      const topics = roomTopics(this.roomId, this.clientId);
      const offlinePayload: PresenceMessage = {
        clientId: this.clientId,
        nickname: this.nickname,
        online: false,
        state: 'offline',
        matchId: this.matchId || undefined,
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
    this.isAway = false;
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
    this.setPhase('connecting', '正在連線至對戰大廳...');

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
            void this.handleReconnectedInGame();
          } else if (
            status === 'connected' &&
            this.role === 'host' &&
            this.phase === 'waiting_opponent'
          ) {
            void this.publishLobbyStatus(true);
          }
        },
      });
      this.activeBroker = broker;
      await this.bus.subscribe(topics.wildcard);
      await this.publishPresence(true);

      if (role === 'host') {
        this.hostName = this.nickname;
        if (this.isPrivateRoom) {
          this.setPhase('waiting_opponent', `私人房已建立（房號 ${roomId}），等待好友加入`);
        } else {
          await this.bus.subscribe(LOBBY_TOPICS.discover);
          this.setPhase('waiting_opponent', '公開房等待對手參戰中...');
          await this.startLobbyAnnounce();
        }
      } else {
        this.guestName = this.nickname;
        this.setPhase('handshaking', `正在進入房間 ${roomId}...`);
        await this.sendJoin();
        this.startJoinRetry();
      }
    } catch (err) {
      this.setPhase('error', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  private async handleReconnectedInGame(): Promise<void> {
    if (!this.roomId || !this.matchId) return;
    const topics = roomTopics(this.roomId, this.clientId);
    try {
      await this.bus.subscribe(topics.wildcard);
    } catch {
      // ignore if subscribe fails during transient reconnect
    }
    await this.publishPresence(!this.isAway, this.isAway ? 'away' : 'online');
    const progress = this.callbacks.getLocalProgress?.();
    if (progress) {
      await this.requestSync(progress.ply);
      if (progress.actions.length > 0 && this.gameSeed) {
        await this.sendSyncResponse(progress.actions);
      }
    }
  }

  private async publishPresence(
    online: boolean,
    state: 'online' | 'away' | 'offline' = online ? 'online' : 'offline'
  ): Promise<void> {
    if (!this.roomId) return;
    const topics = roomTopics(this.roomId, this.clientId);
    const progress =
      this.phase === 'playing' && this.callbacks.getLocalProgress
        ? this.callbacks.getLocalProgress()
        : undefined;
    const msg: PresenceMessage = {
      clientId: this.clientId,
      nickname: this.nickname,
      online,
      state,
      matchId: this.matchId || undefined,
      ...(progress ? { ply: progress.ply, stateHash: progress.stateHash } : {}),
      ts: Date.now(),
    };
    await this.bus.publish(topics.presence, JSON.stringify(msg), { qos: 1, retain: true });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.roomId && this.phase === 'playing') {
        void this.publishPresence(!this.isAway, this.isAway ? 'away' : 'online');
      }
    }, 4000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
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

  private async startLobbyAnnounce(): Promise<void> {
    if (this.isPrivateRoom) return;
    await this.stopLobbyAnnounce(false);
    await this.publishLobbyStatus(true);
    this.lobbyAnnounceTimer = setInterval(() => {
      if (this.role === 'host' && this.phase === 'waiting_opponent' && this.roomId && !this.isPrivateRoom) {
        void this.publishLobbyStatus(true);
      } else {
        void this.stopLobbyAnnounce(false);
      }
    }, 4000);
  }

  private async stopLobbyAnnounce(broadcastClose: boolean): Promise<void> {
    if (this.lobbyAnnounceTimer) {
      clearInterval(this.lobbyAnnounceTimer);
      this.lobbyAnnounceTimer = null;
    }
    if (broadcastClose && this.role === 'host' && this.roomId) {
      try {
        await this.publishLobbyStatus(false);
      } catch {
        // ignore publish failure on teardown
      }
    }
  }

  private async publishLobbyStatus(open: boolean): Promise<void> {
    if (this.role !== 'host' || !this.roomId) return;
    const msg: LobbyRoomStatusMessage = {
      type: 'ROOM_STATUS',
      roomId: this.roomId,
      hostId: this.clientId,
      hostName: this.nickname,
      brokerId: this.activeBroker?.id ?? 'line1',
      open,
    };
    await this.bus.publish(LOBBY_TOPICS.events, JSON.stringify(msg), { qos: 0 });
  }

  private async startHostCommit(): Promise<void> {
    await this.stopLobbyAnnounce(true);
    this.matchId = `m_${generateRandomHex(6)}`;
    this.nonceA = generateRandomHex(16);
    const hashA = await sha256Hex(this.nonceA);
    this.nonceB = '';
    this.gameSeed = '';
    this.setPhase('handshaking', '對手已進入，正在洗牌開局...');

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

    if (topic === LOBBY_TOPICS.discover) {
      if (this.role === 'host' && this.phase === 'waiting_opponent') {
        try {
          const req = JSON.parse(rawPayload) as LobbyDiscoverMessage;
          if (req && req.type === 'DISCOVER' && req.senderId !== this.clientId) {
            await this.publishLobbyStatus(true);
          }
        } catch {
          // ignore malformed discovery ping
        }
      }
      return;
    }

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
      if (!this.opponentId && !p.online && p.state !== 'away') return;
      if (this.matchId && p.matchId && p.matchId !== this.matchId) return;
      if (p.nickname) this.opponentName = p.nickname;
      const effectiveState: 'online' | 'away' | 'offline' =
        p.state ?? (p.online ? 'online' : 'offline');
      this.opponentOnline = effectiveState === 'online';
      this.callbacks.onOpponentPresence?.(this.opponentOnline, this.opponentName, effectiveState);
      if (effectiveState === 'online') {
        this.callbacks.onOpponentHeartbeat?.(p.ts || Date.now(), p.ply, p.stateHash);
      }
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
        this.setPhase('handshaking', '正在同步開局洗牌...');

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
        this.startHeartbeat();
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
          this.callbacks.onSecurityWarning?.('偵測到洗牌資料異常，已拒絕開局！');
          this.setPhase('error', '開局洗牌驗證失敗');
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
        this.startHeartbeat();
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

      case 'TURN_TIMEOUT': {
        if (msg.matchId === this.matchId) {
          this.callbacks.onRemoteTurnTimeout?.();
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
