/**
 * BÜTÜNLÜK TESTİ
 *
 * Sistemin para tutarlılığı iddiasını gerçek koşulda sınar: sentetik hesaplar arasında N adet rastgele
 * transfer, gerçek saga orkestratörüyle ve eşzamanlı yürütülür. Her saga adımı belirli bir olasılıkla
 * bozulur; hatanın yarısı "adım hiç yapılmadı", yarısı "adım yapıldı ama yanıt kayboldu" türündedir
 * (en zor durum: sonucu belirsiz işlem). Tüm transferler nihai duruma ulaştıktan sonra değişmezler
 * cüzdan servisinin defteri üzerinden bağımsız olarak denetlenir.
 */
import { randomUUID } from 'node:crypto';
import { callService, newCorrelationId, runWithContext, Errors, type Logger, type Pool } from '@cuzdan/common';
import { TERMINAL, type SagaOrchestrator } from './saga.js';
import type { components } from './generated/api.js';

export type IntegrityRun = components['schemas']['IntegrityRun'];
type IntegrityCheck = components['schemas']['IntegrityCheck'];
type CheckId = IntegrityCheck['id'];

interface TestWallet {
  id: string;
  userId: string;
  accountNo: string;
  ownerName: string;
  status: 'ACTIVE' | 'CLOSED';
}

interface LedgerReport {
  ok: boolean;
  totals: { walletsMinor: number; transitMinor: number; externalMinor: number; sumMinor: number };
  journals: { count: number; unbalanced: number };
  walletMismatches: unknown[];
  negativeBalances: number;
  violations: string[];
}

interface TransferEffect {
  transferId: string;
  debitedMinor: number;
  creditedMinor: number;
  refundedMinor: number;
}

export interface IntegrityParams {
  count: number;
  concurrency: number;
  faultProbability: number;
}

const TEST_WALLETS = 9; // 8 aktif + 1 kapalı (ona giden transferler doğal olarak telafiye düşer)
const SETTLE_TIMEOUT_MS = 180_000;

export class IntegrityRunner {
  private current: IntegrityRun | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly saga: SagaOrchestrator,
    private readonly log: Logger,
    private readonly walletUrl: string,
  ) {}

  /** Servis koşu ortasında çöktüyse yarım kalan kayıtları kapatır. */
  async recoverOnStartup(): Promise<void> {
    await this.pool.query(
      `UPDATE integrity_runs SET status = 'ERROR', finished_at = now(),
              report = report || jsonb_build_object('status','ERROR','phase','DONE','error','Servis koşu sırasında yeniden başladı')
        WHERE status = 'RUNNING'`,
    );
  }

  async get(id: string): Promise<IntegrityRun | null> {
    if (this.current?.id === id) return this.current;
    const { rows } = await this.pool.query<{ report: IntegrityRun }>('SELECT report FROM integrity_runs WHERE id = $1', [id]);
    return rows[0]?.report ?? null;
  }

  async list(): Promise<IntegrityRun[]> {
    const { rows } = await this.pool.query<{ id: string; report: IntegrityRun }>('SELECT id, report FROM integrity_runs ORDER BY started_at DESC LIMIT 20');
    return rows.map((r) => (this.current?.id === r.id ? this.current : r.report));
  }

  /** Testi başlatır ve hemen döner; koşu arka planda sürer. Aynı anda tek koşu. */
  async start(params: IntegrityParams): Promise<IntegrityRun> {
    if (this.current?.status === 'RUNNING') throw Errors.conflict('INTEGRITY_TEST_RUNNING', 'Zaten çalışan bir bütünlük testi var');
    const run: IntegrityRun = {
      id: randomUUID(),
      status: 'RUNNING',
      phase: 'PREPARING',
      params,
      startedAt: new Date().toISOString(),
      progress: { total: params.count, finished: 0, completed: 0, rolledBack: 0, failed: 0 },
      checks: [],
    };
    this.current = run;
    await this.pool.query('INSERT INTO integrity_runs (id, status, report, started_at) VALUES ($1, $2, $3, $4)', [run.id, run.status, run, run.startedAt]);
    void runWithContext({ correlationId: `integrity-${run.id}` }, () => this.execute(run)).catch(async (err) => {
      run.status = 'ERROR';
      run.phase = 'DONE';
      run.error = (err as Error).message;
      this.log.error({ runId: run.id, err: run.error }, 'bütünlük testi hata ile bitti');
      await this.persist(run);
    });
    return run;
  }

  private async persist(run: IntegrityRun): Promise<void> {
    await this.pool.query('UPDATE integrity_runs SET status = $2, report = $3, finished_at = $4 WHERE id = $1', [run.id, run.status, run, run.finishedAt ?? null]);
  }

  private wallet<T>(path: string, body?: unknown): Promise<T> {
    return callService<T>('wallet-service', `${this.walletUrl}${path}`, { method: body === undefined ? 'GET' : 'POST', body, timeoutMs: 30_000 });
  }

  private async execute(run: IntegrityRun): Promise<void> {
    const t0 = Date.now();
    const { count, concurrency, faultProbability } = run.params;
    this.log.info({ runId: run.id, ...run.params }, 'bütünlük testi başladı');

    // 1) Hazırlık: sentetik hesaplar + başlangıç fotoğrafı
    const { items: wallets } = await this.wallet<{ items: TestWallet[] }>('/internal/test-wallets', { count: TEST_WALLETS });
    const active = wallets.filter((w) => w.status === 'ACTIVE');
    const before = await this.wallet<LedgerReport>('/internal/ledger/verify');

    // 2) Rastgele transfer planı. Alıcıların ~%5'i kapalı hesap (doğal telafi).
    const closed = wallets.filter((w) => w.status === 'CLOSED');
    const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
    const plan = Array.from({ length: count }, (_, i) => {
      const from = pick(active);
      const to = closed.length && Math.random() < 0.05 ? pick(closed) : pick(active.filter((w) => w.id !== from.id));
      return { i, id: randomUUID(), from, to, amountMinor: 100 + Math.floor(Math.random() * 25_000) }; // ₺1 – ₺251
    });
    const ids = plan.map((p) => p.id);

    // 3) Eşzamanlı yürütme: "concurrency" işçi planı boşaltır; aynı hesaplar üzerinde gerçek yarış oluşur.
    //    Kayıt, işçi onu almadan hemen önce yazılır (kurtarma döngüsü sıradaki işleri erkenden başlatmasın).
    run.phase = 'RUNNING';
    const tally = (status: string) => {
      run.progress.finished++;
      if (status === 'COMPLETED') run.progress.completed++;
      else if (status === 'ROLLED_BACK') run.progress.rolledBack++;
      else run.progress.failed++;
    };
    const counted = new Set<string>();
    const queue = [...plan];
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        for (let p = queue.shift(); p; p = queue.shift()) {
          const cid = newCorrelationId();
          await this.pool.query(
            `INSERT INTO transfers (id, sender_user_id, sender_wallet_id, from_account_no, from_owner_name, receiver_user_id, receiver_wallet_id,
                                    to_account_no, to_owner_name, amount_minor, description, status, idempotency_key, request_hash, correlation_id,
                                    test_run_id, chaos_probability)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING',$12,'integrity-test',$13,$14,$15)`,
            [p.id, p.from.userId, p.from.id, p.from.accountNo, p.from.ownerName, p.to.userId, p.to.id, p.to.accountNo, p.to.ownerName,
              p.amountMinor, `Bütünlük testi #${p.i + 1}`, `itest:${run.id}:${p.i}`, cid, run.id, faultProbability],
          );
          const t = await runWithContext({ correlationId: cid }, () => this.saga.start(p.id));
          // İleri kurtarmaya kalanlar (ör. alacak sonucu belirsiz) yerleşme aşamasında sayılır.
          if (t && TERMINAL.includes(t.status) && !counted.has(p.id)) {
            counted.add(p.id);
            tally(t.status);
          }
        }
      }),
    );

    // 4) Yerleşme: ileri kurtarmaya/telafiye kalanları kurtarma döngüsü bitirir; hepsi nihai olana dek bekle.
    run.phase = 'SETTLING';
    const deadline = Date.now() + SETTLE_TIMEOUT_MS;
    for (;;) {
      const { rows } = await this.pool.query<{ id: string; status: string }>(
        `SELECT id, status FROM transfers WHERE test_run_id = $1 AND status IN ('COMPLETED','ROLLED_BACK','FAILED')`,
        [run.id],
      );
      for (const r of rows) {
        if (!counted.has(r.id)) {
          counted.add(r.id);
          tally(r.status);
        }
      }
      if (counted.size >= count || Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 1000));
    }

    // 5) Denetim: cüzdan servisinin defteri ile transfer servisinin kayıtları bağımsız kaynaklardır.
    run.phase = 'VERIFYING';
    const after = await this.wallet<LedgerReport>('/internal/ledger/verify');
    const effects = new Map<string, TransferEffect>();
    for (let i = 0; i < ids.length; i += 1000) {
      const { items } = await this.wallet<{ items: TransferEffect[] }>('/internal/ledger/transfer-effects', { transferIds: ids.slice(i, i + 1000) });
      for (const e of items) effects.set(e.transferId, e);
    }
    const { rows: finals } = await this.pool.query<{ id: string; status: string; amount_minor: number }>(
      'SELECT id, status, amount_minor FROM transfers WHERE test_run_id = $1',
      [run.id],
    );
    const eff = (id: string) => effects.get(id) ?? { transferId: id, debitedMinor: 0, creditedMinor: 0, refundedMinor: 0 };

    const check = (id: CheckId, title: string, bad: string[], okDetail: string, badDetail: string): IntegrityCheck => ({
      id,
      title,
      ok: bad.length === 0,
      detail: bad.length === 0 ? okDetail : badDetail.replace('{n}', String(bad.length)),
      ...(bad.length ? { sampleTransferIds: bad.slice(0, 10) } : {}),
    });

    const notTerminal = finals.filter((f) => !TERMINAL.includes(f.status as never)).map((f) => f.id);
    const completedBad = finals
      .filter((f) => f.status === 'COMPLETED')
      .filter((f) => {
        const e = eff(f.id);
        return e.debitedMinor !== f.amount_minor || e.creditedMinor !== f.amount_minor || e.refundedMinor !== 0;
      })
      .map((f) => f.id);
    const compensatedBad = finals
      .filter((f) => f.status === 'ROLLED_BACK')
      .filter((f) => {
        const e = eff(f.id);
        return e.creditedMinor !== 0 || e.debitedMinor !== e.refundedMinor;
      })
      .map((f) => f.id);
    const failedBad = finals
      .filter((f) => f.status === 'FAILED')
      .filter((f) => {
        const e = eff(f.id);
        return e.debitedMinor + e.creditedMinor + e.refundedMinor !== 0;
      })
      .map((f) => f.id);
    const tl = (m: number) => `₺${(m / 100).toLocaleString('tr-TR', { minimumFractionDigits: 2 })}`;

    run.checks = [
      check('ALL_TERMINAL', 'Her transfer nihai duruma ulaştı', notTerminal, `${count} transferin tamamı COMPLETED / ROLLED_BACK / FAILED`, '{n} transfer ara durumda kaldı'),
      check(
        'MONEY_CONSERVED',
        'Toplam para korundu',
        before.totals.walletsMinor === after.totals.walletsMinor ? [] : ['-'],
        `Önce ${tl(before.totals.walletsMinor)} = sonra ${tl(after.totals.walletsMinor)}`,
        `Önce ${tl(before.totals.walletsMinor)} ≠ sonra ${tl(after.totals.walletsMinor)}`,
      ),
      check('NO_NEGATIVE_BALANCE', 'Hiçbir bakiye eksiye düşmedi', after.negativeBalances === 0 ? [] : ['-'], 'Negatif bakiye yok', `${after.negativeBalances} cüzdan negatif`),
      check(
        'LEDGER_BALANCED',
        'Defter dengeli ve bakiyelerle uyumlu',
        after.journals.unbalanced === 0 && after.totals.sumMinor === 0 && after.walletMismatches.length === 0 ? [] : ['-'],
        `${after.journals.count} yevmiye kaydı dengeli, defter toplamı 0, bakiye = defter`,
        `Dengesiz: ${after.journals.unbalanced}, toplam ${after.totals.sumMinor}, uyumsuz cüzdan ${after.walletMismatches.length}`,
      ),
      check('TRANSIT_EMPTY', 'Yolda para kalmadı', after.totals.transitMinor === 0 ? [] : ['-'], 'Transit hesabı 0', `Transit hesapta ${tl(after.totals.transitMinor)} asılı`),
      check('COMPLETED_DOUBLE_SIDED', 'Tamamlanan her transfer çift taraflı', completedBad, `${run.progress.completed} transferde borç = alacak = tutar`, '{n} tamamlanan transferde borç/alacak tutmuyor'),
      check('COMPENSATED_NET_ZERO', 'Telafi edilenlerin net etkisi sıfır', compensatedBad, `${run.progress.rolledBack} transferde iade = borç, alacak yok`, '{n} telafide para kaçağı'),
      check('FAILED_NO_MOVEMENT', 'Başarısız transferlerde para hareketi yok', failedBad, `${run.progress.failed} transferde hiç hareket yok`, '{n} başarısız transferde hareket var'),
    ];

    const { rows: st } = await this.pool.query<{ before: number; lost: number; retries: number; comp: number }>(
      `SELECT count(*) FILTER (WHERE s.detail LIKE 'FAULT_INJECTED%')::int AS before,
              count(*) FILTER (WHERE s.detail LIKE 'RESPONSE_LOST%')::int AS lost,
              count(*) FILTER (WHERE s.attempt > 1)::int AS retries,
              count(*) FILTER (WHERE s.compensation AND s.status = 'SUCCEEDED')::int AS comp
         FROM saga_steps s JOIN transfers t ON t.id = s.transfer_id WHERE t.test_run_id = $1`,
      [run.id],
    );
    const durationMs = Date.now() - t0;
    run.stats = {
      faultsBefore: st[0].before,
      responsesLost: st[0].lost,
      retries: st[0].retries,
      compensations: st[0].comp,
      throughputPerSec: Math.round((count / (durationMs / 1000)) * 10) / 10,
    };
    run.totals = {
      walletsBeforeMinor: before.totals.walletsMinor,
      walletsAfterMinor: after.totals.walletsMinor,
      ledgerSumMinor: after.totals.sumMinor,
      transitMinor: after.totals.transitMinor,
    };
    run.durationMs = durationMs;
    run.finishedAt = new Date().toISOString();
    run.phase = 'DONE';
    run.status = run.checks.every((c) => c.ok) ? 'PASSED' : 'FAILED';
    await this.persist(run);
    this.log.info({ runId: run.id, status: run.status, durationMs, ...run.progress, ...run.stats }, 'bütünlük testi bitti');
  }
}
