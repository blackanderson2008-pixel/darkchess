import type { Seat } from '../engine/types';

export interface MqttBrokerConfig {
  id: string;
  name: string;
  url: string;
}

export const PUBLIC_MQTT_BROKERS: readonly MqttBrokerConfig[] = [
  {
    id: 'line1',
    name: '對戰主線路',
    url: 'wss://broker.emqx.io:8084/mqtt',
  },
  {
    id: 'line2',
    name: '備用線路',
    url: 'wss://test.mosquitto.org:8081/mqtt',
  },
] as const;

export const TOPIC_PREFIX = 'ag-banqi/v1/rooms';

export const LOBBY_TOPICS = {
  discover: 'ag-banqi/v1/lobby/discover',
  events: 'ag-banqi/v1/lobby/events',
} as const;

export interface LobbyDiscoverMessage {
  type: 'DISCOVER';
  senderId: string;
}

export interface LobbyRoomStatusMessage {
  type: 'ROOM_STATUS';
  roomId: string;
  hostId: string;
  hostName: string;
  brokerId: string;
  open: boolean;
}

export interface OpenRoomInfo {
  roomId: string;
  hostId: string;
  hostName: string;
  brokerId: string;
  lastSeenMs: number;
}

export function roomTopics(roomId: string, clientId: string) {
  const base = `${TOPIC_PREFIX}/${roomId}`;
  return {
    wildcard: `${base}/#`,
    control: `${base}/control`,
    moves: `${base}/moves`,
    sync: `${base}/sync`,
    presence: `${base}/presence/${clientId}`,
    presencePrefix: `${base}/presence/`,
  };
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  }
  for (let i = 0; i < length; i++) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytes;
}

export function generateRoomId(length = 6): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
  }
  return out;
}

export function generateRandomHex(byteLength = 16): string {
  const bytes = randomBytes(byteLength);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256FallbackHex(data);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure JS FIPS 180-4 SHA-256 fallback (for Node 18 and non-HTTPS LAN browsers without crypto.subtle). */
function sha256FallbackHex(msg: Uint8Array): string {
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

export type ControlMessage =
  | { type: 'JOIN'; senderId: string; nickname: string; roomId: string }
  | {
      type: 'COMMIT';
      senderId: string;
      nickname: string;
      matchId: string;
      hashA: string;
      hostSeat: Seat;
    }
  | {
      type: 'NONCE_B';
      senderId: string;
      nickname: string;
      matchId: string;
      nonceB: string;
    }
  | {
      type: 'REVEAL_A';
      senderId: string;
      matchId: string;
      nonceA: string;
    }
  | {
      type: 'READY';
      senderId: string;
      matchId: string;
      gameSeedHash: string;
    }
  | { type: 'RESIGN'; senderId: string; matchId: string }
  | { type: 'TURN_TIMEOUT'; senderId: string; matchId: string }
  | { type: 'DRAW_OFFER'; senderId: string; matchId: string }
  | { type: 'DRAW_ACCEPT'; senderId: string; matchId: string }
  | { type: 'DRAW_DECLINE'; senderId: string; matchId: string }
  | { type: 'REMATCH_REQ'; senderId: string; matchId: string };

export interface MoveMessage {
  type: 'MOVE';
  senderId: string;
  matchId: string;
  ply: number;
  action: number;
  stateHash: string;
}

export type SyncMessage =
  | { type: 'SYNC_REQ'; senderId: string; matchId: string; lastPly: number }
  | {
      type: 'SYNC_RES';
      senderId: string;
      matchId: string;
      gameSeed: string;
      hostSeat: Seat;
      actions: number[];
      hostName: string;
      guestName: string;
    };

export interface PresenceMessage {
  clientId: string;
  nickname: string;
  online: boolean;
  state?: 'online' | 'away' | 'offline';
  matchId?: string;
  ply?: number;
  stateHash?: string;
  ts: number;
}

export interface BusWill {
  topic: string;
  payload: string;
  qos?: 0 | 1;
  retain?: boolean;
}

export interface BusConnectOptions {
  clientId: string;
  preferredBrokerId?: string;
  will?: BusWill;
  onMessage: (topic: string, payload: string) => void;
  onStatusChange: (status: BusConnectionStatus, broker?: MqttBrokerConfig, error?: string) => void;
}

export type BusConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

/**
 * Abstract pub/sub bus so real MQTT.js WSS and in-memory test brokers share identical session logic.
 */
export interface MessageBus {
  connect(options: BusConnectOptions): Promise<MqttBrokerConfig>;
  subscribe(topic: string): Promise<void>;
  publish(topic: string, payload: string, opts?: { qos?: 0 | 1; retain?: boolean }): Promise<void>;
  disconnect(): Promise<void>;
}
