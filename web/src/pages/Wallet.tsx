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
  const ops = useLoad((s) => get<Page<Operation>>('/v1/wallets/me/operations?limit=8', s), []);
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
          <WalletCard w={wallet.data} error={wallet.error} />
          <TransferForm wallet={wallet.data} onDone={refresh} />
          <div className="card">
            <h3>Hesap hareketleri</h3>
            {ops.data?.items.length ? (
              <table className="table">
                <tbody>
                  {ops.data.items.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <span className={`badge plain ${o.type === 'DEBIT' ? '' : o.type === 'REFUND' ? 'warn' : 'ok'}`}>{OP_TEXT[o.type]}</span>
                      </td>
                      <td className="num" style={{ textAlign: 'right', color: o.type === 'DEBIT' ? 'var(--text)' : 'var(--accent)' }}>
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

function WalletCard({ w, error }: { w?: Wallet; error?: string }) {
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
    <div className="wallet-card">
      <div className="row between">
        <span className="muted">Kullanılabilir bakiye</span>
        {w.status === 'ACTIVE' ? <span className="badge ok">Aktif</span> : <span className="badge bad">Kapalı</span>}
      </div>
      <div className={`bal ${bump ? 'bump' : ''}`}>{w.balance.formatted}</div>
      <div className="row between">
        <span className="acct">{w.accountNo.replace(/(.{2})(.{4})(.{4})/, '$1 $2 $3')}</span>
        <span className="muted">{w.ownerName}</span>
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
                  <td className="num" style={{ textAlign: 'right', fontWeight: 600, color: !admin && !out && t.status === 'COMPLETED' ? 'var(--accent)' : undefined }}>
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
