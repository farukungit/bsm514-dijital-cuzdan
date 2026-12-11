import { useState } from 'react';
import { call, errorText, get } from '../../api';
import { STEP_TEXT, ago } from '../../format';
import type { FaultConfig } from '../../types';
import { ErrorLine, PageHead, toast, useLoad } from '../../components/ui';

const STEPS = ['FRAUD_CHECK', 'DEBIT_SENDER', 'CREDIT_RECEIVER', 'REFUND_SENDER', 'ANY'];
const EXPECT: Record<string, Record<string, string>> = {
  FRAUD_CHECK: {
    ONCE: 'Geçici hata: orkestratör üstel bekleme ile yeniden dener, transfer tamamlanır (adımda ×2 görünür).',
    ALWAYS: 'Fonksiyon yanıt vermiyor sayılır; fail-closed: transfer FAILED olur, para hareket etmediği için telafi gerekmez.',
  },
  DEBIT_SENDER: {
    ONCE: 'Geçici hata, yeniden deneme ile tamamlanır. Borç idempotent anahtarla yapıldığından iki kez düşülmez.',
    ALWAYS: 'Borç kesin reddedilir; henüz para hareket etmediği için transfer FAILED olur, telafi gerekmez.',
  },
  CREDIT_RECEIVER: {
    ONCE: 'Geçici hata: alacak aynı idempotency anahtarıyla yeniden denenir ve transfer tamamlanır (adımda ×2 görünür).',
    ALWAYS: 'Para gönderenden düşülmüştür ama alıcıya geçemez → telafi: REFUND_SENDER ile iade, durum ROLLED_BACK.',
  },
  REFUND_SENDER: {
    ONCE: 'Yalnız telafi sırasında etkili: iade bir kez başarısız olur, yeniden denenir. Para yolda kalmaz.',
    ALWAYS: 'İade sürekli başarısız: transfer COMPENSATING durumunda bekler, kurtarma döngüsü ayar kapanınca tamamlar.',
  },
};

export function FaultPage() {
  const cur = useLoad((s) => get<FaultConfig>('/v1/admin/fault-injection', s), [], 4000);
  const [step, setStep] = useState('CREDIT_RECEIVER');
  const [mode, setMode] = useState<FaultConfig['mode']>('ALWAYS');
  const [prob, setProb] = useState(0.2);
  const [busy, setBusy] = useState(false);

  const save = async (body: { step: string; mode: string; probability?: number }) => {
    setBusy(true);
    try {
      const { data } = await call<FaultConfig>('/v1/admin/fault-injection', { method: 'PUT', body });
      cur.setData(data);
      toast(body.step === 'NONE' ? 'ok' : 'warn', body.step === 'NONE' ? 'Hata enjeksiyonu kapatıldı' : 'Hata enjeksiyonu etkin', body.step === 'NONE' ? undefined : `${body.step} · ${body.mode}`);
    } catch (e) {
      toast('bad', 'Kaydedilemedi', errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const active = cur.data && cur.data.step !== 'NONE';
  const effMode = step === 'ANY' ? 'RANDOM' : mode;

  return (
    <>
      <PageHead title="Hata enjeksiyonu" sub="Saga adımlarından birini kasıtlı bozarak yeniden deneme, telafi ve uzlaştırmanın çalıştığını canlı gösterir." />
      <ErrorLine error={cur.error} />
      <div className="grid g2">
        <div className="card stack">
          <h3>Etkin ayar</h3>
          {cur.data &&
            (active ? (
              <div className="rollback-banner">
                <span style={{ fontSize: 18 }}>⚡</span>
                <div>
                  <b>
                    {cur.data.step} · {cur.data.mode}
                    {cur.data.mode === 'RANDOM' && ` · %${Math.round(cur.data.probability * 100)}`}
                  </b>
                  <div>{cur.data.updatedAt && `${ago(cur.data.updatedAt)} ayarlandı`}</div>
                </div>
              </div>
            ) : (
              <div className="ok-banner">Kapalı: tüm adımlar normal çalışıyor.</div>
            ))}
          <button className="btn primary" disabled={busy || !active} onClick={() => save({ step: 'NONE', mode: 'ONCE' })}>
            Hata enjeksiyonunu kapat
          </button>
          <div className="muted" style={{ fontSize: 13 }}>
            Önerilen canlı gösterim: <b>CREDIT_RECEIVER · ALWAYS</b> ayarlayın, kullanıcı olarak transfer yapın, Saga Tiyatrosu'nda borç → alacak ✗ → iade akışını
            izleyin, sonra burada kapatın.
          </div>
        </div>
        <div className="card stack">
          <h3>Yeni ayar</h3>
          <div className="field">
            <label>Adım</label>
            <div className="seg" style={{ flexWrap: 'wrap' }}>
              {STEPS.map((s) => (
                <button key={s} className={step === s ? 'on' : ''} onClick={() => setStep(s)}>
                  {s === 'ANY' ? 'Herhangi (rastgele)' : STEP_TEXT[s]}
                </button>
              ))}
            </div>
          </div>
          {step !== 'ANY' && (
            <div className="field">
              <label>Mod</label>
              <div className="seg">
                {(['ONCE', 'ALWAYS', 'RANDOM'] as const).map((m) => (
                  <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
                    {m === 'ONCE' ? 'Bir kez' : m === 'ALWAYS' ? 'Her zaman' : 'Olasılıkla'}
                  </button>
                ))}
              </div>
            </div>
          )}
          {effMode === 'RANDOM' && (
            <div className="field">
              <label>Olasılık: %{Math.round(prob * 100)}</label>
              <input type="range" min={0.05} max={1} step={0.05} value={prob} onChange={(e) => setProb(Number(e.target.value))} />
            </div>
          )}
          <div className="hint" style={{ minHeight: 40 }}>
            {EXPECT[step]?.[effMode] ?? 'Her adım verilen olasılıkla bozulur; bütünlük testi ile birlikte kullanın.'}
          </div>
          <button className="btn danger" disabled={busy} onClick={() => save({ step, mode: effMode, ...(effMode === 'RANDOM' ? { probability: prob } : {}) })}>
            Uygula
          </button>
        </div>
      </div>
    </>
  );
}
