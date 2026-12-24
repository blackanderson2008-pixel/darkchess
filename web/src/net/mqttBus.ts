import mqtt, { type MqttClient } from 'mqtt';
import {
  PUBLIC_MQTT_BROKERS,
  type BusConnectOptions,
  type MessageBus,
  type MqttBrokerConfig,
} from './protocol';

/**
 * Real MQTT.js WebSocket (WSS) bus with automatic failover across public free brokers.
 */
export class MqttJsBus implements MessageBus {
  private client: MqttClient | null = null;
  private activeBroker: MqttBrokerConfig | null = null;
  private closedByUser = false;
  private pingTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private subscriptions = new Set<string>();

  async connect(options: BusConnectOptions): Promise<MqttBrokerConfig> {
    await this.disconnect();
    this.closedByUser = false;

    const ordered = this.orderBrokers(options.preferredBrokerId);
    let lastError = '無法連線至對戰伺服器，請檢查網路設定';

    for (const broker of ordered) {
      if (this.closedByUser) {
        throw new Error('已取消連線');
      }
      options.onStatusChange('connecting', broker);
      try {
        const client = await this.connectSingle(broker, options);
        this.client = client;
        this.activeBroker = broker;
        options.onStatusChange('connected', broker);
        return broker;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    options.onStatusChange('error', undefined, lastError);
    throw new Error(lastError);
  }

  async subscribe(topic: string): Promise<void> {
    const client = this.client;
    if (!client) throw new Error('尚未連線至對戰伺服器');
    this.subscriptions.add(topic);
    await new Promise<void>((resolve, reject) => {
      client.subscribe(topic, { qos: 1 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async publish(
    topic: string,
    payload: string,
    opts?: { qos?: 0 | 1; retain?: boolean }
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    await new Promise<void>((resolve, reject) => {
      client.publish(
        topic,
        payload,
        { qos: opts?.qos ?? 1, retain: opts?.retain ?? false },
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  async disconnect(): Promise<void> {
    this.closedByUser = true;
    this.clearPingTimeout();
    this.subscriptions.clear();
    const client = this.client;
    this.client = null;
    this.activeBroker = null;
    if (!client) return;
    await new Promise<void>((resolve) => {
      try {
        client.end(true, {}, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  private clearPingTimeout(): void {
    if (this.pingTimeoutTimer) {
      clearTimeout(this.pingTimeoutTimer);
      this.pingTimeoutTimer = null;
    }
  }

  private orderBrokers(preferredId?: string): MqttBrokerConfig[] {
    if (!preferredId) return [...PUBLIC_MQTT_BROKERS];
    const preferred = PUBLIC_MQTT_BROKERS.find((b) => b.id === preferredId);
    if (!preferred) return [...PUBLIC_MQTT_BROKERS];
    return [preferred, ...PUBLIC_MQTT_BROKERS.filter((b) => b.id !== preferredId)];
  }

  private connectSingle(
    broker: MqttBrokerConfig,
    options: BusConnectOptions
  ): Promise<MqttClient> {
    return new Promise<MqttClient>((resolve, reject) => {
      let settled = false;
      const client = mqtt.connect(broker.url, {
        clientId: options.clientId,
        clean: true,
        connectTimeout: 6000,
        reconnectPeriod: 3000,
        keepalive: 25,
        timerVariant: 'native',
        ...(options.will
          ? {
              will: {
                topic: options.will.topic,
                payload: options.will.payload as unknown as Buffer,
                qos: options.will.qos ?? 1,
                retain: options.will.retain ?? true,
              },
            }
          : {}),
      });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            client.end(true);
          } catch {
            // ignore
          }
          reject(new Error(`連線${broker.name}超時`));
        }
      }, 6500);

      client.on('connect', () => {
        this.clearPingTimeout();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(client);
        } else if (!this.closedByUser) {
          for (const topic of this.subscriptions) {
            client.subscribe(topic, { qos: 1 });
          }
          options.onStatusChange('connected', this.activeBroker ?? broker);
        }
      });

      // Zombie TCP socket detection: if PINGRESP does not arrive within 8s after PINGREQ, force reconnect
      client.on('packetsend', (packet) => {
        if (packet.cmd === 'pingreq' && !this.closedByUser) {
          this.clearPingTimeout();
          this.pingTimeoutTimer = setTimeout(() => {
            if (!this.closedByUser && this.client === client) {
              try {
                const stream = (client as unknown as { stream?: { destroy?: () => void } }).stream;
                if (stream && typeof stream.destroy === 'function') {
                  stream.destroy();
                } else {
                  client.reconnect();
                }
              } catch {
                // ignore
              }
            }
          }, 8000);
        }
      });

      client.on('packetreceive', (packet) => {
        if (packet.cmd === 'pingresp') {
          this.clearPingTimeout();
        }
      });

      client.on('reconnect', () => {
        this.clearPingTimeout();
        if (settled && !this.closedByUser) {
          options.onStatusChange('reconnecting', this.activeBroker ?? broker);
        }
      });

      client.on('offline', () => {
        this.clearPingTimeout();
        if (settled && !this.closedByUser) {
          options.onStatusChange('reconnecting', this.activeBroker ?? broker);
        }
      });

      client.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try {
            client.end(true);
          } catch {
            // ignore
          }
          reject(err);
        }
      });

      client.on('message', (topic, message) => {
        options.onMessage(topic, message.toString());
      });
    });
  }
}
