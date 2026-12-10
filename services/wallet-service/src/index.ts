import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRuntime,
  listen,
  requiredEnv,
  OpenApiSpec,
  JwtVerifier,
  requireRole,
  requireInternalKey,
  currentUser,
  Errors,
  handleOnce,
  EVENTS_EXCHANGE,
  DEMO_USERS,
  money,
  toDecimal,
  withTx,
  type Pool,
} from '@cuzdan/common';
import { applyOperation, maskName, type OperationRow, type WalletRow } from './operations.js';
import { postLedger, transferEffects, verifyLedger } from './ledger.js';
import type { components } from './generated/api.js';

type WalletV2 = components['schemas']['WalletV2'];
type WalletV1 = components['schemas']['WalletV1'];
type OperationRequest = components['schemas']['OperationRequest'];

const here = dirname(fileURLToPath(import.meta.url));
const SERVICE = 'wallet-service';

const toV2 = (w: WalletRow): WalletV2 => ({
  id: w.id,
  userId: w.user_id,
  accountNo: w.account_no,
  ownerName: w.owner_name,
  balance: money(w.balance_minor),
  status: w.status,
  version: w.version,
  updatedAt: w.updated_at.toISOString(),
});

const toV1 = (w: WalletRow): WalletV1 => ({
  id: w.id,
  accountNo: w.account_no,
  balance: toDecimal(w.balance_minor),
  currency: w.currency,
  status: w.status,
});

async function seed(pool: Pool): Promise<void> {
  for (const u of DEMO_USERS) {
    await withTx(pool, async (c) => {
      const ins = await c.query(
        `INSERT INTO wallets (id, user_id, account_no, owner_name, balance_minor, status)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [u.walletId, u.id, u.accountNo, u.fullName, u.balanceMinor, u.walletStatus],
      );
      if (ins.rowCount && u.balanceMinor > 0) {
        // Açılış bakiyesi de defterden geçer: EXTERNAL → cüzdan
        const opId = randomUUID();
        await c.query(
          `INSERT INTO wallet_operations (id, wallet_id, type, amount_minor, balance_after_minor, idempotency_key)
           VALUES ($1,$2,'DEPOSIT',$3,$3,$4)`,
          [opId, u.walletId, u.balanceMinor, `seed:${u.walletId}`],
        );
        await postLedger(c, opId, 'DEPOSIT', u.walletId, u.balanceMinor);
      }
    });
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
  if (process.env.SEED_DEMO !== 'false') await seed(pool);

  const spec = await OpenApiSpec.load(join(process.env.OPENAPI_DIR ?? join(here, '..', '..', '..', 'openapi'), 'wallet.yaml'));
  const jwt = new JwtVerifier(requiredEnv('JWKS_URL'));
  const auth = [jwt.authenticate];
  const admin = [jwt.authenticate, requireRole('ADMIN')];

  // ASENKRON: auth-service'in user.registered olayı → yeni kullanıcıya cüzdan aç.
  // handleOnce: aynı olay iki kez gelse bile tek cüzdan açılır (idempotent tüketici).
  await rabbit.consume({
    queue: 'wallet.user-registered',
    exchange: EVENTS_EXCHANGE,
    routingKeys: ['user.registered'],
    handler: async (env) => {
      const d = env.data as { userId: string; fullName: string };
      const created = await handleOnce(pool, SERVICE, env.eventId, async (c) => {
        const seq = await c.query<{ n: string }>("SELECT nextval('account_no_seq')::text AS n");
        await c.query('INSERT INTO wallets (id, user_id, account_no, owner_name) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id) DO NOTHING', [
          randomUUID(),
          d.userId,
          `CZ${seq.rows[0].n}`,
          d.fullName,
        ]);
      });
      log.info({ userId: d.userId, duplicate: !created }, created ? 'yeni kullanıcı için cüzdan açıldı' : 'tekrar eden olay atlandı');
    },
  });

  const walletOfUser = async (userId: string): Promise<WalletRow> => {
    const { rows } = await pool.query<WalletRow>('SELECT * FROM wallets WHERE user_id = $1', [userId]);
    if (!rows[0]) throw Errors.notFound('WALLET_NOT_FOUND', 'Cüzdan henüz oluşturulmadı, birkaç saniye sonra tekrar deneyin');
    return rows[0];
  };

  // ---------- Kullanıcı uçları ----------
  spec.route(app, 'getMyWalletV1', { preHandler: auth, handler: async (req) => toV1(await walletOfUser(currentUser(req).id)) });
  spec.route(app, 'getMyWalletV2', { preHandler: auth, handler: async (req) => toV2(await walletOfUser(currentUser(req).id)) });

  spec.route(app, 'listMyOperations', {
    preHandler: auth,
    handler: async (req) => {
      const q = req.query as { limit: number; offset: number };
      const w = await walletOfUser(currentUser(req).id);
      const [{ rows }, total] = await Promise.all([
        pool.query<OperationRow>('SELECT * FROM wallet_operations WHERE wallet_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3', [w.id, q.limit, q.offset]),
        pool.query<{ n: number }>('SELECT count(*)::int AS n FROM wallet_operations WHERE wallet_id = $1', [w.id]),
      ]);
      return {
        items: rows.map((o) => ({
          id: o.id,
          type: o.type,
          amount: money(o.amount_minor),
          balanceAfter: money(o.balance_after_minor),
          ...(o.transfer_id ? { transferId: o.transfer_id } : {}),
          createdAt: o.created_at.toISOString(),
        })),
        total: total.rows[0].n,
      };
    },
  });

  spec.route(app, 'lookupWallet', {
    preHandler: auth,
    handler: async (req) => {
      const { accountNo } = req.params as { accountNo: string };
      const { rows } = await pool.query<WalletRow>('SELECT * FROM wallets WHERE account_no = $1', [accountNo]);
      if (!rows[0]) throw Errors.notFound('ACCOUNT_NOT_FOUND', 'Bu numarada bir hesap yok');
      return { accountNo: rows[0].account_no, ownerName: maskName(rows[0].owner_name), status: rows[0].status };
    },
  });

  // ---------- Yönetim uçları (ADMIN) ----------
  spec.route(app, 'adminListWallets', {
    preHandler: admin,
    handler: async (req) => {
      const q = req.query as { limit: number; offset: number };
      const [{ rows }, total] = await Promise.all([
        pool.query<WalletRow>('SELECT * FROM wallets ORDER BY account_no LIMIT $1 OFFSET $2', [q.limit, q.offset]),
        pool.query<{ n: number }>('SELECT count(*)::int AS n FROM wallets'),
      ]);
      return { items: rows.map(toV2), total: total.rows[0].n };
    },
  });

  spec.route(app, 'adminDeposit', {
    preHandler: admin,
    handler: async (req) => {
      const { id } = req.params as { id: string };
      const key = String(req.headers['idempotency-key']);
      const { amountMinor } = req.body as { amountMinor: number };
      await applyOperation(pool, log, { walletId: id, type: 'DEPOSIT', amountMinor, idempotencyKey: `deposit:${key}` });
      const { rows } = await pool.query<WalletRow>('SELECT * FROM wallets WHERE id = $1', [id]);
      return toV2(rows[0]);
    },
  });

  spec.route(app, 'adminSetWalletStatus', {
    preHandler: admin,
    handler: async (req) => {
      const { id } = req.params as { id: string };
      const { status } = req.body as { status: 'ACTIVE' | 'CLOSED' };
      const { rows } = await pool.query<WalletRow>('UPDATE wallets SET status = $1, version = version + 1, updated_at = now() WHERE id = $2 RETURNING *', [status, id]);
      if (!rows[0]) throw Errors.notFound('WALLET_NOT_FOUND', 'Cüzdan bulunamadı');
      log.info({ walletId: id, status }, 'cüzdan durumu değiştirildi');
      return toV2(rows[0]);
    },
  });

  // ---------- İç uçlar (yalnız servisler arası, gateway dışarı açmaz) ----------
  spec.route(app, 'internalGetWalletByUser', {
    preHandler: [requireInternalKey],
    handler: async (req) => toV2(await walletOfUser((req.params as { userId: string }).userId)),
  });

  spec.route(app, 'internalGetWalletByAccount', {
    preHandler: [requireInternalKey],
    handler: async (req) => {
      const { rows } = await pool.query<WalletRow>('SELECT * FROM wallets WHERE account_no = $1', [(req.params as { accountNo: string }).accountNo]);
      if (!rows[0]) throw Errors.notFound('ACCOUNT_NOT_FOUND', 'Bu numarada bir hesap yok');
      return toV2(rows[0]);
    },
  });

  spec.route(app, 'internalApplyOperation', {
    preHandler: [requireInternalKey],
    handler: async (req) => applyOperation(pool, log, req.body as OperationRequest),
  });

  // ---------- Çift taraflı defter ----------
  spec.route(app, 'adminVerifyLedger', { preHandler: admin, handler: async () => verifyLedger(pool) });

  spec.route(app, 'adminListLedgerEntries', {
    preHandler: admin,
    handler: async (req) => {
      const q = req.query as { limit: number; transferId?: string; account?: string };
      const { rows } = await pool.query<{ id: string; journal_id: string; account: string; amount_minor: number; type: string; transfer_id: string | null; created_at: Date; account_no: string | null }>(
        `SELECT l.id, l.journal_id, l.account, l.amount_minor, o.type, o.transfer_id, l.created_at, w.account_no
           FROM ledger_entries l JOIN wallet_operations o ON o.id = l.journal_id
           LEFT JOIN wallets w ON l.account = 'W:' || w.id
          WHERE ($1::uuid IS NULL OR o.transfer_id = $1) AND ($2::text IS NULL OR l.account = $2)
          ORDER BY l.id DESC LIMIT $3`,
        [q.transferId ?? null, q.account ?? null, q.limit],
      );
      return {
        items: rows.map((r) => ({
          id: Number(r.id),
          journalId: r.journal_id,
          account: r.account,
          ...(r.account_no ? { accountNo: r.account_no } : {}),
          amountMinor: r.amount_minor,
          operationType: r.type,
          ...(r.transfer_id ? { transferId: r.transfer_id } : {}),
          createdAt: r.created_at.toISOString(),
        })),
      };
    },
  });

  spec.route(app, 'internalTransferEffects', {
    preHandler: [requireInternalKey],
    handler: async (req) => ({ items: await transferEffects(pool, (req.body as { transferIds: string[] }).transferIds) }),
  });

  spec.route(app, 'internalGetOperation', {
    preHandler: [requireInternalKey],
    handler: async (req) => {
      const { rows } = await pool.query<OperationRow>('SELECT * FROM wallet_operations WHERE idempotency_key = $1', [(req.params as { idempotencyKey: string }).idempotencyKey]);
      if (!rows[0]) throw Errors.notFound('OPERATION_NOT_FOUND', 'Bu anahtarla uygulanmış işlem yok');
      const r = rows[0];
      return { operationId: r.id, walletId: r.wallet_id, type: r.type, amountMinor: r.amount_minor, balanceAfterMinor: r.balance_after_minor, replayed: true };
    },
  });

  spec.route(app, 'internalVerifyLedger', { preHandler: [requireInternalKey], handler: async () => verifyLedger(pool) });

  // Bütünlük testi hesapları: sabit kimlikli, idempotent hazırlık (tekrar çağrı yeni para yaratmaz).
  spec.route(app, 'internalEnsureTestWallets', {
    preHandler: [requireInternalKey],
    handler: async (req) => {
      const { count } = req.body as { count: number };
      const out: WalletRow[] = [];
      for (let i = 1; i <= count; i++) {
        const nn = String(i).padStart(2, '0');
        const walletId = `7e57a11e-0000-4000-8000-0000000000${nn}`;
        await pool.query(
          `INSERT INTO wallets (id, user_id, account_no, owner_name, status, is_test)
           VALUES ($1,$2,$3,$4,$5,true) ON CONFLICT (id) DO NOTHING`,
          [walletId, `7e570000-0000-4000-8000-0000000000${nn}`, `CZ900000${nn}`, `Test Hesabı ${nn}`, i === count ? 'CLOSED' : 'ACTIVE'],
        );
        const { rows } = await pool.query<WalletRow>('SELECT * FROM wallets WHERE id = $1', [walletId]);
        if (rows[0].status === 'ACTIVE') {
          await applyOperation(pool, log, { walletId, type: 'DEPOSIT', amountMinor: 100_000, idempotencyKey: `test-wallet-opening:${walletId}` });
        }
        out.push((await pool.query<WalletRow>('SELECT * FROM wallets WHERE id = $1', [walletId])).rows[0]);
      }
      return { items: out.map(toV2) };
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
