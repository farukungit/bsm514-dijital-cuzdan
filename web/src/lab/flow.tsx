import { useEffect, useRef, useState } from 'react';
import { call, errorText, getSession } from '../api';
import type { DomainEvent } from '../events';
import { money, uuid } from '../format';
import { toast, useEvents } from '../components/ui';
import type { FaultConfig } from '../types';

// Deneysel sahnelerin ortak motoru: son transferi takip eder, SSE olaylarını "vuruş"lara (beat) çevirir
// ve oynatmayı (otomatik / adım adım) yönetir. Sahneler yalnızca beats[0..idx] dizisini çizer.

export type Station = 'user' | 'gw' | 'orch' | 'fraud' | 'sender' | 'receiver' | 'bus';
export type Tone = 'run' | 'ok' | 'bad' | 'warn';

export const STATION_TEXT: Record<Station, { title: string; sub: string }> = {
  user: { title: 'Kullanıcı', sub: 'tarayıcı' },
  gw: { title: 'API Gateway', sub: 'JWT · hız sınırı' },
  orch: { title: 'Transfer servisi', sub: 'saga orkestratörü' },
  fraud: { title: 'Fraud-check λ', sub: 'sunucusuz kural' },
  sender: { title: 'Gönderen kasası', sub: 'wallet-service' },
  receiver: { title: 'Alıcı kasası', sub: 'wallet-service' },
  bus: { title: 'RabbitMQ + Audit', sub: 'outbox → SSE' },
};

export interface Beat {
  key: string;
  type: string;
  step?: string;
  status?: string;
  compensation: boolean;
  attempt: number;
  detail?: string | null;
  at: number; // ms, olayın sunucudaki zamanı
  station: Station;
  tone: Tone;
  title: string;
  text: string;
}

export interface Followed {
  id: string;
  amountMinor?: number;
  from?: string;
  to?: string;
  fromName?: string;
  toName?: string;
  done: boolean;
  outcome?: 'completed' | 'rolled_back' | 'failed';
}

const FINAL = new Set(['transfer.completed', 'transfer.rolled_back', 'transfer.failed']);

function describe(e: DomainEvent, amount: string): Omit<Beat, 'key' | 'type' | 'at' | 'compensation' | 'attempt'> | null {
  const d = e.data;
  const st = d.status;
  const retry = (d.attempt ?? 1) > 1 ? ` (${d.attempt}. deneme)` : '';
  switch (e.type) {
    case 'transfer.created':
      return { station: 'orch', tone: 'run', title: 'Talep kabul edildi', text: `Gateway JWT'yi doğruladı, isteği transfer servisine iletti. Idempotency-Key ile ${amount} tutarında PENDING kayıt açıldı.` };
    case 'transfer.completed':
      return { station: 'bus', tone: 'ok', title: 'Transfer tamamlandı', text: `Para alıcıya ulaştı. Sonuç olayı outbox üzerinden RabbitMQ'ya, oradan audit servisine ve bu ekrana (SSE) geldi.` };
    case 'transfer.rolled_back':
      return { station: 'bus', tone: 'warn', title: 'Geri alındı (telafi bitti)', text: `Para gönderene iade edildi, iki kasa da tutarlı. Sebep: ${d.failureMessage ?? d.failureCode ?? 'bilinmiyor'}.` };
    case 'transfer.failed':
      return { station: 'bus', tone: 'bad', title: 'Transfer reddedildi', text: `Para hiç hareket etmedi. Sebep: ${d.failureMessage ?? d.failureCode ?? 'bilinmiyor'}.` };
    case 'transfer.saga.step':
      break;
    default:
      return null;
  }
  const fail = st === 'FAILED';
  const ok = st === 'SUCCEEDED';
  const tone: Tone = fail ? 'bad' : d.compensation ? 'warn' : ok ? 'ok' : 'run';
  const why = d.detail ? ` ${d.detail}` : '';
  switch (d.step) {
    case 'FRAUD_CHECK':
      return {
        station: 'fraud',
        tone,
        title: fail ? 'Dolandırıcılık kontrolü: RED' : ok ? 'Dolandırıcılık kontrolü: onay' : 'Dolandırıcılık kontrolü' + retry,
        text: fail ? `Lambda kuralı tuttu.${why}` : ok ? 'Tutar, günlük toplam ve dakikalık sıklık sınırların altında.' : 'Lambda kuralları sınıyor: işlem başı 20.000 ₺, günlük 50.000 ₺, dakikada 5 işlem, kendine gönderim yok.',
      };
    case 'DEBIT_SENDER':
      return {
        station: 'sender',
        tone,
        title: fail ? 'Borç yazılamadı' : ok ? `Gönderenden ${amount} düştü` : 'Gönderenin kasası açılıyor' + retry,
        text: fail ? `Bakiye değişmedi.${why}` : ok ? 'Satır kilidiyle bakiye azaltıldı, çift kayıt defterine borç satırı yazıldı.' : 'wallet-service gönderenin satırını kilitliyor (SELECT … FOR UPDATE), bakiyeyi kontrol ediyor.',
      };
    case 'CREDIT_RECEIVER':
      return {
        station: 'receiver',
        tone,
        title: fail ? 'Alıcıya yazılamadı' : ok ? `Alıcıya ${amount} eklendi` : 'Alıcının kasasına gidiliyor' + retry,
        text: fail ? `Para yolda kaldı; orkestratör telafi başlatacak.${why}` : ok ? 'Alacak satırı yazıldı. Defterde borç = alacak.' : 'wallet-service alıcı hesabını buluyor, alacak yazacak.',
      };
    case 'REFUND_SENDER':
      return {
        station: 'sender',
        tone,
        title: ok ? `Telafi: ${amount} iade edildi` : fail ? 'İade başarısız' : 'Telafi: para geri dönüyor' + retry,
        text: ok ? 'Gönderenin bakiyesi eski haline geldi; ters kayıt deftere yazıldı.' : fail ? `Tekrar denenecek.${why}` : 'Saga geriye sarıyor: düşülen tutar gönderene iade ediliyor.',
      };
    case 'COMPLETE':
      return { station: 'orch', tone, title: 'Saga kapanıyor', text: 'Orkestratör durumu COMPLETED yapıyor; sonuç olayı outbox tablosuna aynı işlemde yazılıyor.' };
  }
  return null;
}

/** Son transferi takip eder; olayları vuruşlara çevirir. */
export function useFollow() {
  const [followed, setFollowed] = useState<Followed | null>(null);
  const [beats, setBeats] = useState<Beat[]>([]);
  const cur = useRef<Followed | null>(null);

  useEvents((e) => {
    const d = e.data;
    const id = d.transferId ?? e.transferId;
    if (!id || d.testRunId) return;
    let f = cur.current;
    if (!f || f.id !== id) {
      if (f && !f.done) return; // yarım kalan transfer bitmeden yenisine geçme
      if (e.type !== 'transfer.created' && e.type !== 'transfer.saga.step') return;
      f = { id, done: false };
      setBeats([]);
    }
    f = {
      ...f,
      amountMinor: f.amountMinor ?? d.amountMinor,
      from: f.from ?? d.fromAccountNo,
      to: f.to ?? d.toAccountNo,
      fromName: f.fromName ?? (d.fromOwnerName as string | undefined),
      toName: f.toName ?? (d.toOwnerName as string | undefined),
    };
    if (FINAL.has(e.type)) f = { ...f, done: true, outcome: e.type.slice(9) as Followed['outcome'] };
    cur.current = f;
    setFollowed(f);
    const info = describe(e, f.amountMinor != null ? money(f.amountMinor) : 'tutar');
    if (!info) return;
    const beat: Beat = { key: e.eventId, type: e.type, step: d.step, status: d.status, compensation: !!d.compensation, attempt: d.attempt ?? 1, detail: d.detail, at: Date.parse(e.occurredAt), ...info };
    setBeats((b) => (b.some((x) => x.key === beat.key) ? b : [...b, beat]));
  });

  return { followed, beats };
}

/** Oynatıcı: otomatik modda her vuruşta `dwell` kadar bekler; adım modunda kullanıcı ilerletir. */
export function usePlayback(count: number, resetKey: string | undefined, dwell = 1500) {
  const [idx, setIdx] = useState(-1);
  const [auto, setAuto] = useState(true);
  const [speed, setSpeed] = useState(1);
  useEffect(() => setIdx(-1), [resetKey]);
  useEffect(() => {
    if (!auto || idx >= count - 1) return;
    const t = setTimeout(() => setIdx((i) => Math.min(i + 1, count - 1)), idx < 0 ? 200 : dwell / speed);
    return () => clearTimeout(t);
  }, [auto, idx, count, dwell, speed]);
  return {
    idx,
    auto,
    speed,
    setSpeed,
    toggle: () => setAuto((a) => !a),
    next: () => setIdx((i) => Math.min(i + 1, count - 1)),
    prev: () => setIdx((i) => Math.max(i - 1, 0)),
    replay: () => setIdx(-1),
    waiting: idx >= count - 1,
  };
}

export type Playback = ReturnType<typeof usePlayback>;

export function PlayControls({ pb, total, done }: { pb: Playback; total: number; done: boolean }) {
  return (
    <div className="lab-controls">
      <button className="btn sm" onClick={pb.prev} disabled={pb.idx <= 0} title="Önceki adım">
        ◀
      </button>
      <button className="btn sm primary" onClick={pb.toggle} title={pb.auto ? 'Adım adım moda geç' : 'Otomatik oynat'}>
        {pb.auto ? '❚❚ Durdur' : '▶ Oynat'}
      </button>
      <button className="btn sm" onClick={pb.next} disabled={pb.idx >= total - 1} title="Sonraki adım">
        ▶|
      </button>
      <button className="btn sm ghost" onClick={pb.replay} disabled={total === 0} title="Baştan oynat">
        ↺
      </button>
      <select className="input sm" value={pb.speed} onChange={(e) => pb.setSpeed(Number(e.target.value))} title="Hız">
        <option value={0.5}>0.5×</option>
        <option value={1}>1×</option>
        <option value={2}>2×</option>
        <option value={4}>4×</option>
      </select>
      <span className="faint mono" style={{ fontSize: 12 }}>
        {total ? `${Math.max(pb.idx + 1, 0)}/${total}${done ? '' : ' · canlı'}` : 'olay bekleniyor'}
      </span>
    </div>
  );
}

/** Senaryo düğmeleri: kullanıcı tek tıkla gerçek transfer başlatır; yönetici sonraki transferi bozabilir. */
export function ScenarioBar() {
  const me = getSession()!;
  const [busy, setBusy] = useState<string>();
  const peer = me.email.startsWith('mehmet') ? 'CZ10000002' : 'CZ10000003';
  const send = async (key: string, toAccountNo: string, amountMinor: number, description: string) => {
    setBusy(key);
    try {
      await call('/v2/transfers', { method: 'POST', body: { toAccountNo, amountMinor, description }, headers: { 'Idempotency-Key': uuid() } });
    } catch (e) {
      toast('bad', 'Transfer başlatılamadı', errorText(e));
    } finally {
      setBusy(undefined);
    }
  };
  const fault = async (step: string, mode: FaultConfig['mode']) => {
    try {
      await call('/v1/admin/fault-injection', { method: 'PUT', body: { step, mode } });
      toast(step === 'NONE' ? 'ok' : 'warn', step === 'NONE' ? 'Hata enjeksiyonu kapalı' : 'Sonraki transfer bozulacak');
    } catch (e) {
      toast('bad', 'Ayar yapılamadı', errorText(e));
    }
  };
  if (me.role === 'ADMIN')
    return (
      <div className="lab-scen">
        <span className="muted">Sonraki transferi boz:</span>
        <button className="btn sm" onClick={() => fault('CREDIT_RECEIVER', 'ONCE')}>Alacak · bir kez</button>
        <button className="btn sm" onClick={() => fault('FRAUD_CHECK', 'ONCE')}>Fraud · bir kez</button>
        <button className="btn sm primary" onClick={() => fault('NONE', 'ONCE')}>Kapat</button>
        <span className="faint" style={{ fontSize: 12 }}>Transferi kullanıcı hesabıyla başlatın.</span>
      </div>
    );
  return (
    <div className="lab-scen">
      <button className="btn sm primary" disabled={!!busy} onClick={() => send('a', peer, 1250, 'Lab: mutlu yol')}>
        {busy === 'a' ? '…' : `▶ Mutlu yol · ₺12,50 → ${peer}`}
      </button>
      <button className="btn sm" disabled={!!busy} onClick={() => send('b', 'CZ10000004', 700, 'Lab: telafi')}>
        {busy === 'b' ? '…' : '↺ Telafi · kapalı hesaba ₺7'}
      </button>
      <button className="btn sm danger" disabled={!!busy} onClick={() => send('c', peer, 2_500_000, 'Lab: limit')}>
        {busy === 'c' ? '…' : '⛔ Fraud reddi · ₺25.000'}
      </button>
    </div>
  );
}

export const TONE_VAR: Record<Tone, string> = { run: 'var(--info, #6aa8ff)', ok: 'var(--accent)', bad: 'var(--bad)', warn: 'var(--warn)' };

/** Ekranda gösterilen anlatım kartı. */
export function Narration({ beat, index }: { beat?: Beat; index: number }) {
  if (!beat)
    return (
      <div className="lab-narr">
        <div className="lab-narr-title">Hazır</div>
        <div className="muted">Bir senaryo başlatın ya da Cüzdanım sayfasından transfer gönderin; adımlar burada sırayla anlatılır.</div>
      </div>
    );
  return (
    <div className="lab-narr" key={beat.key} style={{ borderColor: TONE_VAR[beat.tone] }}>
      <div className="row between">
        <div className="lab-narr-title" style={{ color: TONE_VAR[beat.tone] }}>
          {index + 1}. {beat.title}
        </div>
        <span className="faint mono" style={{ fontSize: 11 }}>
          {STATION_TEXT[beat.station].title}
        </span>
      </div>
      <div>{beat.text}</div>
    </div>
  );
}
