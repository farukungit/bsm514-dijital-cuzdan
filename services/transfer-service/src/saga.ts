/**
 * ORKESTRASYON TABANLI SAGA
 *
 * Transfer iki ayrı cüzdanı değiştirir ve bu cüzdanlar başka bir servisin (wallet-service)
 * veritabanındadır; tek bir ACID transaction kullanılamaz. Saga, işi yerel adımlara böler,
 * bir adım başarısız olursa önceki adımların etkisini TELAFİ adımıyla geri alır.
 *
 *   PENDING ──FRAUD_CHECK──▶ (onay) ──DEBIT_SENDER──▶ DEBITED ──CREDIT_RECEIVER──▶ CREDITED ──COMPLETE──▶ COMPLETED
 *      │ fraud red / yetersiz bakiye                       │ alıcı kapalı / hata
 *      ▼                                                   ▼
 *    FAILED                                          COMPENSATING ──REFUND_SENDER──▶ ROLLED_BACK
 *
 * Orkestratör (bu sınıf) durumu veritabanında tutar; servis çökse bile kurtarma döngüsü
 * yarım kalan sagaları kaldığı durumdan sürdürür. Cüzdan adımları idempotency anahtarı
 * (transferId:debit / :credit / :refund) taşıdığı için yeniden denemek güvenlidir.
 */
import type { Logger } from '@cuzdan/common';

export type TransferStatus = 'PENDING' | 'DEBITED' | 'CREDITED' | 'COMPLETED' | 'COMPENSATING' | 'ROLLED_BACK' | 'FAILED';
export type StepName = 'FRAUD_CHECK' | 'DEBIT_SENDER' | 'CREDIT_RECEIVER' | 'REFUND_SENDER' | 'COMPLETE';
export type FaultStep = 'NONE' | 'ANY' | 'FRAUD_CHECK' | 'DEBIT_SENDER' | 'CREDIT_RECEIVER' | 'REFUND_SENDER';

export const TERMINAL: TransferStatus[] = ['COMPLETED', 'ROLLED_BACK', 'FAILED'];

/** İzin verilen durum geçişleri (durum diyagramının koddaki karşılığı). */
export const TRANSITIONS: Record<TransferStatus, TransferStatus[]> = {
  PENDING: ['DEBITED', 'FAILED', 'COMPENSATING'],
  DEBITED: ['CREDITED', 'COMPENSATING'],
  CREDITED: ['COMPLETED'],
  COMPENSATING: ['ROLLED_BACK'],
  COMPLETED: [],
  ROLLED_BACK: [],
  FAILED: [],
};

export interface TransferRecord {
  id: string;
  senderUserId: string;
  senderWalletId: string;
  fromAccountNo: string;
  fromOwnerName: string;
  receiverUserId: string;
  receiverWalletId: string;
  toAccountNo: string;
  toOwnerName: string;
  amountMinor: number;
  description: string | null;
  status: TransferStatus;
  failureCode: string | null;
  failureMessage: string | null;
  correlationId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Failure {
  code: string;
  message: string;
}

export interface SagaStore {
  get(id: string): Promise<TransferRecord | null>;
  /** Koşullu geçiş: yalnız t.status hâlâ geçerliyse uygular (yarış koruması). Kaybedilirse null. */
  transition(t: TransferRecord, to: TransferStatus, failure?: Failure): Promise<TransferRecord | null>;
  startStep(t: TransferRecord, step: StepName, compensation: boolean): Promise<{ stepId: number; attempt: number }>;
  finishStep(t: TransferRecord, stepId: number, step: StepName, attempt: number, ok: boolean, compensation: boolean, detail?: string): Promise<void>;
  senderStats(t: TransferRecord): Promise<{ recentCount1m: number; dailyTotalMinor: number }>;
  /** Hata enjeksiyonu: bu adım bozulacak mı? ONCE modunda tüketilir. */
  consumeFault(step: FaultStep): Promise<boolean>;
}

export interface FraudDecision {
  decision: 'APPROVE' | 'REJECT';
  score: number;
  reasons: string[];
}

export interface WalletOp {
  walletId: string;
  type: 'DEBIT' | 'CREDIT' | 'REFUND';
  amountMinor: number;
  idempotencyKey: string;
  transferId: string;
}

export interface SagaPorts {
  fraudCheck(input: {
    transferId: string;
    senderUserId: string;
    fromAccountNo: string;
    toAccountNo: string;
    amountMinor: number;
    recentCount1m: number;
    dailyTotalMinor: number;
  }): Promise<FraudDecision>;
  walletOp(op: WalletOp): Promise<void>;
}

/** Hata kesin mi (iş kuralı reddi: tekrar denemek anlamsız) yoksa geçici mi (ağ/5xx: tekrar dene)? */
export class StepError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly definitive: boolean,
  ) {
    super(message);
  }
}

export function classify(err: unknown): StepError {
  if (err instanceof StepError) return err;
  const e = err as { status?: number; code?: string; message?: string; problem?: { code?: string; detail?: string } };
  if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
    return new StepError(e.problem?.code ?? e.code ?? 'REJECTED', e.problem?.detail ?? e.message ?? 'reddedildi', true);
  }
  return new StepError(e.problem?.code ?? e.code ?? 'TRANSIENT_ERROR', e.problem?.detail ?? e.message ?? 'geçici hata', false);
}

export interface OrchestratorOptions {
  /** Adımlar arası bekleme: canlı görselleştirmede adımların seçilebilmesi için (testte 0). */
  stepDelayMs: number;
  /** Geçici hatalarda adım başına deneme sayısı */
  maxAttempts: number;
  backoffMs: number;
}

export class SagaOrchestrator {
  private readonly running = new Map<string, Promise<TransferRecord | null>>();

  constructor(
    private readonly store: SagaStore,
    private readonly ports: SagaPorts,
    private readonly log: Logger,
    private readonly opts: OrchestratorOptions = { stepDelayMs: 0, maxAttempts: 3, backoffMs: 200 },
  ) {}

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /** Sagayı başlatır/sürdürür. Aynı transfer için ikinci çağrı mevcut çalışmayı döner (çift yürütme yok). */
  start(id: string): Promise<TransferRecord | null> {
    const existing = this.running.get(id);
    if (existing) return existing;
    const p = this.run(id)
      .catch((err) => {
        this.log.error({ transferId: id, err: (err as Error).message }, 'saga beklenmeyen hata ile durdu; kurtarma döngüsü yeniden deneyecek');
        return null;
      })
      .finally(() => this.running.delete(id));
    this.running.set(id, p);
    return p;
  }

  private async run(id: string): Promise<TransferRecord | null> {
    let t = await this.store.get(id);
    // Her döngü turu mevcut duruma göre tek bir adım yürütür; durum terminal olana dek devam eder.
    while (t && !TERMINAL.includes(t.status)) {
      const before = t.status;
      switch (t.status) {
        case 'PENDING':
          t = await this.fraudAndDebit(t);
          break;
        case 'DEBITED':
          t = await this.credit(t);
          break;
        case 'CREDITED':
          t = await this.complete(t);
          break;
        case 'COMPENSATING':
          t = await this.refund(t);
          break;
      }
      if (t && t.status === before) {
        // İlerleme yok (ör. telafi geçici olarak başarısız): sonraki kurtarma turuna bırak.
        this.log.warn({ transferId: id, status: t.status }, 'saga bu turda ilerleyemedi, kurtarma döngüsü sürdürecek');
        return t;
      }
    }
    return t;
  }

  private delay(): Promise<void> {
    return this.opts.stepDelayMs > 0 ? new Promise((r) => setTimeout(r, this.opts.stepDelayMs)) : Promise.resolve();
  }

  /**
   * Bir adımı yürütür: STARTED kaydı → iş → SUCCEEDED/FAILED kaydı. Geçici hatada üstel geri çekilmeyle
   * yeniden dener. Kesin hata ya da denemeler biterse StepError fırlatır.
   */
  private async step<T>(t: TransferRecord, name: StepName, work: () => Promise<T>, compensation = false, retryAll = false): Promise<T> {
    let lastErr: StepError | null = null;
    for (let i = 0; i < (retryAll ? this.opts.maxAttempts + 1 : this.opts.maxAttempts); i++) {
      await this.delay();
      const { stepId, attempt } = await this.store.startStep(t, name, compensation);
      try {
        const result = await work();
        await this.store.finishStep(t, stepId, name, attempt, true, compensation);
        return result;
      } catch (err) {
        lastErr = classify(err);
        await this.store.finishStep(t, stepId, name, attempt, false, compensation, `${lastErr.code}: ${lastErr.message}`);
        this.log.warn({ transferId: t.id, step: name, attempt, code: lastErr.code, definitive: lastErr.definitive }, 'saga adımı başarısız');
        if (lastErr.definitive && !retryAll) throw lastErr;
        await new Promise((r) => setTimeout(r, this.opts.backoffMs * 2 ** i));
      }
    }
    throw lastErr ?? new StepError('UNKNOWN', 'bilinmeyen hata', false);
  }

  private async injectFault(step: FaultStep, message: string): Promise<void> {
    if (await this.store.consumeFault(step)) {
      throw new StepError('FAULT_INJECTED', `Hata enjeksiyonu: ${message}`, true);
    }
  }

  private async fraudAndDebit(t: TransferRecord): Promise<TransferRecord | null> {
    // Adım 1: dolandırıcılık/limit kontrolü (serverless fonksiyon). Ulaşılamazsa "fail-closed": transfer reddedilir.
    let decision: FraudDecision;
    try {
      decision = await this.step(t, 'FRAUD_CHECK', async () => {
        await this.injectFault('FRAUD_CHECK', 'fraud fonksiyonu zaman aşımı');
        const stats = await this.store.senderStats(t);
        const d = await this.ports.fraudCheck({
          transferId: t.id,
          senderUserId: t.senderUserId,
          fromAccountNo: t.fromAccountNo,
          toAccountNo: t.toAccountNo,
          amountMinor: t.amountMinor,
          ...stats,
        });
        if (d.decision === 'REJECT') throw new StepError('FRAUD_REJECTED', d.reasons.join('; ') || 'risk puanı yüksek', true);
        return d;
      });
    } catch (err) {
      const e = classify(err);
      const code = e.code === 'FRAUD_REJECTED' ? e.code : e.code === 'FAULT_INJECTED' ? 'FAULT_INJECTED' : 'FRAUD_UNAVAILABLE';
      return this.store.transition(t, 'FAILED', { code, message: e.message });
    }
    this.log.info({ transferId: t.id, score: decision.score }, 'dolandırıcılık kontrolü onaylandı');

    // Adım 2: göndericiden düş. Kesin hata (yetersiz bakiye, kapalı hesap) → FAILED; henüz para hareket etmedi.
    try {
      await this.step(t, 'DEBIT_SENDER', async () => {
        await this.injectFault('DEBIT_SENDER', 'cüzdan servisi borçlandırmayı reddetti');
        await this.ports.walletOp({ walletId: t.senderWalletId, type: 'DEBIT', amountMinor: t.amountMinor, idempotencyKey: `${t.id}:debit`, transferId: t.id });
      });
    } catch (err) {
      const e = classify(err);
      if (e.definitive) return this.store.transition(t, 'FAILED', { code: e.code, message: e.message });
      // Sonucu belirsiz (zaman aşımı): borç yazılmış olabilir. Güvenli yol: telafiye geç.
      // İade, wallet tarafında "bu transferin borcu kadar" sınırlı olduğundan borç yoksa iade de yapılmaz.
      return this.store.transition(t, 'COMPENSATING', { code: e.code, message: `Borçlandırma sonucu belirsiz: ${e.message}` });
    }
    return this.store.transition(t, 'DEBITED');
  }

  private async credit(t: TransferRecord): Promise<TransferRecord | null> {
    // Adım 3: alıcıya ekle. Başarısız olursa para göndericiden çıkmış durumda → TELAFİ zorunlu.
    try {
      await this.step(t, 'CREDIT_RECEIVER', async () => {
        await this.injectFault('CREDIT_RECEIVER', 'alıcı cüzdana yazılamadı');
        await this.ports.walletOp({ walletId: t.receiverWalletId, type: 'CREDIT', amountMinor: t.amountMinor, idempotencyKey: `${t.id}:credit`, transferId: t.id });
      });
    } catch (err) {
      const e = classify(err);
      this.log.warn({ transferId: t.id, code: e.code }, 'alacak adımı başarısız → telafi başlıyor');
      return this.store.transition(t, 'COMPENSATING', { code: e.code, message: e.message });
    }
    return this.store.transition(t, 'CREDITED');
  }

  private async complete(t: TransferRecord): Promise<TransferRecord | null> {
    await this.step(t, 'COMPLETE', async () => undefined);
    return this.store.transition(t, 'COMPLETED');
  }

  private async refund(t: TransferRecord): Promise<TransferRecord | null> {
    // TELAFİ: göndericiye iade. Telafi "vazgeçilemez" bir adımdır: kesin hata da olsa yeniden denenir;
    // denemeler biterse transfer COMPENSATING'de kalır ve kurtarma döngüsü sonra tekrar dener.
    try {
      await this.step(
        t,
        'REFUND_SENDER',
        async () => {
          await this.injectFault('REFUND_SENDER', 'iade işlemi geçici olarak başarısız');
          try {
            await this.ports.walletOp({ walletId: t.senderWalletId, type: 'REFUND', amountMinor: t.amountMinor, idempotencyKey: `${t.id}:refund`, transferId: t.id });
          } catch (err) {
            // Borç hiç yazılmamışsa iade edilecek bir şey yoktur: telafi tamamlanmış sayılır.
            if (classify(err).code === 'REFUND_EXCEEDS_DEBIT') return;
            throw err;
          }
        },
        true,
        true,
      );
    } catch {
      return t; // ilerleme yok → kurtarma döngüsü
    }
    return this.store.transition(t, 'ROLLED_BACK', { code: t.failureCode ?? 'COMPENSATED', message: t.failureMessage ?? 'Telafi edildi' });
  }
}
