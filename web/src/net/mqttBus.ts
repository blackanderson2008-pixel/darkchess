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
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(client);
        } else if (!this.closedByUser) {
          options.onStatusChange('connected', this.activeBroker ?? broker);
        }
      });

      client.on('reconnect', () => {
        if (settled && !this.closedByUser) {
          options.onStatusChange('reconnecting', this.activeBroker ?? broker);
        }
      });

      client.on('offline', () => {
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
