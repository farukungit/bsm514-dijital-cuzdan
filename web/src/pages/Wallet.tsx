import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, call, errorText, get, getSession } from '../api';
import { STEP_TEXT, ago, money, parseAmount, uuid, when } from '../format';
import type { Notification, Operation, Page, Transfer, Wallet } from '../types';
import { Badge, Copy, ErrorLine, PageHead, RollbackNote, Spinner, StepStrip, useDebounced, useEvents, useLoad } from '../components/ui';

export function WalletPage() {
  const me = getSession()!;
  const wallet = useLoad(async (s) => {
    // Yeni kayıtta cüzdan olayla asenkron açılır: 404 gelirse kısa aralıkla tekrar dene.
    for (let i = 0; ; i++) {
      try {
        return await get<Wallet>('/v2/wallets/me', s);
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 404 || i > 20) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }, []);
  const transfers = useLoad((s) => get<Page<Transfer>>('/v2/transfers?limit=15', s), []);
  const ops = useLoad((s) => get<Page<Operation>>('/v1/wallets/me/operations?limit=30', s), []);
  const notes = useLoad((s) => get<Page<Notification>>('/v1/notifications?limit=6', s), []);
  const [flash, setFlash] = useState<string>();

  const refresh = useDebounced(() => {
    void wallet.reload();
    void transfers.reload();
    void ops.reload();
    void notes.reload();
  }, 250);
  useEvents((e) => {
    if (e.type.startsWith('transfer.')) {
      if (e.type !== 'transfer.saga.step' && e.transferId) setFlash(e.transferId);
      refresh();
    }
  });

  return (
    <>
      <PageHead title={`Merhaba, ${me.name.split(' ')[0]}`} sub="Bakiyeniz, transferleriniz ve saga adımları canlı güncellenir." />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 5fr) minmax(0, 7fr)' }}>
        <div className="stack" style={{ gap: 16, alignContent: 'start' }}>
          <WalletCard w={wallet.data} error={wallet.error} ops={ops.data?.items} />
          <TransferForm wallet={wallet.data} onDone={refresh} />
          <div className="card">
            <h3>Hesap hareketleri</h3>
            {ops.data?.items.length ? (
              <table className="table">
                <tbody>
                  {ops.data.items.slice(0, 8).map((o) => (
                    <tr key={o.id}>
                      <td>
                        <span className={`badge plain ${o.type === 'DEBIT' ? '' : o.type === 'REFUND' ? 'warn' : 'ok'}`}>{OP_TEXT[o.type]}</span>
                      </td>
                      <td className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap', color: o.type === 'DEBIT' ? 'var(--text)' : 'var(--accent)' }}>
                        {o.type === 'DEBIT' ? '−' : '+'}
                        {o.amount.formatted}
                      </td>
                      <td className="num muted" style={{ textAlign: 'right' }}>
                        {o.balanceAfter.formatted}
                      </td>
                      <td className="faint" style={{ textAlign: 'right', fontSize: 12 }}>
                        {ago(o.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="empty">Henüz hareket yok</div>
            )}
          </div>
        </div>
        <div className="stack" style={{ gap: 16, alignContent: 'start' }}>
          <div className="card">
            <h3>
              Transferler <span className="faint" style={{ textTransform: 'none', letterSpacing: 0 }}>v2 · saga adımlarıyla</span>
            </h3>
            <ErrorLine error={transfers.error} />
            {transfers.loading && !transfers.data ? (
              <div className="empty">
                <Spinner />
              </div>
            ) : transfers.data?.items.length ? (
              <TransferTable items={transfers.data.items} flash={flash} />
            ) : (
              <div className="empty">Henüz transfer yok. Soldaki formla ilk transferinizi yapın.</div>
            )}
          </div>
          <div className="card">
            <h3>Bildirimler</h3>
            {notes.data?.items.length ? (
              <div className="stack" style={{ gap: 8 }}>
                {notes.data.items.map((n) => (
                  <div key={n.id} className="row between" style={{ alignItems: 'flex-start' }}>
                    <div>
                      <div style={{ fontWeight: 600 }}>{n.title}</div>
                      <div className="muted" style={{ fontSize: 13 }}>
                        {n.body}
                      </div>
                    </div>
                    <span className="faint" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                      {ago(n.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty">Bildirim yok</div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

const OP_TEXT: Record<string, string> = { DEBIT: 'Gönderim', CREDIT: 'Gelen', REFUND: 'İade', DEPOSIT: 'Yükleme' };

function WalletCard({ w, error, ops }: { w?: Wallet; error?: string; ops?: Operation[] }) {
  const shown = useCountUp(w?.balance.amountMinor);
  const prev = useRef<number>();
  const [bump, setBump] = useState(false);
  useEffect(() => {
    if (w && prev.current !== undefined && prev.current !== w.balance.amountMinor) {
      setBump(true);
      const t = setTimeout(() => setBump(false), 700);
      return () => clearTimeout(t);
    }
    prev.current = w?.balance.amountMinor;
  }, [w?.balance.amountMinor]);
  useEffect(() => {
    prev.current = w?.balance.amountMinor;
  });

  if (error) return <ErrorLine error={error} />;
  if (!w)
    return (
      <div className="wallet-card">
        <div className="row muted">
          <Spinner /> Cüzdan hazırlanıyor (kayıt olayı işleniyor)…
        </div>
      </div>
    );
  return (
    <div className={`wallet-card ${w.status === 'ACTIVE' ? '' : 'closed'}`}>
      <div className="wc-mesh" />
      <div className="row between" style={{ position: 'relative' }}>
        <div className="row" style={{ gap: 12 }}>
          <div className="wc-chip" />
          <svg className="wc-nfc" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M8.5 8a6 6 0 0 1 0 8 M12 5.5a10 10 0 0 1 0 13 M15.5 3a14 14 0 0 1 0 18" />
          </svg>
        </div>
        {w.status === 'ACTIVE' ? <span className="badge ok">Aktif</span> : <span className="badge bad">Kapalı</span>}
      </div>
      <div style={{ position: 'relative' }}>
        <div className="muted" style={{ fontSize: 12, letterSpacing: 0.4 }}>Kullanılabilir bakiye</div>
        <div className={`bal ${bump ? 'bump' : ''}`}>{shown === undefined ? w.balance.formatted : money(shown)}</div>
        <Spark ops={ops} />
      </div>
      <div className="row between" style={{ position: 'relative' }}>
        <span className="acct">{w.accountNo.replace(/(.{2})(.{4})(.{4})/, '$1 $2 $3')}</span>
        <span className="wc-owner">{w.ownerName}</span>
      </div>
    </div>
  );
}

function TransferForm({ wallet, onDone }: { wallet?: Wallet; onDone: () => void }) {
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [desc, setDesc] = useState('');
  const [lookup, setLookup] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Transfer>();
  const [err, setErr] = useState<string>();
  // Aynı niyet için aynı anahtar: çift tıklama veya ağ kopması sonrası yeniden gönderim ikinci transfer üretmez.
  const idem = useRef(uuid());

  useEffect(() => {
    setLookup(undefined);
    const acc = to.trim().toUpperCase();
    if (!/^CZ\d{8}$/.test(acc)) return;
    const c = new AbortController();
    const t = setTimeout(async () => {
      try {
        const r = await get<{ accountNo: string; ownerName: string; status: string }>(`/v1/wallets/lookup/${acc}`, c.signal);
        setLookup(r.status === 'ACTIVE' ? { ok: true, text: `✓ ${r.ownerName}` } : { ok: false, text: `${r.ownerName}: hesap kapalı (transfer telafiyle geri alınır)` });
      } catch (e) {
        if ((e as Error).name !== 'AbortError') setLookup({ ok: false, text: errorText(e) });
      }
    }, 300);
    return () => {
      c.abort();
      clearTimeout(t);
    };
  }, [to]);

  const minor = parseAmount(amount);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!minor) return;
    setBusy(true);
    setErr(undefined);
    setResult(undefined);
    try {
      const { data } = await call<Transfer>('/v2/transfers', {
        method: 'POST',
        body: { toAccountNo: to.trim().toUpperCase(), amountMinor: minor, description: desc || undefined },
        headers: { 'Idempotency-Key': idem.current, Prefer: 'wait=10' },
      });
      setResult(data);
      idem.current = uuid();
      if (data.status === 'COMPLETED') {
        setAmount('');
        setDesc('');
      }
      onDone();
    } catch (ex) {
      setErr(errorText(ex));
      if (ex instanceof ApiError && ex.status < 500) idem.current = uuid();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card stack" onSubmit={submit}>
      <h3>Para gönder</h3>
      <div className="field">
        <label>Alıcı hesap no</label>
        <input className="input mono" placeholder="CZ10000003" value={to} onChange={(e) => setTo(e.target.value)} required />
        <div className={`hint ${lookup ? (lookup.ok ? 'ok' : 'bad') : ''}`}>{lookup?.text ?? 'Hesap numarası yazıldıkça alıcı doğrulanır'}</div>
      </div>
      <div className="field">
        <label>Tutar (₺)</label>
        <input className="input big" inputMode="decimal" placeholder="0,00" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        <div className={`hint ${amount && !minor ? 'bad' : ''}`}>
          {amount && !minor ? 'Geçersiz tutar' : minor && wallet ? `${money(minor)} · gönderim sonrası ${money(wallet.balance.amountMinor - minor)}` : 'Tek işlem sınırı ₺20.000'}
        </div>
      </div>
      <div className="field">
        <label>Açıklama</label>
        <input className="input" maxLength={140} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="isteğe bağlı" />
      </div>
      <button className="btn primary" disabled={busy || !minor || !to}>
        {busy ? (
          <>
            <Spinner /> Saga çalışıyor…
          </>
        ) : (
          'Gönder'
        )}
      </button>
      {err && <div className="error-banner">{err}</div>}
      {result && <TransferResult t={result} />}
    </form>
  );
}

function TransferResult({ t }: { t: Transfer }) {
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row between">
        <Badge status={t.status} />
        <span className="num">{t.amount.formatted}</span>
      </div>
      <StepStrip steps={t.saga.steps} compensated={t.saga.compensated} />
      {t.status === 'FAILED' && t.failure && <div className="error-banner">{t.failure.message}</div>}
      <RollbackNote t={t} />
      <div className="row faint mono" style={{ fontSize: 11 }}>
        iz: {t.correlationId}
      </div>
    </div>
  );
}

export function TransferTable({ items, flash, admin }: { items: Transfer[]; flash?: string; admin?: boolean }) {
  const [open, setOpen] = useState<string>();
  return (
    <div className="scroll">
      <table className="table">
        <thead>
          <tr>
            <th>{admin ? 'Gönderen → Alıcı' : 'Karşı taraf'}</th>
            <th style={{ textAlign: 'right' }}>Tutar</th>
            <th>Durum</th>
            <th>Saga</th>
            <th style={{ textAlign: 'right' }}>Zaman</th>
          </tr>
        </thead>
        <tbody>
          {items.map((t) => {
            const out = t.direction !== 'INCOMING';
            const cls = [
              'click',
              t.status === 'ROLLED_BACK' || t.status === 'COMPENSATING' ? 'rb' : t.status === 'FAILED' ? 'fl' : '',
              flash === t.id ? 'flash' : '',
            ].join(' ');
            return (
              <FragmentRow key={t.id + (flash === t.id ? t.updatedAt : '')} open={open === t.id}>
                <tr className={cls} onClick={() => setOpen(open === t.id ? undefined : t.id)}>
                  <td>
                    {admin ? (
                      <span className="mono">
                        {t.from.accountNo} → {t.to.accountNo}
                      </span>
                    ) : (
                      <>
                        <div style={{ fontWeight: 600 }}>{out ? t.to.ownerName : t.from.ownerName}</div>
                        <div className="faint mono" style={{ fontSize: 11 }}>
                          {out ? '→ ' + t.to.accountNo : '← ' + t.from.accountNo}
                        </div>
                      </>
                    )}
                  </td>
                  <td className="num" style={{ textAlign: 'right', fontWeight: 600, whiteSpace: 'nowrap', color: !admin && !out && t.status === 'COMPLETED' ? 'var(--accent)' : undefined }}>
                    {!admin && t.status === 'COMPLETED' ? (out ? '−' : '+') : ''}
                    {t.amount.formatted}
                  </td>
                  <td>
                    <Badge status={t.status} />
                  </td>
                  <td>
                    <StepStrip steps={t.saga.steps} compensated={t.saga.compensated} />
                  </td>
                  <td className="faint" style={{ textAlign: 'right', fontSize: 12, whiteSpace: 'nowrap' }}>
                    {ago(t.createdAt)}
                  </td>
                </tr>
                <tr>
                  <td colSpan={5} style={{ background: 'var(--bg)' }}>
                    <TransferDetail t={t} />
                  </td>
                </tr>
              </FragmentRow>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function FragmentRow({ open, children }: { open: boolean; children: [JSX.Element, JSX.Element] }) {
  return (
    <>
      {children[0]}
      {open && children[1]}
    </>
  );
}

function TransferDetail({ t }: { t: Transfer }) {
  return (
    <div className="stack" style={{ padding: '6px 2px' }}>
      <RollbackNote t={t} />
      {t.status === 'FAILED' && t.failure && (
        <div className="error-banner">
          <b>{t.failure.code}</b> · {t.failure.message}
        </div>
      )}
      <table className="table">
        <tbody>
          {t.saga.steps.map((s, i) => (
            <tr key={i}>
              <td className="mono" style={{ width: 28 }}>
                {i + 1}
              </td>
              <td>
                <span className={`chip ${s.compensation ? 'comp' : s.status}`}>{s.step}</span>
              </td>
              <td className="muted">
                {STEP_TEXT[s.step]}
                {s.attempt > 1 && ` · deneme ${s.attempt}`}
                {s.detail && <span className="faint"> · {s.detail}</span>}
              </td>
              <td className="faint mono" style={{ textAlign: 'right', fontSize: 11 }}>
                {when(s.startedAt)}
                {s.finishedAt && ` · ${new Date(s.finishedAt).getTime() - new Date(s.startedAt).getTime()} ms`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row wrap faint mono" style={{ fontSize: 11 }}>
        transfer {t.id} <Copy text={t.id} /> · iz {t.correlationId} <Copy text={t.correlationId} />
        {t.description && <span>· “{t.description}”</span>}
      </div>
    </div>
  );
}

/** Bakiye değişince eski değerden yenisine ~0,7 sn'de sayarak geçer. */
function useCountUp(target?: number): number | undefined {
  const [v, setV] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    if (target === undefined) return;
    const start = from.current ?? target;
    if (start === target) {
      setV(target);
      return;
    }
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / 700);
      const e = 1 - Math.pow(1 - k, 3);
      setV(Math.round(start + (target - start) * e));
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = target;
    };
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      from.current = target;
    };
  }, [target]);
  return v;
}

/** Son hareketlerden bakiye eğrisi: her noktada işlem sonrası bakiye. */
function Spark({ ops }: { ops?: Operation[] }) {
  const pts = (ops ?? []).slice().reverse().map((o) => o.balanceAfter.amountMinor);
  if (pts.length < 2) return <div className="spark-empty faint">Bakiye eğrisi ilk hareketlerden sonra görünür</div>;
  const W = 300, H = 46;
  const min = Math.min(...pts), max = Math.max(...pts);
  const span = max - min || 1;
  const xy = pts.map((v, i) => [(i / (pts.length - 1)) * W, H - 4 - ((v - min) / span) * (H - 10)] as const);
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = xy[xy.length - 1];
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      <defs>
        <linearGradient id="spk" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="var(--accent)" stopOpacity="0.35" />
          <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${line} L${W},${H} L0,${H} Z`} fill="url(#spk)" />
      <path d={line} fill="none" stroke="var(--accent)" strokeWidth="1.8" vectorEffect="non-scaling-stroke" />
      <circle cx={last[0]} cy={last[1]} r="3" fill="var(--accent)" />
    </svg>
  );
}
