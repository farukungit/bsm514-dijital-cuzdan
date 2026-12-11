import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { errorText } from '../api';
import { subscribe, type DomainEvent } from '../events';
import { STATUS_TEXT, STEP_SHORT, STEP_TEXT, money, tone } from '../format';
import type { SagaStep, Transfer } from '../types';

// ---------- hook'lar ----------

/** Veriyi yükler; `ms` verilirse periyodik yeniler. Hata durumunu ayrı tutar, eski veri ekranda kalır. */
export function useLoad<T>(fn: (signal: AbortSignal) => Promise<T>, deps: unknown[], ms?: number) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const ctl = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    try {
      const d = await fnRef.current(c.signal);
      if (!c.signal.aborted) {
        setData(d);
        setError(undefined);
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') setError(errorText(err));
    } finally {
      if (!c.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    void reload();
    const t = ms ? setInterval(() => void reload(), ms) : undefined;
    return () => {
      ctl.current?.abort();
      if (t) clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { data, error, loading, reload, setData };
}

/** Canlı olay akışına abone ol (bileşen ömrü boyunca). */
export function useEvents(fn: (e: DomainEvent) => void): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => subscribe((e) => ref.current(e)), []);
}

/** Sık gelen olaylarda yeniden yüklemeyi seyreltir. */
export function useDebounced(fn: () => void, ms = 400): () => void {
  const t = useRef<ReturnType<typeof setTimeout>>();
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(() => {
    clearTimeout(t.current);
    t.current = setTimeout(() => ref.current(), ms);
  }, [ms]);
}

// ---------- bildirim (toast) ----------

interface Toast {
  id: number;
  kind: 'ok' | 'bad' | 'warn';
  title: string;
  body?: string;
}
let toastSeq = 0;
const toastSubs = new Set<(t: Toast[]) => void>();
let toasts: Toast[] = [];
export function toast(kind: Toast['kind'], title: string, body?: string): void {
  const t = { id: ++toastSeq, kind, title, body };
  toasts = [...toasts, t].slice(-4);
  toastSubs.forEach((fn) => fn(toasts));
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    toastSubs.forEach((fn) => fn(toasts));
  }, 6000);
}
export function Toasts() {
  const [list, setList] = useState<Toast[]>(toasts);
  useEffect(() => {
    toastSubs.add(setList);
    return () => void toastSubs.delete(setList);
  }, []);
  return (
    <div className="toast-host">
      {list.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <b>{t.title}</b>
          {t.body && <span className="muted">{t.body}</span>}
        </div>
      ))}
    </div>
  );
}

// ---------- küçük parçalar ----------

export function Badge({ status }: { status: string }) {
  return <span className={`badge ${tone(status)}`}>{STATUS_TEXT[status] ?? status}</span>;
}

export function PageHead({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {children && <div className="row wrap">{children}</div>}
    </div>
  );
}

export function ErrorLine({ error }: { error?: string }) {
  return error ? <div className="error-banner">{error}</div> : null;
}

/** Saga adımlarını sırayla gösterir; telafi edilen borç adımı üstü çizili, iade adımı turuncu. */
export function StepStrip({ steps, compensated }: { steps: SagaStep[]; compensated?: boolean }) {
  const shown = collapse(steps);
  return (
    <div className="steps">
      {shown.map((s, i) => {
        const undone = compensated && s.step === 'DEBIT_SENDER' && s.status === 'SUCCEEDED';
        const cls = `chip ${s.compensation ? 'comp' : s.status}${undone ? ' undone' : ''}`;
        return (
          <span key={i} className="row" style={{ gap: 4 }}>
            {i > 0 && <span className="arrow">→</span>}
            <span className={cls} title={`${STEP_TEXT[s.step]} · ${s.status}${s.attempt > 1 ? ` · deneme ${s.attempt}` : ''}${s.detail ? ` · ${s.detail}` : ''}`}>
              {STEP_SHORT[s.step] ?? s.step}
              {s.attempt > 1 ? `×${s.attempt}` : ''}
              {s.status === 'FAILED' ? ' ✗' : ''}
            </span>
          </span>
        );
      })}
    </div>
  );
}

/** Aynı adımın yeniden denemelerini tek çipte toplar (son durum + deneme sayısı). */
function collapse(steps: SagaStep[]): SagaStep[] {
  const out: SagaStep[] = [];
  for (const s of steps) {
    const last = out[out.length - 1];
    if (last && last.step === s.step && last.compensation === s.compensation && last.status === 'FAILED' && s.status !== 'FAILED') {
      out[out.length - 1] = { ...s, attempt: Math.max(s.attempt, last.attempt + 1) };
    } else out.push(s);
  }
  return out;
}

/** Geri alınan transferi görünür kılan şerit: ne oldu, para nereye döndü. */
export function RollbackNote({ t }: { t: Transfer }) {
  if (t.status !== 'ROLLED_BACK' && t.status !== 'COMPENSATING') return null;
  const refund = t.saga.steps.find((s) => s.step === 'REFUND_SENDER' && s.status === 'SUCCEEDED');
  return (
    <div className="rollback-banner">
      <span style={{ fontSize: 18 }}>↺</span>
      <div>
        <b>{t.status === 'ROLLED_BACK' ? 'Transfer geri alındı' : 'Telafi sürüyor'}</b>
        <div>
          {money(t.amount.amountMinor)} {t.from.accountNo} hesabından düşülmüştü; {t.failure?.message ?? 'alıcı adımı başarısız oldu'}.{' '}
          {refund ? 'Telafi adımı tutarı gönderene iade etti, net etki sıfır.' : 'İade adımı çalışıyor.'}
        </div>
      </div>
    </div>
  );
}

export function Spinner() {
  return <span className="spin" />;
}

export function Copy({ text }: { text: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      className="btn sm ghost"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(text);
        setOk(true);
        setTimeout(() => setOk(false), 1000);
      }}
    >
      {ok ? 'kopyalandı' : 'kopyala'}
    </button>
  );
}
