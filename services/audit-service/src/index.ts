import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerResponse } from 'node:http';
import {
  createRuntime,
  listen,
  requiredEnv,
  OpenApiSpec,
  JwtVerifier,
  requireRole,
  currentUser,
  handleOnce,
  EVENTS_EXCHANGE,
  LOGS_EXCHANGE,
  money,
  type EventEnvelope,
  type AuthUser,
} from '@cuzdan/common';

const here = dirname(fileURLToPath(import.meta.url));
const SERVICE = 'audit-service';

interface TransferEventData {
  transferId?: string;
  senderUserId?: string;
  receiverUserId?: string;
  fromAccountNo?: string;
  toAccountNo?: string;
  fromOwnerName?: string;
  toOwnerName?: string;
  amountMinor?: number;
  failureMessage?: string | null;
}

interface Subscriber {
  user: AuthUser;
  transferId?: string;
  res: ServerResponse;
}

/** SSE abonelikleri: USER yalnız tarafı olduğu transferlerin olaylarını, ADMIN hepsini alır. */
class EventHub {
  private subs = new Set<Subscriber>();
  private seq = 0;

  add(s: Subscriber): () => void {
    this.subs.add(s);
    return () => this.subs.delete(s);
  }

  get size(): number {
    return this.subs.size;
  }

  publish(env: EventEnvelope): void {
    const d = env.data as TransferEventData;
    const payload = `id: ${++this.seq}\nevent: ${env.type}\ndata: ${JSON.stringify(env)}\n\n`;
    for (const s of this.subs) {
      const isParty = d.senderUserId === s.user.id || d.receiverUserId === s.user.id;
      if (s.user.role !== 'ADMIN' && !isParty) continue;
      if (s.transferId && d.transferId !== s.transferId) continue;
      s.res.write(payload);
    }
  }

  ping(): void {
    for (const s of this.subs) s.res.write(`: keepalive ${Date.now()}\n\n`);
  }
}

const tl = (minor?: number) => (typeof minor === 'number' ? money(minor).formatted : '');

/** Olaydan kullanıcı bildirimleri türetir. */
function notificationsFor(env: EventEnvelope): { userId: string; kind: string; title: string; body: string; transferId?: string }[] {
  const d = env.data as TransferEventData & { email?: string; fullName?: string; userId?: string };
  switch (env.type) {
    case 'user.registered':
      return d.userId ? [{ userId: d.userId, kind: 'WELCOME', title: 'Hoş geldiniz', body: `Merhaba ${d.fullName ?? ''}, cüzdanınız açıldı.` }] : [];
    case 'transfer.completed':
      return [
        { userId: d.senderUserId!, kind: 'TRANSFER_SENT', title: 'Transfer tamamlandı', body: `${d.toOwnerName} (${d.toAccountNo}) hesabına ${tl(d.amountMinor)} gönderildi.`, transferId: d.transferId },
        { userId: d.receiverUserId!, kind: 'TRANSFER_RECEIVED', title: 'Para geldi', body: `${d.fromOwnerName} (${d.fromAccountNo}) size ${tl(d.amountMinor)} gönderdi.`, transferId: d.transferId },
      ];
    case 'transfer.rolled_back':
      return [
        {
          userId: d.senderUserId!,
          kind: 'TRANSFER_ROLLED_BACK',
          title: 'Transfer geri alındı',
          body: `${d.toAccountNo} hesabına ${tl(d.amountMinor)} transfer tamamlanamadı; tutar hesabınıza iade edildi. Sebep: ${d.failureMessage ?? '-'}`,
          transferId: d.transferId,
        },
      ];
    case 'transfer.failed':
      return [
        { userId: d.senderUserId!, kind: 'TRANSFER_FAILED', title: 'Transfer reddedildi', body: `${tl(d.amountMinor)} transfer gerçekleşmedi: ${d.failureMessage ?? '-'}`, transferId: d.transferId },
      ];
    default:
      return [];
  }
}

async function main() {
  const rt = await createRuntime({
    name: SERVICE,
    databaseUrl: requiredEnv('DATABASE_URL'),
    migrationsDir: join(here, '..', 'migrations'),
    rabbitUrl: requiredEnv('RABBITMQ_URL'),
  });
  const { app, pool, rabbit, log } = rt as Required<typeof rt>;
  const hub = new EventHub();

  // ASENKRON 1: tüm alan olayları → değişmez deftere + bildirimlere + canlı SSE akışına.
  await rabbit.consume({
    queue: 'audit.domain-events',
    exchange: EVENTS_EXCHANGE,
    routingKeys: ['transfer.#', 'user.#'],
    prefetch: 50,
    quiet: true,
    handler: async (env) => {
      const d = env.data as TransferEventData;
      const fresh = await handleOnce(pool, SERVICE, env.eventId, async (c) => {
        await c.query('INSERT INTO events (event_id, type, source, correlation_id, transfer_id, occurred_at, data) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
          env.eventId,
          env.type,
          env.source,
          env.correlationId ?? null,
          d.transferId ?? null,
          env.occurredAt,
          env.data,
        ]);
        for (const n of notificationsFor(env)) {
          await c.query('INSERT INTO notifications (id, user_id, kind, title, body, transfer_id) VALUES ($1,$2,$3,$4,$5,$6)', [
            randomUUID(),
            n.userId,
            n.kind,
            n.title,
            n.body,
            n.transferId ?? null,
          ]);
        }
      });
      if (fresh) hub.publish(env);
      if (fresh && env.type !== 'transfer.saga.step') log.info({ type: env.type, transferId: d.transferId }, 'olay deftere yazıldı');
    },
  });

  // ASENKRON 2: tüm servislerin JSON logları (fanout) → tek yerde, korelasyon ID ile aranabilir.
  await rabbit.consume({
    queue: 'audit.logs',
    exchange: LOGS_EXCHANGE,
    routingKeys: [''],
    prefetch: 20,
    quiet: true,
    handler: async (msg) => {
      const batch = msg as unknown as { service: string; entries: Record<string, unknown>[] };
      if (!Array.isArray(batch.entries) || batch.entries.length === 0) return;
      const values: unknown[] = [];
      const tuples = batch.entries.map((e, i) => {
        const { time, level, service, correlationId, msg: text, ...rest } = e as Record<string, unknown>;
        delete rest.pid;
        delete rest.hostname;
        values.push(time ?? new Date().toISOString(), String(level ?? 'info'), String(service ?? batch.service), correlationId ?? null, String(text ?? ''), rest);
        const b = i * 6;
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6})`;
      });
      await pool.query(`INSERT INTO log_entries (time, level, service, correlation_id, msg, data) VALUES ${tuples.join(',')}`, values);
    },
  });

  // Merkezi log tablosu sınırsız büyümesin: 24 saatten eskiler silinir.
  const retention = setInterval(() => void pool.query("DELETE FROM log_entries WHERE time < now() - interval '24 hours'").catch(() => undefined), 60_000);
  const keepalive = setInterval(() => hub.ping(), 15_000);
  rt.onShutdown.unshift(() => {
    clearInterval(retention);
    clearInterval(keepalive);
  });

  const spec = await OpenApiSpec.load(join(process.env.OPENAPI_DIR ?? join(here, '..', '..', '..', 'openapi'), 'audit.yaml'));
  const jwt = new JwtVerifier(requiredEnv('JWKS_URL'));
  const auth = [jwt.authenticate];
  const admin = [jwt.authenticate, requireRole('ADMIN')];

  const toEvent = (r: { event_id: string; type: string; source: string; correlation_id: string | null; transfer_id: string | null; occurred_at: Date; data: unknown }) => ({
    eventId: r.event_id,
    type: r.type,
    source: r.source,
    ...(r.correlation_id ? { correlationId: r.correlation_id } : {}),
    ...(r.transfer_id ? { transferId: r.transfer_id } : {}),
    occurredAt: r.occurred_at.toISOString(),
    data: r.data as Record<string, unknown>,
  });
  const toLog = (r: { id: string; time: Date; level: string; service: string; correlation_id: string | null; msg: string; data: unknown }) => ({
    id: Number(r.id),
    time: r.time.toISOString(),
    level: r.level,
    service: r.service,
    ...(r.correlation_id ? { correlationId: r.correlation_id } : {}),
    msg: r.msg,
    data: (r.data ?? {}) as Record<string, unknown>,
  });

  spec.route(app, 'streamEvents', {
    preHandler: auth,
    handler: async (req, reply) => {
      const user = currentUser(req);
      const { transferId } = req.query as { transferId?: string };
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-correlation-id': String(req.id),
      });
      res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ role: user.role, subscribers: hub.size + 1 })}\n\n`);
      const remove = hub.add({ user, transferId, res });
      req.raw.on('close', remove);
    },
  });

  spec.route(app, 'listNotifications', {
    preHandler: auth,
    handler: async (req) => {
      const { limit } = req.query as { limit: number };
      const { rows } = await pool.query('SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2', [currentUser(req).id, limit]);
      return {
        items: rows.map((n) => ({
          id: n.id,
          kind: n.kind,
          title: n.title,
          body: n.body,
          ...(n.transfer_id ? { transferId: n.transfer_id } : {}),
          createdAt: (n.created_at as Date).toISOString(),
        })),
      };
    },
  });

  spec.route(app, 'adminListEvents', {
    preHandler: admin,
    handler: async (req) => {
      const q = req.query as { limit: number; transferId?: string };
      const { rows } = await pool.query('SELECT * FROM events WHERE ($1::uuid IS NULL OR transfer_id = $1) ORDER BY occurred_at DESC LIMIT $2', [q.transferId ?? null, q.limit]);
      return { items: rows.map(toEvent) };
    },
  });

  spec.route(app, 'adminSearchLogs', {
    preHandler: admin,
    handler: async (req) => {
      const q = req.query as { limit: number; correlationId?: string; service?: string; level?: string };
      const { rows } = await pool.query(
        `SELECT * FROM log_entries WHERE ($1::text IS NULL OR correlation_id = $1) AND ($2::text IS NULL OR service = $2) AND ($3::text IS NULL OR level = $3)
         ORDER BY time DESC, id DESC LIMIT $4`,
        [q.correlationId ?? null, q.service ?? null, q.level ?? null, q.limit],
      );
      return { items: rows.map(toLog) };
    },
  });

  spec.route(app, 'adminGetTrace', {
    preHandler: admin,
    handler: async (req) => {
      const { correlationId } = req.params as { correlationId: string };
      const [logs, events] = await Promise.all([
        pool.query('SELECT * FROM log_entries WHERE correlation_id = $1 ORDER BY time, id LIMIT 1000', [correlationId]),
        pool.query('SELECT * FROM events WHERE correlation_id = $1 ORDER BY occurred_at LIMIT 1000', [correlationId]),
      ]);
      const services = [...new Set([...logs.rows.map((l) => l.service as string), ...events.rows.map((e) => e.source as string)])];
      return { correlationId, services, logs: logs.rows.map(toLog), events: events.rows.map(toEvent) };
    },
  });

  spec.route(app, 'adminStats', {
    preHandler: admin,
    handler: async () => {
      const { rows } = await pool.query<{ completed: number; rolled_back: number; failed: number; volume: number; events: number; logs: number }>(
        `SELECT count(*) FILTER (WHERE type = 'transfer.completed')::int AS completed,
                count(*) FILTER (WHERE type = 'transfer.rolled_back')::int AS rolled_back,
                count(*) FILTER (WHERE type = 'transfer.failed')::int AS failed,
                coalesce(sum((data->>'amountMinor')::bigint) FILTER (WHERE type = 'transfer.completed'), 0)::bigint AS volume,
                count(*)::int AS events,
                (SELECT count(*)::int FROM log_entries) AS logs
           FROM events`,
      );
      const r = rows[0];
      return { completed: r.completed, rolledBack: r.rolled_back, failed: r.failed, volumeMinor: r.volume, events: r.events, logs: r.logs };
    },
  });

  const missing = spec.unbound();
  if (missing.length) throw new Error(`Spec'te olup kodda olmayan operasyonlar: ${missing.join(', ')}`);
  await listen(rt);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
