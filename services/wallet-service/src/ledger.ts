import type { Pool, PoolClient } from '@cuzdan/common';
import type { OpType } from './operations.js';

export const TRANSIT = 'SYS:TRANSIT';
export const EXTERNAL = 'SYS:EXTERNAL';
export const walletAccount = (walletId: string) => `W:${walletId}`;

export interface Posting {
  account: string;
  amountMinor: number;
}

/** Bir hareketin defter satırları. Saf fonksiyon: toplamı her zaman 0'dır (birim testle doğrulanır). */
export function postings(type: OpType, walletId: string, amountMinor: number): Posting[] {
  const w = walletAccount(walletId);
  switch (type) {
    case 'DEPOSIT':
      return [
        { account: EXTERNAL, amountMinor: -amountMinor },
        { account: w, amountMinor },
      ];
    case 'DEBIT':
      return [
        { account: w, amountMinor: -amountMinor },
        { account: TRANSIT, amountMinor },
      ];
    case 'CREDIT':
    case 'REFUND':
      return [
        { account: TRANSIT, amountMinor: -amountMinor },
        { account: w, amountMinor },
      ];
  }
}

/** Bakiye güncellemesiyle AYNI transaction içinde çağrılır; denge kısıtı commit anında doğrulanır. */
export async function postLedger(c: PoolClient, journalId: string, type: OpType, walletId: string, amountMinor: number): Promise<void> {
  const ps = postings(type, walletId, amountMinor);
  await c.query(`INSERT INTO ledger_entries (journal_id, account, amount_minor) VALUES ${ps.map((_, i) => `($1, $${i * 2 + 2}, $${i * 2 + 3})`).join(',')}`, [
    journalId,
    ...ps.flatMap((p) => [p.account, p.amountMinor]),
  ]);
}

export interface LedgerReport {
  checkedAt: string;
  ok: boolean;
  totals: { walletsMinor: number; transitMinor: number; externalMinor: number; sumMinor: number };
  journals: { count: number; unbalanced: number };
  entries: number;
  walletMismatches: { walletId: string; accountNo: string; balanceMinor: number; ledgerMinor: number }[];
  negativeBalances: number;
  violations: string[];
}

/**
 * Defter denetimi:
 *  1) tüm satırların toplamı 0 (para yaratılmamış/yok olmamış)
 *  2) her yevmiye kaydı kendi içinde dengeli
 *  3) her cüzdanın bakiyesi = defterdeki satırlarının toplamı
 *  4) negatif bakiye yok
 */
export async function verifyLedger(pool: Pool): Promise<LedgerReport> {
  const [totals, journals, mismatches, negatives] = await Promise.all([
    pool.query<{ wallets: number; transit: number; external: number; sum: number; entries: number }>(
      `SELECT coalesce(sum(amount_minor) FILTER (WHERE account LIKE 'W:%'), 0)::bigint AS wallets,
              coalesce(sum(amount_minor) FILTER (WHERE account = 'SYS:TRANSIT'), 0)::bigint AS transit,
              coalesce(sum(amount_minor) FILTER (WHERE account = 'SYS:EXTERNAL'), 0)::bigint AS external,
              coalesce(sum(amount_minor), 0)::bigint AS sum,
              count(*)::int AS entries
         FROM ledger_entries`,
    ),
    pool.query<{ count: number; unbalanced: number }>(
      `SELECT count(*)::int AS count, count(*) FILTER (WHERE s <> 0)::int AS unbalanced
         FROM (SELECT journal_id, sum(amount_minor) AS s FROM ledger_entries GROUP BY journal_id) j`,
    ),
    pool.query<{ wallet_id: string; account_no: string; balance_minor: number; ledger_minor: number }>(
      `SELECT w.id AS wallet_id, w.account_no, w.balance_minor, coalesce(l.s, 0)::bigint AS ledger_minor
         FROM wallets w LEFT JOIN (SELECT account, sum(amount_minor) AS s FROM ledger_entries WHERE account LIKE 'W:%' GROUP BY account) l
           ON l.account = 'W:' || w.id
        WHERE w.balance_minor <> coalesce(l.s, 0)`,
    ),
    pool.query<{ n: number }>('SELECT count(*)::int AS n FROM wallets WHERE balance_minor < 0'),
  ]);
  const t = totals.rows[0];
  const j = journals.rows[0];
  const violations: string[] = [];
  if (t.sum !== 0) violations.push(`Defter toplamı sıfır değil: ${t.sum}`);
  if (j.unbalanced > 0) violations.push(`${j.unbalanced} dengesiz yevmiye kaydı`);
  if (mismatches.rows.length > 0) violations.push(`${mismatches.rows.length} cüzdanın bakiyesi defterle uyuşmuyor`);
  if (negatives.rows[0].n > 0) violations.push(`${negatives.rows[0].n} negatif bakiye`);
  return {
    checkedAt: new Date().toISOString(),
    ok: violations.length === 0,
    totals: { walletsMinor: t.wallets, transitMinor: t.transit, externalMinor: t.external, sumMinor: t.sum },
    journals: { count: j.count, unbalanced: j.unbalanced },
    entries: t.entries,
    walletMismatches: mismatches.rows.map((m) => ({ walletId: m.wallet_id, accountNo: m.account_no, balanceMinor: m.balance_minor, ledgerMinor: m.ledger_minor })),
    negativeBalances: negatives.rows[0].n,
    violations,
  };
}

export interface TransferEffect {
  transferId: string;
  debitedMinor: number;
  creditedMinor: number;
  refundedMinor: number;
  /** Bu transferin tüm defter satırlarının toplamı (her zaman 0 olmalı) */
  netMinor: number;
}

/** Verilen transferlerin defterdeki etkisi (bütünlük testinde saga sonucu ile karşılaştırılır). */
export async function transferEffects(pool: Pool, transferIds: string[]): Promise<TransferEffect[]> {
  if (transferIds.length === 0) return [];
  const { rows } = await pool.query<{ transfer_id: string; debited: number; credited: number; refunded: number; net: number }>(
    `SELECT o.transfer_id,
            coalesce(sum(-l.amount_minor) FILTER (WHERE o.type = 'DEBIT' AND l.account LIKE 'W:%'), 0)::bigint AS debited,
            coalesce(sum(l.amount_minor) FILTER (WHERE o.type = 'CREDIT' AND l.account LIKE 'W:%'), 0)::bigint AS credited,
            coalesce(sum(l.amount_minor) FILTER (WHERE o.type = 'REFUND' AND l.account LIKE 'W:%'), 0)::bigint AS refunded,
            coalesce(sum(l.amount_minor), 0)::bigint AS net
       FROM wallet_operations o JOIN ledger_entries l ON l.journal_id = o.id
      WHERE o.transfer_id = ANY($1::uuid[])
      GROUP BY o.transfer_id`,
    [transferIds],
  );
  const byId = new Map(rows.map((r) => [r.transfer_id, r]));
  return transferIds.map((id) => {
    const r = byId.get(id);
    return { transferId: id, debitedMinor: r?.debited ?? 0, creditedMinor: r?.credited ?? 0, refundedMinor: r?.refunded ?? 0, netMinor: r?.net ?? 0 };
  });
}
