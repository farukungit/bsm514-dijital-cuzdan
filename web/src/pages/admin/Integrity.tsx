import { useEffect, useState } from 'react';
import { call, errorText, get } from '../../api';
import { ago } from '../../format';
import type { IntegrityRun, Page } from '../../types';
import { ErrorLine, PageHead, Spinner, toast, useLoad } from '../../components/ui';

const PHASES: IntegrityRun['phase'][] = ['PREPARING', 'RUNNING', 'SETTLING', 'VERIFYING', 'DONE'];
const PHASE_TEXT: Record<string, string> = { PREPARING: 'Hazırlık', RUNNING: 'Transferler', SETTLING: 'Durulma', VERIFYING: 'Denetim', DONE: 'Bitti' };

export function IntegrityPage() {
  const runs = useLoad((s) => get<Page<IntegrityRun>>('/v1/admin/integrity-tests?limit=8', s), []);
  const [currentId, setCurrentId] = useState<string>();
  const [count, setCount] = useState(500);
  const [conc, setConc] = useState(16);
  const [p, setP] = useState(0.15);
  const [busy, setBusy] = useState(false);

  const id = currentId ?? runs.data?.items[0]?.id;
  const run = useLoad((s) => (id ? get<IntegrityRun>(`/v1/admin/integrity-tests/${id}`, s) : Promise.resolve(undefined)), [id]);
  const running = run.data?.status === 'RUNNING';

  // Koşu sürerken saniyede bir ilerlemeyi çek; bitince geçmişi de yenile.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void run.reload(), 1000);
    return () => clearInterval(t);
  }, [running, id]);
  useEffect(() => {
    if (run.data && !running) void runs.reload();
  }, [running]);

  const start = async () => {
    setBusy(true);
    try {
      const { data } = await call<IntegrityRun>('/v1/admin/integrity-tests', { method: 'POST', body: { count, concurrency: conc, faultProbability: p } });
      setCurrentId(data.id);
      void runs.reload();
    } catch (e) {
      toast('bad', 'Test başlatılamadı', errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const r = run.data;
  const pct = (n: number) => (r && r.progress.total ? (n / r.progress.total) * 100 : 0);

  return (
    <>
      <PageHead
        title="Bütünlük testi"
        sub="Gerçek saga ile çok sayıda eşzamanlı transfer koşar, adımları rastgele bozar (önce-hata ve yanıt kaybı), sonra 8 değişmezi denetler. Aynı test CI'da da çalışır."
      />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(0,4fr) minmax(0,8fr)' }}>
        <div className="card stack" style={{ alignContent: 'start' }}>
          <h3>Parametreler</h3>
          <Slider label="Transfer sayısı" v={count} set={setCount} min={50} max={3000} step={50} />
          <Slider label="Eşzamanlılık" v={conc} set={setConc} min={1} max={64} step={1} />
          <Slider label={`Adım bozulma olasılığı: %${Math.round(p * 100)}`} v={p} set={setP} min={0} max={0.5} step={0.05} raw />
          <button className="btn primary" disabled={busy || running} onClick={start}>
            {running ? (
              <>
                <Spinner /> Test sürüyor
              </>
            ) : (
              'Bütünlük testini başlat'
            )}
          </button>
          <div className="muted" style={{ fontSize: 12.5 }}>
            Test transferleri ayrı test hesaplarında koşar; gerçek kullanıcı bakiyelerine dokunmaz. Hata olasılığı yalnız bu koşunun transferlerine uygulanır.
          </div>
          <h3 style={{ marginTop: 10 }}>Geçmiş</h3>
          {runs.data?.items.map((x) => (
            <div key={x.id} className="row between click" style={{ cursor: 'pointer', opacity: x.id === id ? 1 : 0.75 }} onClick={() => setCurrentId(x.id)}>
              <span className={`badge ${x.status === 'PASSED' ? 'ok' : x.status === 'RUNNING' ? 'live' : 'bad'}`}>{x.status}</span>
              <span className="mono muted">
                {x.params.count}×{x.params.concurrency} · %{Math.round(x.params.faultProbability * 100)}
              </span>
              <span className="faint" style={{ fontSize: 12 }}>
                {ago(x.startedAt)}
              </span>
            </div>
          ))}
        </div>
        <div className="card stack" style={{ alignContent: 'start' }}>
          <ErrorLine error={run.error} />
          {!r ? (
            <div className="empty">Henüz test koşulmadı.</div>
          ) : (
            <>
              <div className="row between">
                <h3 style={{ margin: 0 }}>Koşu {r.id.slice(0, 8)}</h3>
                <span className={`badge ${r.status === 'PASSED' ? 'ok' : r.status === 'RUNNING' ? 'live' : 'bad'}`} style={{ fontSize: 13 }}>
                  {r.status === 'PASSED' ? 'GEÇTİ' : r.status === 'RUNNING' ? 'SÜRÜYOR' : r.status === 'FAILED' ? 'KALDI' : 'HATA'}
                </span>
              </div>
              <div className="row" style={{ gap: 6 }}>
                {PHASES.map((ph, i) => {
                  const idx = PHASES.indexOf(r.phase);
                  return (
                    <span key={ph} className={`chip ${i < idx || r.phase === 'DONE' ? 'SUCCEEDED' : i === idx ? 'STARTED' : ''}`}>
                      {PHASE_TEXT[ph]}
                    </span>
                  );
                })}
              </div>
              <div>
                <div className="row between" style={{ marginBottom: 6 }}>
                  <span className="num">
                    {r.progress.finished.toLocaleString('tr-TR')} / {r.progress.total.toLocaleString('tr-TR')} transfer
                  </span>
                  <span className="muted num">
                    <span style={{ color: 'var(--accent)' }}>✓ {r.progress.completed}</span> · <span style={{ color: 'var(--warn)' }}>↺ {r.progress.rolledBack}</span> ·{' '}
                    <span style={{ color: 'var(--bad)' }}>✗ {r.progress.failed}</span>
                  </span>
                </div>
                <div className="progress">
                  <div style={{ width: `${pct(r.progress.completed)}%`, background: 'var(--accent)' }} />
                  <div style={{ width: `${pct(r.progress.rolledBack)}%`, background: 'var(--warn)' }} />
                  <div style={{ width: `${pct(r.progress.failed)}%`, background: 'var(--bad)' }} />
                </div>
                <div className="faint" style={{ fontSize: 12, marginTop: 6 }}>
                  yeşil: tamamlandı · turuncu: telafiyle geri alındı · kırmızı: reddedildi (para hareketi yok)
                  {r.durationMs !== undefined && ` · ${(r.durationMs / 1000).toFixed(1)} sn`}
                </div>
              </div>
              <div>
                <h3 style={{ marginTop: 8 }}>Değişmezler</h3>
                {(r.checks.length ? r.checks : PLACEHOLDER).map((c) => (
                  <div key={c.id} className="check">
                    <span className={`ic ${!r.checks.length ? 'wait' : c.ok ? 'ok' : 'bad'}`}>{!r.checks.length ? '·' : c.ok ? '✓' : '✗'}</span>
                    <div>
                      <div style={{ fontWeight: 600 }}>{c.title}</div>
                      <div className="muted" style={{ fontSize: 12.5 }}>
                        {c.detail}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              {r.error && <div className="error-banner">{r.error}</div>}
            </>
          )}
        </div>
      </div>
    </>
  );
}

const PLACEHOLDER = [
  ['ALL_TERMINAL', 'Her transfer nihai duruma ulaştı'],
  ['MONEY_CONSERVED', 'Toplam para korundu'],
  ['NO_NEGATIVE_BALANCE', 'Hiçbir bakiye eksiye düşmedi'],
  ['LEDGER_BALANCED', 'Defter dengeli ve bakiyelerle uyumlu'],
  ['TRANSIT_EMPTY', 'Yolda para kalmadı'],
  ['COMPLETED_DOUBLE_SIDED', 'Tamamlanan her transfer çift taraflı'],
  ['COMPENSATED_NET_ZERO', 'Telafi edilenlerin net etkisi sıfır'],
  ['FAILED_NO_MOVEMENT', 'Başarısız transferlerde para hareketi yok'],
].map(([id, title]) => ({ id, title, ok: false, detail: 'koşu bitince denetlenecek' }));

function Slider({ label, v, set, min, max, step, raw }: { label: string; v: number; set: (n: number) => void; min: number; max: number; step: number; raw?: boolean }) {
  return (
    <div className="field">
      <label>
        {label}
        {!raw && `: ${v.toLocaleString('tr-TR')}`}
      </label>
      <input type="range" min={min} max={max} step={step} value={v} onChange={(e) => set(Number(e.target.value))} />
    </div>
  );
}
