import {
  LOBBY_TOPICS,
  generateRandomHex,
  type BusConnectionStatus,
  type LobbyDiscoverMessage,
  type LobbyRoomStatusMessage,
  type MessageBus,
  type OpenRoomInfo,
} from './protocol';

const ROOM_TTL_MS = 12_000;
const PRUNE_INTERVAL_MS = 3_000;

export interface LobbyDirectoryCallbacks {
  onUpdate: (rooms: OpenRoomInfo[], status: BusConnectionStatus) => void;
}

/**
 * Real-time open-room directory allowing players to see currently waiting rooms
 * (with host player names) and join any waiting room with a single tap.
 */
export class LobbyDirectory {
  private readonly bus: MessageBus;
  private readonly callbacks: LobbyDirectoryCallbacks;
  private readonly clientId: string;
  private readonly rooms = new Map<string, OpenRoomInfo>();
  private status: BusConnectionStatus = 'disconnected';
  private active = false;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(bus: MessageBus, callbacks: LobbyDirectoryCallbacks, clientId?: string) {
    this.bus = bus;
    this.callbacks = callbacks;
    this.clientId = clientId ?? `agl_${generateRandomHex(6)}`;
  }

  async start(preferredBrokerId?: string): Promise<void> {
    await this.stop();
    this.active = true;
    this.rooms.clear();
    this.status = 'connecting';
    this.emit();

    try {
      await this.bus.connect({
        clientId: this.clientId,
        preferredBrokerId,
        onMessage: (topic, payload) => this.handleMessage(topic, payload),
        onStatusChange: (st) => {
          if (!this.active) return;
          this.status = st;
          this.emit();
        },
      });
      if (!this.active) {
        await this.bus.disconnect();
        return;
      }
      await this.bus.subscribe(LOBBY_TOPICS.events);
      this.status = 'connected';
      this.emit();
      await this.refresh();

      this.pruneTimer = setInterval(() => {
        this.pruneStaleRooms();
      }, PRUNE_INTERVAL_MS);
    } catch {
      if (!this.active) return;
      this.status = 'error';
      this.emit();
    }
  }

  async refresh(): Promise<void> {
    if (!this.active || this.status !== 'connected') return;
    this.pruneStaleRooms();
    const msg: LobbyDiscoverMessage = {
      type: 'DISCOVER',
      senderId: this.clientId,
    };
    try {
      await this.bus.publish(LOBBY_TOPICS.discover, JSON.stringify(msg), { qos: 0 });
    } catch {
      // ignore transient publish errors
    }
  }

  async stop(): Promise<void> {
    this.active = false;
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.rooms.clear();
    this.status = 'disconnected';
    await this.bus.disconnect();
  }

  getRooms(): OpenRoomInfo[] {
    return Array.from(this.rooms.values()).sort((a, b) => b.lastSeenMs - a.lastSeenMs);
  }

  private handleMessage(topic: string, raw: string): void {
    if (!this.active || topic !== LOBBY_TOPICS.events) return;
    let msg: LobbyRoomStatusMessage;
    try {
      msg = JSON.parse(raw) as LobbyRoomStatusMessage;
    } catch {
      return;
    }
    if (!msg || msg.type !== 'ROOM_STATUS' || !msg.roomId) return;

    if (msg.open) {
      this.rooms.set(msg.roomId, {
        roomId: msg.roomId,
        hostId: msg.hostId,
        hostName: msg.hostName || '房主',
        brokerId: msg.brokerId,
        lastSeenMs: Date.now(),
      });
    } else {
      this.rooms.delete(msg.roomId);
    }
    this.emit();
  }

  private pruneStaleRooms(): void {
    const now = Date.now();
    let changed = false;
    for (const [roomId, info] of this.rooms) {
      if (now - info.lastSeenMs > ROOM_TTL_MS) {
        this.rooms.delete(roomId);
        changed = true;
      }
    }
    if (changed) {
      this.emit();
    }
  }

  private emit(): void {
    this.callbacks.onUpdate(this.getRooms(), this.status);
  }
}
