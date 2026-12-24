import { describe, expect, it } from 'vitest';
import { BanqiEngineAdapter, encodeAction } from '../engine/banqiAdapter';
import { loadBanqiNode } from '../engine/nodeLoader';
import { LobbyDirectory } from './lobbyDirectory';
import { MqttJsBus } from './mqttBus';
import { MqttSession, type MatchStartPayload } from './mqttSession';
import {
  PUBLIC_MQTT_BROKERS,
  type BusConnectOptions,
  type MessageBus,
  type MqttBrokerConfig,
  type OpenRoomInfo,
} from './protocol';

const banqiMod = loadBanqiNode();

/**
 * In-memory MQTT broker simulation supporting wildcard `#`, retained messages, and LWT.
 */
class MockBroker {
  private clients = new Map<
    string,
    {
      subs: string[];
      opts: BusConnectOptions;
    }
  >();
  private retained = new Map<string, string>();

  createBus(): MessageBus {
    let clientId = '';
    return {
      connect: async (opts: BusConnectOptions): Promise<MqttBrokerConfig> => {
        clientId = opts.clientId;
        this.clients.set(clientId, { subs: [], opts });
        opts.onStatusChange('connected', PUBLIC_MQTT_BROKERS[0]);
        return PUBLIC_MQTT_BROKERS[0];
      },
      subscribe: async (topic: string) => {
        const entry = this.clients.get(clientId);
        if (!entry) return;
        entry.subs.push(topic);
        for (const [rTopic, rPayload] of this.retained) {
          if (topicMatches(topic, rTopic)) {
            queueMicrotask(() => entry.opts.onMessage(rTopic, rPayload));
          }
        }
      },
      publish: async (topic: string, payload: string, opts?: { qos?: 0 | 1; retain?: boolean }) => {
        if (opts?.retain) {
          this.retained.set(topic, payload);
        }
        for (const [, target] of this.clients) {
          if (target.subs.some((sub) => topicMatches(sub, topic))) {
            queueMicrotask(() => target.opts.onMessage(topic, payload));
          }
        }
      },
      disconnect: async () => {
        this.clients.delete(clientId);
      },
    };
  }

  simulateCrash(clientId: string): void {
    const entry = this.clients.get(clientId);
    if (!entry) return;
    this.clients.delete(clientId);
    const will = entry.opts.will;
    if (!will) return;
    if (will.retain) {
      this.retained.set(will.topic, will.payload);
    }
    for (const [, target] of this.clients) {
      if (target.subs.some((sub) => topicMatches(sub, will.topic))) {
        queueMicrotask(() => target.opts.onMessage(will.topic, will.payload));
      }
    }
  }
}

function topicMatches(filter: string, topic: string): boolean {
  if (filter === topic) return true;
  if (filter.endsWith('/#')) {
    const prefix = filter.slice(0, -1);
    return topic.startsWith(prefix);
  }
  return false;
}

const flush = () => new Promise((r) => setTimeout(r, 30));

describe('MqttSession (Commit-Reveal, Move Sync, LWT, Reconnect)', () => {
  it('completes Commit-Reveal handshake and keeps Host & Guest Banqi engines 100% in sync', async () => {
    const broker = new MockBroker();
    const hostEngine = new BanqiEngineAdapter(banqiMod);
    const guestEngine = new BanqiEngineAdapter(banqiMod);

    let hostStart: MatchStartPayload | null = null;
    let guestStart: MatchStartPayload | null = null;

    const host = new MqttSession(
      broker.createBus(),
      {
        onMatchStart: (p) => {
          hostStart = p;
          hostEngine.reset(p.gameSeed);
        },
        onRemoteMove: (m) => {
          const { snapshot } = hostEngine.applyAction(m.action);
          expect(snapshot.stateHash).toBe(m.stateHash);
        },
      },
      'host_1'
    );

    const guest = new MqttSession(
      broker.createBus(),
      {
        onMatchStart: (p) => {
          guestStart = p;
          guestEngine.reset(p.gameSeed);
        },
        onRemoteMove: (m) => {
          const { snapshot } = guestEngine.applyAction(m.action);
          expect(snapshot.stateHash).toBe(m.stateHash);
        },
      },
      'guest_1'
    );

    const { roomId } = await host.createRoom({ nickname: '紅方房主', roomId: 'TEST99' });
    await guest.joinRoom({ roomId, nickname: '黑方挑戰者' });
    await flush();

    expect(hostStart).not.toBeNull();
    expect(guestStart).not.toBeNull();
    expect(hostStart!.gameSeed).toBe(guestStart!.gameSeed);
    expect(hostStart!.mySeat).toBe(0);
    expect(guestStart!.mySeat).toBe(1);

    // Play 6 alternating turns over MQTT and confirm identical state hashes
    for (let ply = 0; ply < 6; ply++) {
      const isHostTurn = ply % 2 === 0;
      const activeEngine = isHostTurn ? hostEngine : guestEngine;
      const activeSession = isHostTurn ? host : guest;
      const action = activeEngine.getLegalActions()[0];
      const { snapshot, record } = activeEngine.applyAction(action);
      await activeSession.sendMove(record.ply, action, snapshot.stateHash);
      await flush();
      expect(hostEngine.getSnapshot().stateHash).toBe(guestEngine.getSnapshot().stateHash);
    }

    expect(hostEngine.getSnapshot().ply).toBe(6);
    expect(guestEngine.getSnapshot().ply).toBe(6);

    // Test rematch swaps starting seats with a brand-new gameSeed
    const prevSeed = hostStart!.gameSeed;
    await guest.requestRematch();
    await flush();
    expect(hostStart!.gameSeed).not.toBe(prevSeed);
    expect(hostStart!.gameSeed).toBe(guestStart!.gameSeed);
    expect(hostStart!.mySeat).toBe(1);
    expect(guestStart!.mySeat).toBe(0);

    await host.leave();
    await guest.leave();
  });

  it('triggers LWT offline presence notification on crash and restores state via SYNC_REQ/SYNC_RES', async () => {
    const broker = new MockBroker();
    const hostEngine = new BanqiEngineAdapter(banqiMod);
    const guestEngine = new BanqiEngineAdapter(banqiMod);
    const presenceLog: boolean[] = [];

    const host = new MqttSession(
      broker.createBus(),
      {
        onMatchStart: (p) => hostEngine.reset(p.gameSeed),
        onOpponentPresence: (online) => presenceLog.push(online),
        onSyncRequested: () => {
          void host.sendSyncResponse(hostEngine.getActionHistory());
        },
      },
      'host_lwt'
    );

    const guest = new MqttSession(
      broker.createBus(),
      {
        onMatchStart: (p) => guestEngine.reset(p.gameSeed),
        onSyncReceived: (p) => {
          guestEngine.replayFromActions(p.gameSeed, p.actions ?? []);
        },
      },
      'guest_lwt'
    );

    await host.createRoom({ nickname: 'Host', roomId: 'SYNC01' });
    await guest.joinRoom({ roomId: 'SYNC01', nickname: 'Guest' });
    await flush();

    // Host makes 2 moves locally without guest receiving them (simulating dropped packet)
    const a1 = encodeAction(0, 0);
    hostEngine.applyAction(a1);
    const a2 = encodeAction(1, 1);
    hostEngine.applyAction(a2);

    // Guest requests sync and recovers exact board state
    await guest.requestSync(0);
    await flush();
    expect(guestEngine.getSnapshot().stateHash).toBe(hostEngine.getSnapshot().stateHash);
    expect(guestEngine.getSnapshot().ply).toBe(2);

    // Simulate guest abrupt crash -> LWT notifies host
    broker.simulateCrash('guest_lwt');
    await flush();
    expect(presenceLog[presenceLog.length - 1]).toBe(false);

    await host.leave();
  });

  it('lists open waiting rooms with host player names and removes them once joined or left', async () => {
    const broker = new MockBroker();
    let listedRooms: OpenRoomInfo[] = [];

    const hostA = new MqttSession(broker.createBus(), {}, 'host_a');
    const hostB = new MqttSession(broker.createBus(), {}, 'host_b');
    const guest = new MqttSession(broker.createBus(), {}, 'guest_joiner');
    const lobby = new LobbyDirectory(
      broker.createBus(),
      {
        onUpdate: (rooms) => {
          listedRooms = rooms;
        },
      },
      'lobby_viewer'
    );

    await hostA.createRoom({ nickname: '阿明', roomId: 'ROOM01' });
    await hostB.createRoom({ nickname: '小華', roomId: 'ROOM02' });

    await lobby.start();
    await flush();

    expect(listedRooms).toHaveLength(2);
    expect(listedRooms.map((r) => `${r.roomId}:${r.hostName}`).sort()).toEqual([
      'ROOM01:阿明',
      'ROOM02:小華',
    ]);

    // Challenger joins ROOM01 -> ROOM01 immediately closes and disappears from open rooms list
    await guest.joinRoom({ roomId: 'ROOM01', nickname: '挑戰者' });
    await flush();

    expect(listedRooms).toHaveLength(1);
    expect(listedRooms[0].roomId).toBe('ROOM02');
    expect(listedRooms[0].hostName).toBe('小華');

    // Host B leaves ROOM02 -> list becomes empty
    await hostB.leave();
    await flush();
    expect(listedRooms).toHaveLength(0);

    await lobby.stop();
    await hostA.leave();
    await guest.leave();
  });

  it('notifies opponent on away visibility and allows resuming the original room with state sync', async () => {
    const broker = new MockBroker();
    const hostEngine = new BanqiEngineAdapter(banqiMod);
    const guestEngine = new BanqiEngineAdapter(banqiMod);
    const statesSeen: string[] = [];
    let matchInfo: MatchStartPayload | null = null;

    const host = new MqttSession(
      broker.createBus(),
      {
        onMatchStart: (p) => {
          matchInfo = p;
          hostEngine.reset(p.gameSeed);
        },
        onOpponentPresence: (_online, _name, st) => {
          if (st) statesSeen.push(st);
        },
        onSyncRequested: () => {
          void host.sendSyncResponse(hostEngine.getActionHistory());
        },
      },
      'host_resume'
    );

    const guest = new MqttSession(
      broker.createBus(),
      {
        onMatchStart: (p) => guestEngine.reset(p.gameSeed),
        onSyncReceived: (p) => guestEngine.replayFromActions(p.gameSeed, p.actions ?? []),
      },
      'guest_resume'
    );

    await host.createRoom({ nickname: '房主', roomId: 'RESM01' });
    await guest.joinRoom({ roomId: 'RESM01', nickname: '訪客' });
    await flush();

    // Guest backgrounds the app -> host sees 'away' immediately
    guest.setAppVisibility(true);
    await flush();
    expect(statesSeen).toContain('away');

    // Host plays 1 move while guest is away
    hostEngine.applyAction(encodeAction(2, 2));

    // Guest accidentally closed app -> creates a brand-new session and resumes original room
    await guest.leave();
    const guestRejoined = new MqttSession(
      broker.createBus(),
      {
        onSyncReceived: (p) => guestEngine.replayFromActions(p.gameSeed, p.actions ?? []),
      },
      'guest_resume_new'
    );
    await guestRejoined.resumeRoom({
      role: 'guest',
      roomId: 'RESM01',
      matchId: matchInfo!.matchId,
      gameSeed: matchInfo!.gameSeed,
      hostSeat: matchInfo!.hostSeat,
      nickname: '訪客',
      hostName: '房主',
      guestName: '訪客',
      lastPly: 0,
    });
    await flush();

    expect(guestEngine.getSnapshot().stateHash).toBe(hostEngine.getSnapshot().stateHash);
    expect(guestEngine.getSnapshot().ply).toBe(1);

    await host.leave();
    await guestRejoined.leave();
  });

  it('carries ply and stateHash in presence heartbeats for self-healing sync', async () => {
    const broker = new MockBroker();
    const seen: Array<{ ts: number; ply?: number; stateHash?: string }> = [];

    const host = new MqttSession(
      broker.createBus(),
      {
        getLocalProgress: () => ({ ply: 3, stateHash: 'abc123', actions: [1, 2, 3] }),
      },
      'host_hb'
    );

    const guest = new MqttSession(
      broker.createBus(),
      {
        getLocalProgress: () => ({ ply: 2, stateHash: 'def456', actions: [1, 2] }),
        onOpponentHeartbeat: (ts, ply, stateHash) => {
          seen.push({ ts, ply, stateHash });
        },
      },
      'guest_hb'
    );

    await host.createRoom({ nickname: '房主', roomId: 'HBSYNC' });
    await guest.joinRoom({ roomId: 'HBSYNC', nickname: '訪客' });
    await flush();

    // Trigger host visibility back online -> publishes presence with ply & stateHash
    host.setAppVisibility(false);
    await flush();

    const withProgress = seen.filter((s) => typeof s.ply === 'number');
    expect(withProgress.length).toBeGreaterThanOrEqual(1);
    expect(withProgress[withProgress.length - 1].ply).toBe(3);
    expect(withProgress[withProgress.length - 1].stateHash).toBe('abc123');

    await host.leave();
    await guest.leave();
  });

  it('forwards TURN_TIMEOUT control message to opponent immediately', async () => {
    const broker = new MockBroker();
    let guestNotified = false;

    const host = new MqttSession(broker.createBus(), {}, 'host_to');
    const guest = new MqttSession(
      broker.createBus(),
      {
        onRemoteTurnTimeout: () => {
          guestNotified = true;
        },
      },
      'guest_to'
    );

    await host.createRoom({ nickname: '房主', roomId: 'TOTEST' });
    await guest.joinRoom({ roomId: 'TOTEST', nickname: '訪客' });
    await flush();

    await host.sendTurnTimeout();
    await flush();
    expect(guestNotified).toBe(true);

    await host.leave();
    await guest.leave();
  });

  it.runIf(process.env.LIVE_MQTT === '1')(
    'connects to live public EMQX WSS broker and syncs a real Commit-Reveal match',
    async () => {
      const hostEngine = new BanqiEngineAdapter(banqiMod);
      const guestEngine = new BanqiEngineAdapter(banqiMod);
      let hostStart: MatchStartPayload | null = null;
      let guestStart: MatchStartPayload | null = null;
      let guestMovesApplied = 0;

      const host = new MqttSession(new MqttJsBus(), {
        onMatchStart: (p) => {
          hostStart = p;
          hostEngine.reset(p.gameSeed);
        },
        onRemoteMove: (m) => {
          hostEngine.applyAction(m.action);
        },
      });

      const guest = new MqttSession(new MqttJsBus(), {
        onMatchStart: (p) => {
          guestStart = p;
          guestEngine.reset(p.gameSeed);
        },
        onRemoteMove: (m) => {
          guestEngine.applyAction(m.action);
          guestMovesApplied++;
        },
      });

      try {
        const { roomId, broker } = await host.createRoom({
          nickname: 'LiveHost',
          preferredBrokerId: 'line1',
        });
        expect(broker.url).toContain('wss://');
        await guest.joinRoom({
          roomId,
          nickname: 'LiveGuest',
          preferredBrokerId: 'line1',
        });

        // Wait up to 8s for Commit-Reveal over public WSS
        const deadline = Date.now() + 8000;
        while ((!hostStart || !guestStart) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 150));
        }

        expect(hostStart).not.toBeNull();
        expect(guestStart).not.toBeNull();
        expect(hostStart!.gameSeed).toBe(guestStart!.gameSeed);

        // Host flips square 0 over live public MQTT
        const action = encodeAction(0, 0);
        const { snapshot, record } = hostEngine.applyAction(action);
        await host.sendMove(record.ply, action, snapshot.stateHash);

        const moveDeadline = Date.now() + 5000;
        while (guestMovesApplied < 1 && Date.now() < moveDeadline) {
          await new Promise((r) => setTimeout(r, 100));
        }

        expect(guestMovesApplied).toBe(1);
        expect(guestEngine.getSnapshot().stateHash).toBe(hostEngine.getSnapshot().stateHash);
      } finally {
        await host.leave();
        await guest.leave();
      }
    },
    20000
  );
});
