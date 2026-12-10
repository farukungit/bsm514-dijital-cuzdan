import amqp, { type ConfirmChannel, type ChannelModel, type ConsumeMessage } from 'amqplib';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { getCorrelationId, runWithContext, newCorrelationId } from './context.js';

export const EVENTS_EXCHANGE = 'cuzdan.events';
export const LOGS_EXCHANGE = 'cuzdan.logs';
export const DLX_EXCHANGE = 'cuzdan.dlx';

/** Tüm olaylar bu zarfla taşınır. eventId tüketici tarafında tekrar korumasının anahtarıdır. */
export interface EventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  type: string;
  source: string;
  occurredAt: string;
  correlationId?: string;
  data: T;
}

export interface ConsumerSpec {
  queue: string;
  exchange: string;
  routingKeys: string[];
  prefetch?: number;
  /** Hata fırlatırsa mesaj 3 kez yeniden denenir, sonra DLQ'ya düşer. */
  handler: (envelope: EventEnvelope, raw: ConsumeMessage) => Promise<void>;
  /** Loglar için: mesaj başına log yazma (döngüyü önler). */
  quiet?: boolean;
}

const MAX_RETRIES = 3;

/**
 * RabbitMQ bağlantı yöneticisi: topolojiyi kurar, publisher confirm ile yayınlar,
 * bağlantı koparsa yeniden bağlanıp tüketicileri yeniden kaydeder.
 */
export class Rabbit {
  private conn: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;
  private consumers: ConsumerSpec[] = [];
  private closing = false;
  private onReadyCbs: (() => void)[] = [];

  constructor(
    private readonly url: string,
    private readonly service: string,
    private readonly log: Logger,
  ) {}

  get ready(): boolean {
    return this.channel !== null;
  }

  onReady(cb: () => void): void {
    this.onReadyCbs.push(cb);
    if (this.channel) cb();
  }

  async connect(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        this.conn = await amqp.connect(this.url);
        this.channel = await this.conn.createConfirmChannel();
        await this.setupTopology(this.channel);
        this.conn.on('close', () => this.handleClose());
        this.conn.on('error', (err) => this.log.warn({ err: err.message }, 'rabbitmq bağlantı hatası'));
        for (const c of this.consumers) await this.startConsumer(c);
        this.log.info('rabbitmq bağlantısı kuruldu');
        this.onReadyCbs.forEach((cb) => cb());
        return;
      } catch (err) {
        this.channel = null;
        const wait = Math.min(1000 * attempt, 5000);
        this.log.warn({ attempt, err: (err as Error).message }, 'rabbitmq bekleniyor');
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  private handleClose(): void {
    this.channel = null;
    if (this.closing) return;
    this.log.warn('rabbitmq bağlantısı koptu, yeniden bağlanılıyor');
    setTimeout(() => void this.connect(), 1000);
  }

  private async setupTopology(ch: ConfirmChannel): Promise<void> {
    await ch.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await ch.assertExchange(LOGS_EXCHANGE, 'fanout', { durable: true });
    await ch.assertExchange(DLX_EXCHANGE, 'topic', { durable: true });
    await ch.assertQueue('cuzdan.dead-letter', { durable: true });
    await ch.bindQueue('cuzdan.dead-letter', DLX_EXCHANGE, '#');
  }

  /** Olay yayınlar ve broker onayını (publisher confirm) bekler. */
  async publish(exchange: string, routingKey: string, envelope: EventEnvelope): Promise<void> {
    const ch = this.channel;
    if (!ch) throw new Error('rabbitmq kanalı hazır değil');
    const body = Buffer.from(JSON.stringify(envelope));
    await new Promise<void>((resolve, reject) => {
      ch.publish(
        exchange,
        routingKey,
        body,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: envelope.eventId,
          correlationId: envelope.correlationId,
          type: envelope.type,
          appId: this.service,
          timestamp: Math.floor(Date.now() / 1000),
        },
        (err) => (err ? reject(err) : resolve()),
      );
    });
  }

  /** Log gibi kayıp toleranslı, onay beklenmeyen hızlı yayın. */
  publishFireAndForget(exchange: string, routingKey: string, payload: unknown): boolean {
    const ch = this.channel;
    if (!ch) return false;
    return ch.publish(exchange, routingKey, Buffer.from(JSON.stringify(payload)), { contentType: 'application/json' });
  }

  async consume(spec: ConsumerSpec): Promise<void> {
    this.consumers.push(spec);
    if (this.channel) await this.startConsumer(spec);
  }

  private async startConsumer(spec: ConsumerSpec): Promise<void> {
    const ch = this.channel!;
    await ch.assertQueue(spec.queue, {
      durable: true,
      arguments: { 'x-dead-letter-exchange': DLX_EXCHANGE, 'x-dead-letter-routing-key': spec.queue },
    });
    for (const rk of spec.routingKeys) await ch.bindQueue(spec.queue, spec.exchange, rk);
    await ch.prefetch(spec.prefetch ?? 10);
    await ch.consume(spec.queue, (msg) => {
      if (!msg) return;
      void this.dispatch(ch, spec, msg);
    });
    this.log.info({ queue: spec.queue, routingKeys: spec.routingKeys }, 'tüketici başlatıldı');
  }

  private async dispatch(ch: ConfirmChannel, spec: ConsumerSpec, msg: ConsumeMessage): Promise<void> {
    let envelope: EventEnvelope;
    try {
      envelope = JSON.parse(msg.content.toString()) as EventEnvelope;
    } catch {
      this.log.error({ queue: spec.queue }, 'çözümlenemeyen mesaj DLQ’ya gönderildi');
      ch.nack(msg, false, false);
      return;
    }
    const correlationId = msg.properties.correlationId ?? envelope.correlationId ?? newCorrelationId();
    await runWithContext({ correlationId }, async () => {
      try {
        await spec.handler(envelope, msg);
        ch.ack(msg);
        if (!spec.quiet) this.log.info({ queue: spec.queue, type: envelope.type, eventId: envelope.eventId }, 'mesaj işlendi');
      } catch (err) {
        const retries = Number(msg.properties.headers?.['x-retries'] ?? 0);
        if (retries < MAX_RETRIES) {
          this.log.warn({ queue: spec.queue, eventId: envelope.eventId, retries, err: (err as Error).message }, 'mesaj işlenemedi, yeniden denenecek');
          setTimeout(() => {
            try {
              ch.sendToQueue(spec.queue, msg.content, { ...msg.properties, headers: { ...msg.properties.headers, 'x-retries': retries + 1 } });
              ch.ack(msg);
            } catch {
              ch.nack(msg, false, true);
            }
          }, 500 * (retries + 1));
        } else {
          this.log.error({ queue: spec.queue, eventId: envelope.eventId, err: (err as Error).message }, 'mesaj DLQ’ya gönderildi');
          ch.nack(msg, false, false);
        }
      }
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.conn?.close().catch(() => undefined);
  }
}

export function makeEnvelope<T extends Record<string, unknown>>(source: string, type: string, data: T): EventEnvelope<T> {
  return {
    eventId: randomUUID(),
    type,
    source,
    occurredAt: new Date().toISOString(),
    correlationId: getCorrelationId(),
    data,
  };
}
