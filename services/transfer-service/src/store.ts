import { enqueueEvent, withTx, type Pool, type PoolClient, type OutboxRelay } from '@cuzdan/common';
import { TRANSITIONS, type Failure, type FaultKind, type FaultStep, type SagaStore, type StepName, type TransferRecord, type TransferStatus } from './saga.js';

export interface TransferRow {
  id: string;
  sender_user_id: string;
  sender_wallet_id: string;
  from_account_no: string;
  from_owner_name: string;
  receiver_user_id: string;
  receiver_wallet_id: string;
  to_account_no: string;
  to_owner_name: string;
  amount_minor: number;
  description: string | null;
  status: TransferStatus;
  failure_code: string | null;
  failure_message: string | null;
  correlation_id: string | null;
  test_run_id: string | null;
  chaos_probability: number | null;
  created_at: Date;
  updated_at: Date;
}

export interface StepRow {
  id: number;
  transfer_id: string;
  step: StepName;
  status: 'STARTED' | 'SUCCEEDED' | 'FAILED';
  attempt: number;
  compensation: boolean;
  detail: string | null;
  started_at: Date;
  finished_at: Date | null;
}

export const fromRow = (r: TransferRow): TransferRecord => ({
  id: r.id,
  senderUserId: r.sender_user_id,
  senderWalletId: r.sender_wallet_id,
  fromAccountNo: r.from_account_no,
  fromOwnerName: r.from_owner_name,
  receiverUserId: r.receiver_user_id,
  receiverWalletId: r.receiver_wallet_id,
  toAccountNo: r.to_account_no,
  toOwnerName: r.to_owner_name,
  amountMinor: r.amount_minor,
  description: r.description,
  status: r.status,
  failureCode: r.failure_code,
  failureMessage: r.failure_message,
  correlationId: r.correlation_id,
  testRunId: r.test_run_id,
  chaosProbability: r.chaos_probability,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const SOURCE = 'transfer-service';

/** Olay verisine SSE filtrelemesi için gönderici/alıcı bilgisini ekler. */
export const eventBase = (t: TransferRecord) => ({
  transferId: t.id,
  senderUserId: t.senderUserId,
  receiverUserId: t.receiverUserId,
  fromAccountNo: t.fromAccountNo,
  toAccountNo: t.toAccountNo,
  amountMinor: t.amountMinor,
  ...(t.testRunId ? { testRunId: t.testRunId } : {}),
});

/**
 * PostgreSQL saga deposu. Her durum değişikliği ve adım kaydı, karşılık gelen olayla
 * (outbox) AYNI transaction'da yazılır; commit sonrası relay hemen tetiklenir.
 */
export class PgSagaStore implements SagaStore {
  constructor(
    private readonly pool: Pool,
    private readonly relay: OutboxRelay,
  ) {}

  async get(id: string): Promise<TransferRecord | null> {
    const { rows } = await this.pool.query<TransferRow>('SELECT * FROM transfers WHERE id = $1', [id]);
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async transition(t: TransferRecord, to: TransferStatus, failure?: Failure): Promise<TransferRecord | null> {
    if (!TRANSITIONS[t.status].includes(to)) throw new Error(`Geçersiz durum geçişi: ${t.status} → ${to}`);
    const row = await withTx(this.pool, async (c) => {
      // Koşullu güncelleme: başka bir çalışan aynı transferi ilerlettiyse 0 satır döner.
      const { rows } = await c.query<TransferRow>(
        `UPDATE transfers SET status = $1, failure_code = coalesce($2, failure_code), failure_message = coalesce($3, failure_message),
                version = version + 1, updated_at = now()
          WHERE id = $4 AND status = $5 RETURNING *`,
        [to, failure?.code ?? null, failure?.message ?? null, t.id, t.status],
      );
      if (!rows[0]) return null;
      const next = fromRow(rows[0]);
      const data = { ...eventBase(next), from: t.status, to, failureCode: next.failureCode, failureMessage: next.failureMessage };
      await enqueueEvent(c, SOURCE, 'transfer.status.changed', data);
      const terminal: Partial<Record<TransferStatus, string>> = {
        COMPLETED: 'transfer.completed',
        ROLLED_BACK: 'transfer.rolled_back',
        FAILED: 'transfer.failed',
      };
      if (terminal[to]) await enqueueEvent(c, SOURCE, terminal[to]!, { ...data, description: next.description, fromOwnerName: next.fromOwnerName, toOwnerName: next.toOwnerName });
      return next;
    });
    this.relay.kick();
    return row;
  }

  async priorAttempts(transferId: string, step: StepName): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM saga_steps WHERE transfer_id = $1 AND step = $2', [transferId, step]);
    return rows[0].n;
  }

  async startStep(t: TransferRecord, step: StepName, compensation: boolean): Promise<{ stepId: number; attempt: number }> {
    const res = await withTx(this.pool, async (c) => {
      const prev = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM saga_steps WHERE transfer_id = $1 AND step = $2 AND status <> 'STARTED'", [t.id, step]);
      const attempt = prev.rows[0].n + 1;
      const { rows } = await c.query<{ id: number }>('INSERT INTO saga_steps (transfer_id, step, status, attempt, compensation) VALUES ($1,$2,$3,$4,$5) RETURNING id', [
        t.id,
        step,
        'STARTED',
        attempt,
        compensation,
      ]);
      await this.stepEvent(c, t, step, 'STARTED', attempt, compensation);
      return { stepId: rows[0].id, attempt };
    });
    this.relay.kick();
    return res;
  }

  async finishStep(t: TransferRecord, stepId: number, step: StepName, attempt: number, ok: boolean, compensation: boolean, detail?: string): Promise<void> {
    await withTx(this.pool, async (c) => {
      await c.query('UPDATE saga_steps SET status = $1, detail = $2, finished_at = now() WHERE id = $3', [ok ? 'SUCCEEDED' : 'FAILED', detail ?? null, stepId]);
      await this.stepEvent(c, t, step, ok ? 'SUCCEEDED' : 'FAILED', attempt, compensation, detail);
    });
    this.relay.kick();
  }

  private async stepEvent(c: PoolClient, t: TransferRecord, step: StepName, status: string, attempt: number, compensation: boolean, detail?: string) {
    await enqueueEvent(c, SOURCE, 'transfer.saga.step', { ...eventBase(t), transferStatus: t.status, step, status, attempt, compensation, detail: detail ?? null });
  }

  async senderStats(t: TransferRecord): Promise<{ recentCount1m: number; dailyTotalMinor: number }> {
    // Sentetik yük testinde hız/günlük limit kuralları anlamsız (aynı hesaplar saniyede onlarca transfer yapar);
    // fraud fonksiyonu yine çağrılır, tutar kuralları geçerlidir. Test transferleri gerçek kullanıcı istatistiğine karışmaz.
    if (t.testRunId) return { recentCount1m: 0, dailyTotalMinor: 0 };
    const { rows } = await this.pool.query<{ recent: number; daily: number }>(
      `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 minute')::int AS recent,
              coalesce(sum(amount_minor) FILTER (WHERE created_at > date_trunc('day', now()) AND status NOT IN ('FAILED','ROLLED_BACK')), 0)::bigint AS daily
         FROM transfers WHERE sender_user_id = $1 AND id <> $2 AND test_run_id IS NULL`,
      [t.senderUserId, t.id],
    );
    return { recentCount1m: rows[0].recent, dailyTotalMinor: rows[0].daily };
  }

  async consumeFault(t: TransferRecord, step: FaultStep): Promise<FaultKind> {
    // Bütünlük testi transferi: kayda özel olasılıkla, yarı yarıya "önce" ya da "sonra" hatası.
    if (t.chaosProbability !== null) {
      if (Math.random() >= t.chaosProbability) return 'NONE';
      return Math.random() < 0.5 ? 'BEFORE' : 'AFTER';
    }
    return this.globalFault(step);
  }

  /**
   * Yöneticinin ayarladığı hata. ALWAYS/RANDOM: kesin red (BEFORE). ONCE: geçici hata (TRANSIENT), ilk
   * eşleşmede tüketilir; yeniden denemenin işi kurtardığı canlı görülür.
   */
  private async globalFault(step: FaultStep): Promise<FaultKind> {
    const { rows } = await this.pool.query<{ step: string; mode: string; probability: number }>('SELECT step, mode, probability FROM fault_injection WHERE id = 1');
    const f = rows[0];
    if (!f || f.step === 'NONE') return 'NONE';
    if (f.mode === 'RANDOM') return (f.step === 'ANY' || f.step === step) && Math.random() < f.probability ? 'BEFORE' : 'NONE';
    if (f.step !== step) return 'NONE';
    if (f.mode === 'ALWAYS') return 'BEFORE';
    const upd = await this.pool.query("UPDATE fault_injection SET step = 'NONE', updated_at = now() WHERE id = 1 AND step = $1 AND mode = 'ONCE'", [step]);
    return (upd.rowCount ?? 0) > 0 ? 'TRANSIENT' : 'NONE';
  }

  async steps(transferId: string): Promise<StepRow[]> {
    const { rows } = await this.pool.query<StepRow>('SELECT * FROM saga_steps WHERE transfer_id = $1 ORDER BY id', [transferId]);
    return rows;
  }
}
