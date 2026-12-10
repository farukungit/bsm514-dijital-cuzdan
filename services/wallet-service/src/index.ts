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
  type Pool,
} from '@cuzdan/common';
import { applyOperation, maskName, type OperationRow, type WalletRow } from './operations.js';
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
    const ins = await pool.query(
      `INSERT INTO wallets (id, user_id, account_no, owner_name, balance_minor, status)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [u.walletId, u.id, u.accountNo, u.fullName, u.balanceMinor, u.walletStatus],
    );
    if (ins.rowCount && u.balanceMinor > 0) {
      await pool.query(
        `INSERT INTO wallet_operations (id, wallet_id, type, amount_minor, balance_after_minor, idempotency_key)
         VALUES ($1,$2,'DEPOSIT',$3,$3,$4) ON CONFLICT DO NOTHING`,
        [randomUUID(), u.walletId, u.balanceMinor, `seed:${u.walletId}`],
      );
    }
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

  const missing = spec.unbound();
  if (missing.length) throw new Error(`Spec'te olup kodda olmayan operasyonlar: ${missing.join(', ')}`);
  await listen(rt);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
