import type pg from 'pg';
import type { Logger } from 'pino';
import { EVENTS_EXCHANGE, makeEnvelope, type EventEnvelope, type Rabbit } from './rabbit.js';

/**
 * Transactional Outbox deseni.
 *
 * Sorun: "veritabanına yaz + kuyruğa yayınla" iki ayrı sistemdir; arada çökme olursa
 * ya olay kaybolur ya da veritabanında olmayan bir olay yayınlanır.
 * Çözüm: olayı, iş verisiyle AYNI transaction içinde outbox tablosuna yaz. Ayrı bir
 * relay döngüsü yayınlanmamış satırları okuyup RabbitMQ'ya gönderir (publisher confirm),
 * başarılıysa published_at işaretler. Sonuç: en az bir kez (at-least-once) teslim.
 * Tüketiciler eventId ile tekrarları eler (bkz. handleOnce).
 */
export const OUTBOX_DDL = `
CREATE TABLE IF NOT EXISTS outbox (
  id            BIGSERIAL PRIMARY KEY,
  event_id      UUID NOT NULL UNIQUE,
  routing_key   TEXT NOT NULL,
  envelope      JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at  TIMESTAMPTZ,
  attempts      INT NOT NULL DEFAULT 0,
  last_error    TEXT
);
CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_messages (
  message_id    UUID PRIMARY KEY,
  consumer      TEXT NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export async function enqueueEvent(
  client: pg.PoolClient,
  source: string,
  routingKey: string,
  data: Record<string, unknown>,
): Promise<EventEnvelope> {
  const env = makeEnvelope(source, routingKey, data);
  await client.query('INSERT INTO outbox (event_id, routing_key, envelope) VALUES ($1, $2, $3)', [env.eventId, routingKey, JSON.stringify(env)]);
  return env;
}

export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private pending = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly rabbit: Rabbit,
    private readonly log: Logger,
    private readonly intervalMs = 250,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Commit sonrası hemen çağrılır; olay beklemeden yayınlanır (canlı saga görselleştirmesi için). */
  kick(): void {
    void this.tick();
  }

  async tick(): Promise<void> {
    if (this.running) {
      this.pending = true;
      return;
    }
    if (!this.rabbit.ready) return;
    this.running = true;
    try {
      do {
        this.pending = false;
        await this.publishBatch();
      } while (this.pending);
    } finally {
      this.running = false;
    }
  }

  private async publishBatch(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: number; routing_key: string; envelope: EventEnvelope }>(
        'SELECT id, routing_key, envelope FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED',
      );
      for (const row of rows) {
        try {
          await this.rabbit.publish(EVENTS_EXCHANGE, row.routing_key, row.envelope);
          await client.query('UPDATE outbox SET published_at = now(), attempts = attempts + 1 WHERE id = $1', [row.id]);
        } catch (err) {
          await client.query('UPDATE outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1', [row.id, (err as Error).message]);
          this.log.warn({ outboxId: row.id, err: (err as Error).message }, 'outbox yayını başarısız, tekrar denenecek');
          break; // sıra korunur
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      this.log.warn({ err: (err as Error).message }, 'outbox relay hatası');
    } finally {
      client.release();
    }
  }
}

/**
 * Idempotent tüketici: mesaj ID'si processed_messages tablosuna, iş verisiyle aynı
 * transaction içinde yazılır. Aynı mesaj ikinci kez gelirse INSERT çakışır ve iş atlanır.
 * Dönüş: işlendiyse true, tekrar (duplicate) ise false.
 */
export async function handleOnce(
  pool: pg.Pool,
  consumer: string,
  messageId: string,
  work: (client: pg.PoolClient) => Promise<void>,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query('INSERT INTO processed_messages (message_id, consumer) VALUES ($1, $2) ON CONFLICT DO NOTHING', [messageId, consumer]);
    if (ins.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }
    await work(client);
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
