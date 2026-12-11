import { describe, expect, it } from 'vitest';
import {
  SagaOrchestrator,
  StepError,
  TERMINAL,
  TRANSITIONS,
  classify,
  type FaultKind,
  type FaultStep,
  type Failure,
  type SagaPorts,
  type SagaStore,
  type StepName,
  type TransferRecord,
  type TransferStatus,
  type WalletOp,
} from '../../services/transfer-service/src/saga.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} } as never;

/** Saga deposunun bellek içi karşılığı: koşullu geçiş ve adım geçmişi gerçek depo gibi davranır. */
class MemoryStore implements SagaStore {
  readonly transfers = new Map<string, TransferRecord>();
  readonly steps: Array<{ id: number; transferId: string; step: StepName; attempt: number; ok?: boolean; detail?: string }> = [];
  /** Adım başına sırayla tüketilecek hatalar. */
  readonly faults = new Map<string, FaultKind[]>();

  add(t: Partial<TransferRecord> & { id: string }): void {
    this.transfers.set(t.id, {
      senderUserId: 'u-sender',
      senderWalletId: 'w-sender',
      fromAccountNo: 'CZ1',
      fromOwnerName: 'Gönderen',
      receiverUserId: 'u-recv',
      receiverWalletId: 'w-recv',
      toAccountNo: 'CZ2',
      toOwnerName: 'Alıcı',
      amountMinor: 10_000,
      description: null,
      status: 'PENDING',
      failureCode: null,
      failureMessage: null,
      correlationId: null,
      testRunId: null,
      chaosProbability: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...t,
    });
  }

  async get(id: string) {
    const t = this.transfers.get(id);
    return t ? { ...t } : null;
  }

  async transition(t: TransferRecord, to: TransferStatus, failure?: Failure) {
    const cur = this.transfers.get(t.id)!;
    if (cur.status !== t.status) return null;
    if (!TRANSITIONS[cur.status].includes(to)) throw new Error(`geçersiz geçiş ${cur.status} → ${to}`);
    const next = { ...cur, status: to, failureCode: failure?.code ?? cur.failureCode, failureMessage: failure?.message ?? cur.failureMessage };
    this.transfers.set(t.id, next);
    return { ...next };
  }

  async priorAttempts(transferId: string, step: StepName) {
    return this.steps.filter((s) => s.transferId === transferId && s.step === step).length;
  }

  async startStep(t: TransferRecord, step: StepName) {
    const attempt = (await this.priorAttempts(t.id, step)) + 1;
    const id = this.steps.length + 1;
    this.steps.push({ id, transferId: t.id, step, attempt });
    return { stepId: id, attempt };
  }

  async finishStep(_t: TransferRecord, stepId: number, _s: StepName, _a: number, ok: boolean, _c: boolean, detail?: string) {
    const s = this.steps.find((x) => x.id === stepId)!;
    s.ok = ok;
    s.detail = detail;
  }

  async senderStats() {
    return { recentCount1m: 0, dailyTotalMinor: 0 };
  }

  async consumeFault(_t: TransferRecord, step: FaultStep): Promise<FaultKind> {
    return this.faults.get(step)?.shift() ?? 'NONE';
  }
}

/** Cüzdan servisinin bellek içi karşılığı: idempotency anahtarı, bakiye kontrolü, kapalı hesap, borç kadar iade. */
class FakeWallet implements SagaPorts {
  readonly balances = new Map<string, number>([
    ['w-sender', 50_000],
    ['w-recv', 0],
  ]);
  readonly closed = new Set<string>();
  readonly applied = new Map<string, WalletOp>();
  fraud: 'APPROVE' | 'REJECT' = 'APPROVE';
  /** walletOp için sırayla tüketilecek ağ hataları (işlem yapılmadan 503). */
  networkErrors = 0;
  calls = 0;

  async fraudCheck() {
    return { decision: this.fraud, score: this.fraud === 'REJECT' ? 100 : 0, reasons: this.fraud === 'REJECT' ? ['LIMIT'] : [] };
  }

  async walletOp(op: WalletOp) {
    this.calls++;
    if (this.networkErrors > 0) {
      this.networkErrors--;
      throw { status: 503, problem: { code: 'UPSTREAM_UNAVAILABLE', detail: 'bağlantı kesildi' } };
    }
    if (this.applied.has(op.idempotencyKey)) return;
    const bal = this.balances.get(op.walletId) ?? 0;
    if (op.type === 'DEBIT' && bal < op.amountMinor) throw { status: 422, problem: { code: 'INSUFFICIENT_FUNDS', detail: 'yetersiz bakiye' } };
    if (op.type === 'CREDIT' && this.closed.has(op.walletId)) throw { status: 422, problem: { code: 'WALLET_CLOSED', detail: 'hesap kapalı' } };
    if (op.type === 'REFUND') {
      const debited = [...this.applied.values()].some((o) => o.transferId === op.transferId && o.type === 'DEBIT');
      if (!debited) throw { status: 422, problem: { code: 'REFUND_EXCEEDS_DEBIT', detail: 'borç yok' } };
    }
    this.balances.set(op.walletId, bal + (op.type === 'DEBIT' ? -op.amountMinor : op.amountMinor));
    this.applied.set(op.idempotencyKey, op);
  }

  async walletOpApplied(key: string) {
    return this.applied.has(key);
  }

  total(): number {
    return [...this.balances.values()].reduce((a, b) => a + b, 0);
  }
}

function setup() {
  const store = new MemoryStore();
  const wallet = new FakeWallet();
  const saga = new SagaOrchestrator(store, wallet, silent, { stepDelayMs: 0, maxAttempts: 3, backoffMs: 1 });
  return { store, wallet, saga };
}

/** Kurtarma döngüsünü taklit eder: terminal olana kadar sagayı yeniden başlatır. */
async function runToEnd(saga: SagaOrchestrator, store: MemoryStore, id: string, rounds = 10) {
  for (let i = 0; i < rounds; i++) {
    const t = await saga.start(id);
    if (t && TERMINAL.includes(t.status)) return t;
  }
  return store.get(id);
}

describe('saga orkestratörü', () => {
  it('mutlu yol: borç + alacak, COMPLETED', async () => {
    const { store, wallet, saga } = setup();
    store.add({ id: 't1' });
    const t = await saga.start('t1');
    expect(t?.status).toBe('COMPLETED');
    expect(wallet.balances.get('w-sender')).toBe(40_000);
    expect(wallet.balances.get('w-recv')).toBe(10_000);
  });

  it('fraud reddi: FAILED ve hiç para hareketi yok', async () => {
    const { store, wallet, saga } = setup();
    wallet.fraud = 'REJECT';
    store.add({ id: 't2' });
    const t = await saga.start('t2');
    expect(t?.status).toBe('FAILED');
    expect(t?.failureCode).toBe('FRAUD_REJECTED');
    expect(wallet.calls).toBe(0);
  });

  it('yetersiz bakiye: kesin hata, yeniden denenmez, FAILED', async () => {
    const { store, wallet, saga } = setup();
    store.add({ id: 't3', amountMinor: 999_999 });
    const t = await saga.start('t3');
    expect(t?.status).toBe('FAILED');
    expect(t?.failureCode).toBe('INSUFFICIENT_FUNDS');
    expect(wallet.calls).toBe(1);
  });

  it('alıcı hesap kapalı: telafi çalışır, gönderen parasını geri alır (ROLLED_BACK)', async () => {
    const { store, wallet, saga } = setup();
    wallet.closed.add('w-recv');
    store.add({ id: 't4' });
    const t = await runToEnd(saga, store, 't4');
    expect(t?.status).toBe('ROLLED_BACK');
    expect(t?.failureCode).toBe('WALLET_CLOSED');
    expect(wallet.balances.get('w-sender')).toBe(50_000);
    expect(store.steps.some((s) => s.step === 'REFUND_SENDER' && s.ok)).toBe(true);
  });

  it('geçici ağ hatası yeniden denenir, işlem tek kez uygulanır', async () => {
    const { store, wallet, saga } = setup();
    wallet.networkErrors = 2;
    store.add({ id: 't5' });
    const t = await saga.start('t5');
    expect(t?.status).toBe('COMPLETED');
    expect(wallet.total()).toBe(50_000);
    expect(store.steps.filter((s) => s.step === 'DEBIT_SENDER').length).toBe(3);
  });

  it('enjekte geçici hata (ONCE) yeniden denenir, kesin hata (ALWAYS) telafiye götürür', async () => {
    const { store, wallet, saga } = setup();
    store.faults.set('FRAUD_CHECK', ['TRANSIENT']);
    store.faults.set('CREDIT_RECEIVER', ['TRANSIENT']);
    store.add({ id: 't5a' });
    const ok = await saga.start('t5a');
    expect(ok?.status).toBe('COMPLETED');
    expect(store.steps.filter((s) => s.step === 'CREDIT_RECEIVER').map((s) => s.ok)).toEqual([false, true]);
    expect(store.steps.filter((s) => s.step === 'FRAUD_CHECK').length).toBe(2);

    store.faults.set('CREDIT_RECEIVER', ['BEFORE']);
    store.add({ id: 't5b' });
    const rb = await saga.start('t5b');
    expect(rb?.status).toBe('ROLLED_BACK');
    expect(wallet.total()).toBe(50_000);
  });

  it('alacak yanıtı kaybolursa (AFTER) telafi DEĞİL ileri kurtarma: para iki kez var olmaz', async () => {
    const { store, wallet, saga } = setup();
    store.faults.set('CREDIT_RECEIVER', ['AFTER', 'AFTER', 'AFTER']);
    store.add({ id: 't6' });
    const first = await saga.start('t6');
    expect(first?.status).toBe('DEBITED'); // üç deneme de belirsiz → DEBITED'da kalır
    const t = await runToEnd(saga, store, 't6');
    expect(t?.status).toBe('COMPLETED');
    expect(wallet.balances.get('w-recv')).toBe(10_000);
    expect(wallet.total()).toBe(50_000);
  });

  it('belirsiz denemeden sonra gelen kesin hata uzlaştırma sorgusuyla çözülür', async () => {
    const { store, wallet, saga } = setup();
    // 1. deneme alacağı yazar ama yanıt kaybolur; 2. deneme kesin hata döner. Uzlaştırma olmasa
    // saga telafiye geçer ve alıcıdaki para + iade ile para yaratılırdı.
    store.faults.set('CREDIT_RECEIVER', ['AFTER', 'BEFORE']);
    store.add({ id: 't7' });
    const t = await runToEnd(saga, store, 't7');
    expect(t?.status).toBe('COMPLETED');
    expect(wallet.total()).toBe(50_000);
    expect(store.steps.some((s) => s.detail?.startsWith('Uzlaştırma'))).toBe(true);
  });

  it('belirsizlik kurtarma turları arasında kaybolmaz (kalıcı adım geçmişi)', async () => {
    const { store, wallet, saga } = setup();
    store.faults.set('CREDIT_RECEIVER', ['AFTER', 'AFTER', 'AFTER', 'BEFORE']);
    store.add({ id: 't8' });
    await saga.start('t8'); // tur 1: üç belirsiz deneme
    const t = await runToEnd(saga, store, 't8'); // tur 2: kesin hata, ama geçmişte belirsizlik var
    expect(t?.status).toBe('COMPLETED');
    expect(wallet.balances.get('w-sender')).toBe(40_000);
    expect(wallet.total()).toBe(50_000);
  });

  it('borçlandırma sonucu belirsiz ve hiç yazılmadıysa telafi boş iade ile kapanır', async () => {
    const { store, wallet, saga } = setup();
    wallet.networkErrors = 3; // borç adımının üç denemesi de ağ hatası
    store.add({ id: 't9' });
    const t = await runToEnd(saga, store, 't9');
    expect(t?.status).toBe('ROLLED_BACK');
    expect(wallet.balances.get('w-sender')).toBe(50_000);
    expect(wallet.applied.size).toBe(0);
  });

  it('telafi geçici olarak başarısız olsa da vazgeçilmez, sonunda ROLLED_BACK', async () => {
    const { store, wallet, saga } = setup();
    wallet.closed.add('w-recv');
    store.faults.set('REFUND_SENDER', ['BEFORE', 'BEFORE', 'BEFORE', 'BEFORE', 'BEFORE']);
    store.add({ id: 't10' });
    const t = await runToEnd(saga, store, 't10');
    expect(t?.status).toBe('ROLLED_BACK');
    expect(wallet.balances.get('w-sender')).toBe(50_000);
  });

  it('aynı transfer için eşzamanlı ikinci başlatma aynı çalışmayı döner (çift yürütme yok)', async () => {
    const { store, wallet, saga } = setup();
    store.add({ id: 't11' });
    const [a, b] = await Promise.all([saga.start('t11'), saga.start('t11')]);
    expect(a).toEqual(b);
    expect(wallet.applied.size).toBe(2);
  });
});

describe('durum makinesi ve hata sınıflama', () => {
  it('terminal durumlardan çıkış yok, her durum erişilebilir', () => {
    for (const s of TERMINAL) expect(TRANSITIONS[s]).toEqual([]);
    const reachable = new Set<TransferStatus>(['PENDING']);
    for (const [, tos] of Object.entries(TRANSITIONS)) tos.forEach((x) => reachable.add(x));
    expect(reachable.size).toBe(Object.keys(TRANSITIONS).length);
  });

  it('4xx kesin, 5xx ve iyimser kilit çakışması geçici sayılır', () => {
    expect(classify({ status: 422, problem: { code: 'INSUFFICIENT_FUNDS' } }).definitive).toBe(true);
    expect(classify({ status: 503 }).definitive).toBe(false);
    expect(classify({ status: 409, problem: { code: 'CONCURRENT_MODIFICATION' } }).definitive).toBe(false);
    expect(classify(new StepError('X', 'y', true)).code).toBe('X');
  });
});
