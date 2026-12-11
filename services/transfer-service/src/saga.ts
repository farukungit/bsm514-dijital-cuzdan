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
  /** Bütünlük testi koşusuna aitse dolu: adım gecikmesi yok, hata enjeksiyonu kayda özel. */
  testRunId: string | null;
  chaosProbability: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Failure {
  code: string;
  message: string;
}

/**
 * BEFORE: adım hiç yapılmadan kesin hata (ör. servis reddetti).
 * AFTER : adım karşı tarafta YAPILDI ama yanıt kayboldu (zaman aşımı). Sonucu belirsiz en zor durum;
 *         yeniden deneme idempotency anahtarı sayesinde güvenli olmalı.
 */
export type FaultKind = 'NONE' | 'BEFORE' | 'TRANSIENT' | 'AFTER';

export interface SagaStore {
  get(id: string): Promise<TransferRecord | null>;
  /** Koşullu geçiş: yalnız t.status hâlâ geçerliyse uygular (yarış koruması). Kaybedilirse null. */
  transition(t: TransferRecord, to: TransferStatus, failure?: Failure): Promise<TransferRecord | null>;
  /** Bu adımın kalıcı geçmişteki deneme sayısı (önceki turlar ve çökme öncesi dahil). */
  priorAttempts(transferId: string, step: StepName): Promise<number>;
  startStep(t: TransferRecord, step: StepName, compensation: boolean): Promise<{ stepId: number; attempt: number }>;
  finishStep(t: TransferRecord, stepId: number, step: StepName, attempt: number, ok: boolean, compensation: boolean, detail?: string): Promise<void>;
  senderStats(t: TransferRecord): Promise<{ recentCount1m: number; dailyTotalMinor: number }>;
  /** Hata enjeksiyonu: bu adım bozulacak mı, nasıl? ONCE modunda tüketilir. */
  consumeFault(t: TransferRecord, step: FaultStep): Promise<FaultKind>;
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
  /** Uzlaştırma: bu idempotency anahtarıyla bir cüzdan işlemi uygulanmış mı? */
  walletOpApplied(idempotencyKey: string): Promise<boolean>;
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
  const code = e.problem?.code ?? e.code;
  // İyimser kilit çakışması 409 olsa da geçicidir: yeniden denemek doğru davranış.
  if (code === 'CONCURRENT_MODIFICATION') return new StepError(code, e.problem?.detail ?? 'eşzamanlı güncelleme', false);
  if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
    return new StepError(e.problem?.code ?? e.code ?? 'REJECTED', e.problem?.detail ?? e.message ?? 'reddedildi', true);
  }
  return new StepError(e.problem?.code ?? e.code ?? 'TRANSIENT_ERROR', e.problem?.detail ?? e.message ?? 'geçici hata', false);
}

interface StepOptions {
  compensation?: boolean;
  /** Kesin hatada da yeniden dene (telafi adımları vazgeçilemez). */
  retryAll?: boolean;
  /** Yan etkili adımlar için uzlaştırma sorgusu: işlem karşı tarafta uygulanmış mı? */
  applied?: () => Promise<boolean>;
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

  private delay(t: TransferRecord): Promise<void> {
    return this.opts.stepDelayMs > 0 && !t.testRunId ? new Promise((r) => setTimeout(r, this.opts.stepDelayMs)) : Promise.resolve();
  }

  /**
   * Bir adımı yürütür: STARTED kaydı → iş → SUCCEEDED/FAILED kaydı. Geçici hatada üstel geri çekilmeyle
   * yeniden dener. Kesin hata ya da denemeler biterse StepError fırlatır.
   *
   * BELİRSİZLİK VE UZLAŞTIRMA: bir deneme zaman aşımıyla bittiyse işlem karşı tarafta yapılmış olabilir.
   * Sonra gelen kesin bir ret "hiçbir şey olmadı" anlamına GELMEZ. Bu durumda telafi kararından önce
   * karşı tarafa idempotency anahtarıyla "bu işlem uygulandı mı?" diye sorulur (query-before-compensate).
   * Belirsizlik bellekte değil kalıcı adım geçmişinde aranır: servis çökse ya da kurtarma döngüsü adımı
   * sonraki bir turda sürdürse de kaybolmaz. (Bütünlük testi bu iki hatayı da yakaladı.)
   */
  private async step<T>(t: TransferRecord, name: StepName, work: () => Promise<T>, o: StepOptions = {}): Promise<T> {
    const { compensation = false, retryAll = false, applied } = o;
    let lastErr: StepError | null = null;
    let uncertain = applied ? (await this.store.priorAttempts(t.id, name)) > 0 : false;
    for (let i = 0; i < (retryAll ? this.opts.maxAttempts + 1 : this.opts.maxAttempts); i++) {
      await this.delay(t);
      const { stepId, attempt } = await this.store.startStep(t, name, compensation);
      try {
        const result = await work();
        await this.store.finishStep(t, stepId, name, attempt, true, compensation);
        return result;
      } catch (err) {
        lastErr = classify(err);
        if (lastErr.definitive && uncertain && applied) {
          try {
            if (await applied()) {
              await this.store.finishStep(t, stepId, name, attempt, true, compensation, 'Uzlaştırma: işlem önceki denemede zaten uygulanmış');
              this.log.info({ transferId: t.id, step: name, attempt }, 'uzlaştırma: belirsiz adım aslında uygulanmış, başarılı sayıldı');
              return undefined as T;
            }
          } catch (rerr) {
            lastErr = new StepError('RECONCILE_FAILED', `Uzlaştırma sorgusu başarısız: ${classify(rerr).message}`, false);
          }
        }
        if (!lastErr.definitive) uncertain = true;
        await this.store.finishStep(t, stepId, name, attempt, false, compensation, `${lastErr.code}: ${lastErr.message}`);
        this.log.warn({ transferId: t.id, step: name, attempt, code: lastErr.code, definitive: lastErr.definitive }, 'saga adımı başarısız');
        if (lastErr.definitive && !retryAll) throw lastErr;
        await new Promise((r) => setTimeout(r, this.opts.backoffMs * 2 ** i));
      }
    }
    throw lastErr ?? new StepError('UNKNOWN', 'bilinmeyen hata', false);
  }

  /** İşi hata enjeksiyonu altında yürütür (BEFORE/TRANSIENT: hiç yapma; AFTER: yap ama yanıtı "kaybet"). */
  private async faulty<T>(t: TransferRecord, step: FaultStep, message: string, work: () => Promise<T>): Promise<T> {
    const kind = await this.store.consumeFault(t, step);
    if (kind === 'BEFORE') throw new StepError('FAULT_INJECTED', `Hata enjeksiyonu: ${message}`, true);
    if (kind === 'TRANSIENT') throw new StepError('FAULT_INJECTED', `Hata enjeksiyonu (geçici): ${message}`, false);
    const result = await work();
    if (kind === 'AFTER') throw new StepError('RESPONSE_LOST', 'Hata enjeksiyonu: işlem yapıldı ama yanıt kayboldu (zaman aşımı)', false);
    return result;
  }

  private async fraudAndDebit(t: TransferRecord): Promise<TransferRecord | null> {
    // Adım 1: dolandırıcılık/limit kontrolü (serverless fonksiyon). Ulaşılamazsa "fail-closed": transfer reddedilir.
    let decision: FraudDecision;
    try {
      decision = await this.step(t, 'FRAUD_CHECK', async () => {
        const fk = await this.store.consumeFault(t, 'FRAUD_CHECK');
        if (fk !== 'NONE') throw new StepError('FAULT_INJECTED', 'Hata enjeksiyonu: fraud fonksiyonu zaman aşımı', fk !== 'TRANSIENT');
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
      await this.step(t, 'DEBIT_SENDER', () =>
        this.faulty(t, 'DEBIT_SENDER', 'cüzdan servisi borçlandırmayı reddetti', () =>
          this.ports.walletOp({ walletId: t.senderWalletId, type: 'DEBIT', amountMinor: t.amountMinor, idempotencyKey: `${t.id}:debit`, transferId: t.id }),
        ),
        { applied: () => this.ports.walletOpApplied(`${t.id}:debit`) },
      );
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
    // Adım 3: alıcıya ekle. Para göndericiden çıkmış durumda.
    //  - KESİN red (alıcı kapalı vb.): alacak yazılmadığı kesin → TELAFİ (göndericiye iade).
    //  - GEÇİCİ hata (zaman aşımı, 5xx): alacak yazılmış OLABİLİR. Burada telafiye geçmek, alacak
    //    yazıldıysa parayı iki kez var eder (alıcıda + iade). Bu yüzden İLERİ KURTARMA: transfer
    //    DEBITED'da kalır, kurtarma döngüsü aynı idempotency anahtarıyla alacağı yeniden dener.
    try {
      await this.step(t, 'CREDIT_RECEIVER', () =>
        this.faulty(t, 'CREDIT_RECEIVER', 'alıcı cüzdana yazılamadı', () =>
          this.ports.walletOp({ walletId: t.receiverWalletId, type: 'CREDIT', amountMinor: t.amountMinor, idempotencyKey: `${t.id}:credit`, transferId: t.id }),
        ),
        { applied: () => this.ports.walletOpApplied(`${t.id}:credit`) },
      );
    } catch (err) {
      const e = classify(err);
      if (!e.definitive) {
        this.log.warn({ transferId: t.id, code: e.code }, 'alacak sonucu belirsiz → ileri kurtarma (DEBITED, yeniden denenecek)');
        return t;
      }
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
        () =>
          this.faulty(t, 'REFUND_SENDER', 'iade işlemi geçici olarak başarısız', async () => {
            try {
              await this.ports.walletOp({ walletId: t.senderWalletId, type: 'REFUND', amountMinor: t.amountMinor, idempotencyKey: `${t.id}:refund`, transferId: t.id });
            } catch (err) {
              // Borç hiç yazılmamışsa iade edilecek bir şey yoktur: telafi tamamlanmış sayılır.
              // (Wallet bu durumda transferi iptal olarak işaretler; yolda kalmış borç artık yazılamaz.)
              if (classify(err).code === 'REFUND_EXCEEDS_DEBIT') return;
              throw err;
            }
          }),
        { compensation: true, retryAll: true, applied: () => this.ports.walletOpApplied(`${t.id}:refund`) },
      );
    } catch {
      return t; // ilerleme yok → kurtarma döngüsü
    }
    return this.store.transition(t, 'ROLLED_BACK', { code: t.failureCode ?? 'COMPENSATED', message: t.failureMessage ?? 'Telafi edildi' });
  }
}
