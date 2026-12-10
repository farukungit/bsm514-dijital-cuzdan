import { randomUUID } from 'node:crypto';
import { Errors, type Pool, type PoolClient, type Logger } from '@cuzdan/common';

import { postLedger } from './ledger.js';

export type OpType = 'DEBIT' | 'CREDIT' | 'REFUND' | 'DEPOSIT';

export interface WalletRow {
  id: string;
  user_id: string;
  account_no: string;
  owner_name: string;
  balance_minor: number;
  currency: string;
  status: 'ACTIVE' | 'CLOSED';
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface OperationRow {
  id: string;
  wallet_id: string;
  type: OpType;
  amount_minor: number;
  balance_after_minor: number;
  idempotency_key: string;
  transfer_id: string | null;
  created_at: Date;
}

export interface OperationInput {
  walletId: string;
  type: OpType;
  amountMinor: number;
  idempotencyKey: string;
  transferId?: string;
}

export interface OperationResult {
  operationId: string;
  walletId: string;
  type: OpType;
  amountMinor: number;
  balanceAfterMinor: number;
  replayed: boolean;
}

const MAX_ATTEMPTS = 5;

const fromRow = (r: OperationRow, replayed: boolean): OperationResult => ({
  operationId: r.id,
  walletId: r.wallet_id,
  type: r.type,
  amountMinor: r.amount_minor,
  balanceAfterMinor: r.balance_after_minor,
  replayed,
});

/**
 * Bakiye değiştiren TEK fonksiyon.
 *
 * 1) Idempotency: aynı anahtarla daha önce işlem yapıldıysa bakiyeye dokunmadan ilk sonucu döner.
 * 2) İyimser kilitleme: bakiye "UPDATE ... WHERE version = okunan_version" ile yazılır. Bu arada
 *    başka bir işlem cüzdanı değiştirdiyse 0 satır güncellenir; okuma-hesaplama-yazma yeniden denenir.
 *    Satırı uzun süre kilitlemek (SELECT FOR UPDATE) yerine çakışma nadir olduğu varsayımıyla çalışır.
 * 3) Her hareket çift taraflı deftere aynı transaction'da işlenir (bkz. ledger.ts).
 * 4) İş kuralları: kapalı cüzdan borçlandırılamaz/alacaklandırılamaz, bakiye eksiye düşemez,
 *    iade (REFUND) yalnızca aynı transferin önceki bir borcuna karşılık ve en fazla onun tutarı kadar yapılabilir.
 */
export async function applyOperation(pool: Pool, log: Logger, input: OperationInput): Promise<OperationResult> {
  const replay = await findByKey(pool, input);
  if (replay) return replay;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { rows } = await pool.query<WalletRow>('SELECT * FROM wallets WHERE id = $1', [input.walletId]);
    const wallet = rows[0];
    if (!wallet) throw Errors.notFound('WALLET_NOT_FOUND', 'Cüzdan bulunamadı');
    if (wallet.status === 'CLOSED' && input.type !== 'REFUND') {
      throw Errors.unprocessable('WALLET_CLOSED', `${wallet.account_no} numaralı hesap kapalı`);
    }
    const delta = input.type === 'DEBIT' ? -input.amountMinor : input.amountMinor;
    const newBalance = wallet.balance_minor + delta;
    if (newBalance < 0) {
      throw Errors.unprocessable('INSUFFICIENT_FUNDS', 'Bakiye yetersiz', { balanceMinor: wallet.balance_minor, requestedMinor: input.amountMinor });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (input.transferId) {
        // Aynı transferin borç ve iadesi sıraya girer (bkz. 003 migration'ı: iptal önce gelirse).
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.transferId]);
        const blocked = await transferGuard(client, input, wallet.id);
        if (blocked) {
          await client.query('COMMIT'); // iptal kaydı (varsa) kalıcı olsun
          throw blocked;
        }
      }
      const upd = await client.query('UPDATE wallets SET balance_minor = $1, version = version + 1, updated_at = now() WHERE id = $2 AND version = $3', [
        newBalance,
        wallet.id,
        wallet.version,
      ]);
      if (upd.rowCount === 0) {
        await client.query('ROLLBACK');
        log.warn({ walletId: wallet.id, attempt, version: wallet.version }, 'iyimser kilit çakışması, yeniden deneniyor');
        await new Promise((r) => setTimeout(r, 10 * attempt + Math.random() * 20));
        continue;
      }
      const ins = await client.query<OperationRow>(
        `INSERT INTO wallet_operations (id, wallet_id, type, amount_minor, balance_after_minor, idempotency_key, transfer_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [randomUUID(), wallet.id, input.type, input.amountMinor, newBalance, input.idempotencyKey, input.transferId ?? null],
      );
      // Çift taraflı defter: bakiye ile AYNI transaction'da; dengesizse commit reddedilir.
      await postLedger(client, ins.rows[0].id, input.type, wallet.id, input.amountMinor);
      await client.query('COMMIT');
      log.info({ walletId: wallet.id, type: input.type, amountMinor: input.amountMinor, balanceAfterMinor: newBalance, version: wallet.version + 1 }, 'bakiye güncellendi');
      return fromRow(ins.rows[0], false);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      // Aynı anahtarla eşzamanlı ikinci istek: UNIQUE kısıtı yakalar, ilk sonucu döneriz.
      if ((err as { code?: string }).code === '23505') {
        const again = await findByKey(pool, input);
        if (again) return again;
      }
      throw err;
    } finally {
      client.release();
    }
  }
  throw Errors.conflict('CONCURRENT_MODIFICATION', 'Cüzdan çok sık güncelleniyor, lütfen tekrar deneyin');
}

/**
 * Transfer kuralları (advisory lock altında çalışır):
 *  - DEBIT: transfer daha önce iptal edildiyse (iade borçtan önce geldiyse) reddedilir.
 *  - REFUND: yalnız aynı transferin borcuna karşılık ve en fazla onun kadar. Hiç borç yoksa transfer
 *    iptal olarak işaretlenir; böylece yolda kalmış bir borç sonradan yazılamaz.
 */
async function transferGuard(c: PoolClient, input: OperationInput, walletId: string): Promise<Error | null> {
  if (input.type === 'DEBIT') {
    const { rowCount } = await c.query('SELECT 1 FROM transfer_cancellations WHERE transfer_id = $1', [input.transferId]);
    return rowCount ? Errors.unprocessable('TRANSFER_CANCELLED', 'Bu transfer telafi edildi; borçlandırma artık yapılamaz') : null;
  }
  if (input.type === 'REFUND') {
    const { rows } = await c.query<{ debited: string; refunded: string }>(
      `SELECT coalesce(sum(amount_minor) FILTER (WHERE type = 'DEBIT'), 0) AS debited,
              coalesce(sum(amount_minor) FILTER (WHERE type = 'REFUND'), 0) AS refunded
         FROM wallet_operations WHERE wallet_id = $1 AND transfer_id = $2`,
      [walletId, input.transferId],
    );
    const debited = Number(rows[0].debited);
    if (debited - Number(rows[0].refunded) < input.amountMinor) {
      if (debited === 0) {
        await c.query('INSERT INTO transfer_cancellations (transfer_id, wallet_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [input.transferId, walletId]);
      }
      return Errors.unprocessable('REFUND_EXCEEDS_DEBIT', 'İade tutarı bu transferin borç tutarını aşamaz');
    }
  }
  return null;
}

async function findByKey(pool: Pool, input: OperationInput): Promise<OperationResult | null> {
  const { rows } = await pool.query<OperationRow>('SELECT * FROM wallet_operations WHERE idempotency_key = $1', [input.idempotencyKey]);
  const prev = rows[0];
  if (!prev) return null;
  if (prev.wallet_id !== input.walletId || prev.type !== input.type || prev.amount_minor !== input.amountMinor) {
    throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', 'Bu idempotency anahtarı farklı bir işlem için kullanılmış');
  }
  return fromRow(prev, true);
}

export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => (p.length <= 2 ? p[0] + '*' : p.slice(0, 2) + '*'.repeat(p.length - 2)))
    .join(' ');
}
