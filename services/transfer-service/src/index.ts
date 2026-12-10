import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRuntime,
  listen,
  requiredEnv,
  OpenApiSpec,
  JwtVerifier,
  requireRole,
  currentUser,
  Errors,
  OutboxRelay,
  enqueueEvent,
  withTx,
  money,
  toDecimal,
  runWithContext,
  getCorrelationId,
  newCorrelationId,
  type Pool,
} from '@cuzdan/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { SagaOrchestrator, TERMINAL, type TransferRecord } from './saga.js';
import { PgSagaStore, fromRow, eventBase, type StepRow, type TransferRow } from './store.js';
import { createPorts } from './ports.js';
import { IntegrityRunner, type IntegrityParams } from './integrity.js';
import type { components } from './generated/api.js';

type TransferV1 = components['schemas']['TransferV1'];
type TransferV2 = components['schemas']['TransferV2'];
type CreateTransferRequest = components['schemas']['CreateTransferRequest'];

const here = dirname(fileURLToPath(import.meta.url));
const SERVICE = 'transfer-service';

// ---------- Temsil dönüştürücüleri (v1 ↔ v2 farkı burada) ----------
export function toV1(t: TransferRecord): TransferV1 {
  return {
    id: t.id,
    status: t.status,
    fromAccountNo: t.fromAccountNo,
    toAccountNo: t.toAccountNo,
    amount: toDecimal(t.amountMinor),
    currency: 'TRY',
    ...(t.description ? { description: t.description } : {}),
    ...(t.failureMessage ? { failureReason: t.failureMessage } : {}),
    createdAt: t.createdAt.toISOString(),
  };
}

export function sagaState(t: TransferRecord): 'RUNNING' | 'COMPLETED' | 'COMPENSATED' | 'FAILED' {
  if (t.status === 'COMPLETED') return 'COMPLETED';
  if (t.status === 'ROLLED_BACK') return 'COMPENSATED';
  if (t.status === 'FAILED') return 'FAILED';
  return 'RUNNING';
}

export function toV2(t: TransferRecord, steps: StepRow[], viewerId?: string): TransferV2 {
  return {
    id: t.id,
    status: t.status,
    ...(viewerId ? { direction: viewerId === t.receiverUserId && viewerId !== t.senderUserId ? 'INCOMING' : 'OUTGOING' } : {}),
    from: { accountNo: t.fromAccountNo, ownerName: t.fromOwnerName },
    to: { accountNo: t.toAccountNo, ownerName: t.toOwnerName },
    amount: money(t.amountMinor),
    ...(t.description ? { description: t.description } : {}),
    ...(t.failureCode ? { failure: { code: t.failureCode, message: t.failureMessage ?? '' } } : {}),
    ...(t.correlationId ? { correlationId: t.correlationId } : {}),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    saga: {
      state: sagaState(t),
      compensated: steps.some((s) => s.compensation && s.status === 'SUCCEEDED') || t.status === 'ROLLED_BACK',
      steps: steps.map((s) => ({
        step: s.step,
        status: s.status,
        attempt: s.attempt,
        compensation: s.compensation,
        ...(s.detail ? { detail: s.detail } : {}),
        startedAt: s.started_at.toISOString(),
        ...(s.finished_at ? { finishedAt: s.finished_at.toISOString() } : {}),
      })),
    },
    links: { self: `/api/v2/transfers/${t.id}`, events: `/api/v1/events/stream?transferId=${t.id}` },
  };
}

/** RFC 7240: "Prefer: wait=5" → en fazla 5 sn (üst sınır 15) */
const parseWait = (h: unknown): number => {
  const m = typeof h === 'string' ? /wait=(\d+)/.exec(h) : null;
  return m ? Math.min(Number(m[1]), 15) * 1000 : 0;
};

const requestHash = (b: CreateTransferRequest) =>
  createHash('sha256')
    .update(JSON.stringify([b.toAccountNo, b.amountMinor, b.description ?? '']))
    .digest('hex');

async function main() {
  const rt = await createRuntime({
    name: SERVICE,
    databaseUrl: requiredEnv('DATABASE_URL'),
    migrationsDir: join(here, '..', 'migrations'),
    rabbitUrl: requiredEnv('RABBITMQ_URL'),
  });
  const { app, pool, rabbit, log } = rt as Required<typeof rt>;
  const relay = new OutboxRelay(pool, rabbit, log);
  relay.start();
  rt.onShutdown.unshift(() => relay.stop());

  const store = new PgSagaStore(pool, relay);
  const { ports, wallets, rethrow, breakers, bulkheads } = createPorts(log, {
    walletUrl: requiredEnv('WALLET_URL'),
    fraudUrl: requiredEnv('FRAUD_URL'),
    timeoutMs: Number(process.env.CALL_TIMEOUT_MS ?? 3000),
  });
  const saga = new SagaOrchestrator(store, ports, log, {
    stepDelayMs: Number(process.env.DEMO_STEP_DELAY_MS ?? 700),
    maxAttempts: 3,
    backoffMs: 200,
  });
  rt.readinessChecks.walletService = async () => {
    const r = await fetch(`${requiredEnv('WALLET_URL')}/health/live`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) throw new Error(String(r.status));
  };

  const spec = await OpenApiSpec.load(join(process.env.OPENAPI_DIR ?? join(here, '..', '..', '..', 'openapi'), 'transfer.yaml'));
  const jwt = new JwtVerifier(requiredEnv('JWKS_URL'));
  const auth = [jwt.authenticate];
  const admin = [jwt.authenticate, requireRole('ADMIN')];

  const loadV2 = async (t: TransferRecord, viewerId?: string) => toV2(t, await store.steps(t.id), viewerId);

  /** Kullanıcı yalnız tarafı olduğu transferi görebilir; ADMIN hepsini. */
  const loadVisible = async (req: FastifyRequest): Promise<TransferRecord> => {
    const user = currentUser(req);
    const t = await store.get((req.params as { id: string }).id);
    if (!t || (user.role !== 'ADMIN' && t.senderUserId !== user.id && t.receiverUserId !== user.id)) {
      throw Errors.notFound('TRANSFER_NOT_FOUND', 'Transfer bulunamadı');
    }
    return t;
  };

  /** Saga'yı başlatır; Prefer: wait verilmişse bitmesini (en fazla N sn) bekler. */
  const runSaga = async (t: TransferRecord, waitMs: number): Promise<TransferRecord> => {
    const p = saga.start(t.id);
    if (waitMs > 0) {
      await Promise.race([p, new Promise((r) => setTimeout(r, waitMs))]);
      return (await store.get(t.id)) ?? t;
    }
    return t;
  };

  /**
   * Transfer oluşturma (v1 ve v2 ortak). Çift işlem engeli:
   * (gönderen, Idempotency-Key) benzersizdir. Aynı anahtar + aynı gövde → ilk transfer döner (200);
   * aynı anahtar + farklı gövde → 422. Eşzamanlı iki istek yarışırsa UNIQUE kısıtı birini durdurur.
   */
  const createTransfer = async (req: FastifyRequest, reply: FastifyReply): Promise<{ t: TransferRecord; replayed: boolean }> => {
    const user = currentUser(req);
    const body = req.body as CreateTransferRequest;
    const key = String(req.headers['idempotency-key']);
    const hash = requestHash(body);

    const findExisting = async () => {
      const { rows } = await pool.query<TransferRow & { request_hash: string }>('SELECT * FROM transfers WHERE sender_user_id = $1 AND idempotency_key = $2', [
        user.id,
        key,
      ]);
      if (!rows[0]) return null;
      if (rows[0].request_hash !== hash) {
        throw Errors.unprocessable('IDEMPOTENCY_KEY_REUSED', 'Bu Idempotency-Key farklı içerikli bir istekte zaten kullanıldı');
      }
      return fromRow(rows[0]);
    };

    const existing = await findExisting();
    if (existing) {
      reply.header('idempotent-replayed', 'true');
      return { t: existing, replayed: true };
    }

    // Senkron doğrulama: hesaplar var mı, kendine transfer mi? (kullanıcıya hızlı ve anlamlı hata)
    const sender = await wallets.byUser(user.id).catch(rethrow);
    if (sender.accountNo === body.toAccountNo) throw Errors.unprocessable('SAME_ACCOUNT', 'Kendi hesabınıza transfer yapamazsınız');
    const receiver = await wallets.byAccount(body.toAccountNo).catch(rethrow);

    const id = randomUUID();
    const cid = getCorrelationId() ?? newCorrelationId();
    try {
      const row = await withTx(pool, async (c) => {
        const { rows } = await c.query<TransferRow>(
          `INSERT INTO transfers (id, sender_user_id, sender_wallet_id, from_account_no, from_owner_name, receiver_user_id, receiver_wallet_id,
                                  to_account_no, to_owner_name, amount_minor, description, status, idempotency_key, request_hash, correlation_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING',$12,$13,$14) RETURNING *`,
          [id, user.id, sender.id, sender.accountNo, sender.ownerName, receiver.userId, receiver.id, receiver.accountNo, receiver.ownerName, body.amountMinor, body.description ?? null, key, hash, cid],
        );
        const t = fromRow(rows[0]);
        await enqueueEvent(c, SERVICE, 'transfer.created', { ...eventBase(t), description: t.description, fromOwnerName: t.fromOwnerName, toOwnerName: t.toOwnerName });
        return t;
      });
      relay.kick();
      log.info({ transferId: id, amountMinor: body.amountMinor, to: body.toAccountNo }, 'transfer oluşturuldu, saga başlıyor');
      return { t: row, replayed: false };
    } catch (err) {
      // Aynı anahtarla eşzamanlı ikinci istek: UNIQUE ihlali → kazanan transferi döndür.
      if ((err as { code?: string }).code === '23505') {
        const again = await findExisting();
        if (again) {
          reply.header('idempotent-replayed', 'true');
          return { t: again, replayed: true };
        }
      }
      throw err;
    }
  };

  spec.route(app, 'createTransferV1', {
    preHandler: auth,
    handler: async (req, reply) => {
      const { t, replayed } = await createTransfer(req, reply);
      const final = replayed ? t : await runSaga(t, parseWait(req.headers.prefer));
      reply.header('location', `/api/v1/transfers/${t.id}`);
      return reply.status(replayed ? 200 : 202).send(toV1(final));
    },
  });

  spec.route(app, 'createTransferV2', {
    preHandler: auth,
    handler: async (req, reply) => {
      const { t, replayed } = await createTransfer(req, reply);
      const final = replayed ? t : await runSaga(t, parseWait(req.headers.prefer));
      reply.header('location', `/api/v2/transfers/${t.id}`);
      // v2: saga bittiyse 200 (nihai sonuç), sürüyorsa 202 (kabul edildi)
      const status = replayed || TERMINAL.includes(final.status) ? 200 : 202;
      return reply.status(status).send(await loadV2(final, currentUser(req).id));
    },
  });

  spec.route(app, 'getTransferV1', { preHandler: auth, handler: async (req) => toV1(await loadVisible(req)) });
  spec.route(app, 'getTransferV2', { preHandler: auth, handler: async (req) => loadV2(await loadVisible(req), currentUser(req).id) });

  // v1: offset sayfalama, yalnız giden transferler
  spec.route(app, 'listTransfersV1', {
    preHandler: auth,
    handler: async (req) => {
      const q = req.query as { limit: number; offset: number };
      const uid = currentUser(req).id;
      const [{ rows }, total] = await Promise.all([
        pool.query<TransferRow>('SELECT * FROM transfers WHERE sender_user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3', [uid, q.limit, q.offset]),
        pool.query<{ n: number }>('SELECT count(*)::int AS n FROM transfers WHERE sender_user_id = $1', [uid]),
      ]);
      return { items: rows.map((r) => toV1(fromRow(r))), total: total.rows[0].n };
    },
  });

  // v2: imleç (keyset) sayfalama, giden + gelen, saga bilgisiyle. Araya kayıt girse de sayfa kaymaz.
  spec.route(app, 'listTransfersV2', {
    preHandler: auth,
    handler: async (req) => {
      const q = req.query as { limit: number; cursor?: string };
      const uid = currentUser(req).id;
      let cursor: { c: string; i: string } | null = null;
      if (q.cursor) {
        try {
          cursor = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8')) as { c: string; i: string };
        } catch {
          throw Errors.badRequest('INVALID_CURSOR', 'Geçersiz imleç');
        }
      }
      const { rows } = await pool.query<TransferRow>(
        `SELECT * FROM transfers WHERE (sender_user_id = $1 OR receiver_user_id = $1)
           AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
         ORDER BY created_at DESC, id DESC LIMIT $4`,
        [uid, cursor?.c ?? null, cursor?.i ?? '00000000-0000-0000-0000-000000000000', q.limit + 1],
      );
      const page = rows.slice(0, q.limit);
      const items = await Promise.all(page.map((r) => loadV2(fromRow(r), uid)));
      const last = page[page.length - 1];
      return {
        items,
        ...(rows.length > q.limit && last ? { nextCursor: Buffer.from(JSON.stringify({ c: last.created_at.toISOString(), i: last.id })).toString('base64url') } : {}),
      };
    },
  });

  spec.route(app, 'adminListTransfers', {
    preHandler: admin,
    handler: async (req) => {
      const q = req.query as { limit: number; offset: number; status?: string };
      const [{ rows }, total] = await Promise.all([
        pool.query<TransferRow>('SELECT * FROM transfers WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT $2 OFFSET $3', [q.status ?? null, q.limit, q.offset]),
        pool.query<{ n: number }>('SELECT count(*)::int AS n FROM transfers WHERE ($1::text IS NULL OR status = $1)', [q.status ?? null]),
      ]);
      return { items: await Promise.all(rows.map((r) => loadV2(fromRow(r)))), total: total.rows[0].n };
    },
  });

  const faultView = async () => {
    const { rows } = await pool.query<{ step: string; mode: string; probability: number; updated_at: Date }>('SELECT * FROM fault_injection WHERE id = 1');
    return { step: rows[0].step, mode: rows[0].mode, probability: rows[0].probability, updatedAt: rows[0].updated_at.toISOString() };
  };
  spec.route(app, 'getFaultInjection', { preHandler: admin, handler: faultView });
  spec.route(app, 'setFaultInjection', {
    preHandler: admin,
    handler: async (req) => {
      const b = req.body as { step: string; mode: string; probability?: number };
      if (b.step === 'ANY' && b.mode !== 'RANDOM') throw Errors.badRequest('INVALID_FAULT', 'ANY adımı yalnız RANDOM modunda kullanılabilir');
      await pool.query('UPDATE fault_injection SET step = $1, mode = $2, probability = $3, updated_at = now() WHERE id = 1', [
        b.step,
        b.mode,
        b.mode === 'RANDOM' ? (b.probability ?? 0.3) : 0,
      ]);
      log.warn({ fault: b }, 'hata enjeksiyonu ayarlandı');
      return faultView();
    },
  });

  // ---------- Bütünlük testi ----------
  const integrity = new IntegrityRunner(pool, saga, log, requiredEnv('WALLET_URL'));
  await integrity.recoverOnStartup();
  spec.route(app, 'startIntegrityTest', {
    preHandler: admin,
    handler: async (req, reply) => {
      const b = (req.body ?? {}) as Partial<IntegrityParams>;
      const run = await integrity.start({ count: b.count ?? 1000, concurrency: b.concurrency ?? 16, faultProbability: b.faultProbability ?? 0.15 });
      reply.header('location', `/api/v1/admin/integrity-tests/${run.id}`);
      return reply.status(202).send(run);
    },
  });
  spec.route(app, 'listIntegrityTests', { preHandler: admin, handler: async () => ({ items: await integrity.list() }) });
  spec.route(app, 'getIntegrityTest', {
    preHandler: admin,
    handler: async (req) => {
      const run = await integrity.get((req.params as { id: string }).id);
      if (!run) throw Errors.notFound('INTEGRITY_TEST_NOT_FOUND', 'Bütünlük testi bulunamadı');
      return run;
    },
  });

  app.get('/internal/breakers', async () => ({ breakers: breakers.map((b) => b.status), bulkheads: bulkheads.map((b) => b.status) }));

  const missing = spec.unbound();
  if (missing.length) throw new Error(`Spec'te olup kodda olmayan operasyonlar: ${missing.join(', ')}`);

  // KURTARMA DÖNGÜSÜ: servis çöktüyse ya da telafi geçici olarak başarısızsa yarım kalan sagalar
  // burada kaldıkları durumdan, kendi korelasyon ID'leriyle sürdürülür. Para asla "arada" kalmaz.
  const recover = async (pool: Pool) => {
    const { rows } = await pool.query<TransferRow>(
      `SELECT * FROM transfers WHERE status IN ('PENDING','DEBITED','CREDITED','COMPENSATING') AND updated_at < now() - interval '3 seconds' ORDER BY updated_at LIMIT 50`,
    );
    for (const r of rows) {
      if (saga.isRunning(r.id)) continue;
      log.info({ transferId: r.id, status: r.status }, 'kurtarma: yarım kalan saga sürdürülüyor');
      void runWithContext({ correlationId: r.correlation_id ?? newCorrelationId() }, () => saga.start(r.id));
    }
  };
  const timer = setInterval(() => void recover(pool).catch((err) => log.error({ err: (err as Error).message }, 'kurtarma turu hata verdi')), 5000);
  rt.onShutdown.unshift(() => clearInterval(timer));

  await listen(rt);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
