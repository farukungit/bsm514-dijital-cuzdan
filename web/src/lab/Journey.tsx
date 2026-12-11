import { useEffect, useMemo, useRef, useState } from 'react';
import { money, STEP_TEXT } from '../format';
import { PageHead } from '../components/ui';
import { Narration, PlayControls, ScenarioBar, STATION_TEXT, TONE_VAR, useFollow, usePlayback, type Beat, type Station, type Tone } from './flow';

// Deneme B: paranın yolculuğu bir hikâye gibi anlatılır. Yüzü olan bir madeni para istasyonlar arasında yürür,
// her olay bir "bölüm" kartı olur; altta adımların gerçek süreleri (ms) şelale grafiğinde görünür.

const ORDER: Station[] = ['user', 'gw', 'orch', 'fraud', 'sender', 'receiver', 'bus'];
const X: Record<Station, number> = { user: 70, gw: 205, orch: 345, fraud: 490, sender: 635, receiver: 780, bus: 930 };
const GLYPH: Record<Station, string> = { user: '👤', gw: '🛡', orch: '🎛', fraud: '🔍', sender: '🏦', receiver: '🏦', bus: '📨' };

export function JourneyPage() {
  const { followed, beats } = useFollow();
  const pb = usePlayback(beats.length, followed?.id, 2300);
  const beat = pb.idx >= 0 ? beats[pb.idx] : undefined;
  const seen = useMemo(() => beats.slice(0, pb.idx + 1), [beats, pb.idx]);
  const station: Station = beat?.station ?? 'user';
  const tone: Tone = beat?.tone ?? 'run';

  // Karakterin konumu ve yönü; geçiş süresi mesafeye göre
  const [x, setX] = useState(X.user);
  const [dur, setDur] = useState(0);
  const [face, setFace] = useState<1 | -1>(1);
  const [walking, setWalking] = useState(false);
  const prevX = useRef(X.user);
  useEffect(() => {
    const nx = X[station];
    const dx = nx - prevX.current;
    prevX.current = nx;
    if (!dx) return;
    const ms = Math.abs(dx) / (0.32 * pb.speed);
    setFace(dx > 0 ? 1 : -1);
    setDur(ms);
    setX(nx);
    setWalking(true);
    const t = setTimeout(() => setWalking(false), ms);
    return () => clearTimeout(t);
  }, [station, pb.speed]);

  const visited = new Set(seen.map((b) => b.station));
  const mood = tone === 'bad' ? 'sad' : tone === 'warn' ? 'worried' : tone === 'ok' ? 'happy' : 'calm';
  const t0 = beats[0]?.at ?? 0;

  return (
    <>
      <PageHead title="Paranın yolculuğu" sub="Deneme B · Her canlı olay hikâyenin bir bölümü. Madeni para istasyon istasyon yürür; alttaki şelale adımların gerçek sürelerini gösterir." />
      <ScenarioBar />
      <div className="card jr-stage">
        <svg viewBox="0 0 1000 250" className="jr-svg">
          <defs>
            <linearGradient id="jr-sky" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="var(--accent)" stopOpacity="0.08" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <rect x="0" y="0" width="1000" height="190" fill="url(#jr-sky)" />
          <line x1="20" x2="980" y1="190" y2="190" className="jr-ground" />
          <line x1="20" x2="980" y1="190" y2="190" className="jr-dash" />
          {ORDER.map((s) => {
            const on = s === station && pb.idx >= 0;
            return (
              <g key={s} transform={`translate(${X[s]},0)`} className={`jr-st ${on ? 'on' : ''} ${visited.has(s) ? 'seen' : ''}`} style={{ ['--tone' as string]: TONE_VAR[tone] }}>
                <rect x="-44" y="92" width="88" height="98" rx="10" />
                <text y="140" textAnchor="middle" className="jr-glyph">
                  {GLYPH[s]}
                </text>
                <text y="214" textAnchor="middle" className="jr-name">
                  {STATION_TEXT[s].title}
                </text>
                <text y="230" textAnchor="middle" className="jr-sub">
                  {STATION_TEXT[s].sub}
                </text>
              </g>
            );
          })}
          <g style={{ transform: `translateX(${x}px)`, transition: `transform ${dur}ms cubic-bezier(.45,.05,.55,.95)` }}>
            <g transform={`rotate(${walking ? face * 7 : 0} 0 170)`}>
              <Coin mood={mood} walking={walking} color={TONE_VAR[tone]} label={followed?.amountMinor != null ? money(followed.amountMinor) : ''} />
            </g>
            {beat && !walking && (
              <g transform="translate(0,-4)" key={beat.key} className="jr-bubble">
                <rect x="-125" y="0" width="250" height="26" rx="13" />
                <text y="17" textAnchor="middle">
                  {beat.title.length > 36 ? beat.title.slice(0, 35) + '…' : beat.title}
                </text>
              </g>
            )}
          </g>
        </svg>
        <Narration beat={beat} index={pb.idx} />
        <div className="row between wrap" style={{ marginTop: 10 }}>
          <PlayControls pb={pb} total={beats.length} done={!!followed?.done} />
          {followed && (
            <span className="faint mono" style={{ fontSize: 12 }}>
              {followed.fromName ?? followed.from} → {followed.toName ?? followed.to}
            </span>
          )}
        </div>
      </div>
      <div className="grid g2" style={{ marginTop: 16 }}>
        <div className="card">
          <h3>Bölümler</h3>
          <div className="jr-chapters">
            {seen.length === 0 && <div className="muted">Henüz bölüm yok.</div>}
            {seen.map((b, i) => (
              <div key={b.key} className={`jr-ch ${i === pb.idx ? 'cur' : ''}`} style={{ borderLeftColor: TONE_VAR[b.tone] }}>
                <div className="row between">
                  <b>
                    {i + 1}. {b.title}
                  </b>
                  <span className="faint mono" style={{ fontSize: 11 }}>
                    +{b.at - t0} ms
                  </span>
                </div>
                <div className="muted" style={{ fontSize: 12.5 }}>
                  {b.text}
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="card">
          <h3>Gerçek süreler</h3>
          <Waterfall beats={seen} />
          <div className="faint" style={{ fontSize: 12, marginTop: 8 }}>
            Çubuk = adımın STARTED → SUCCEEDED/FAILED arası. Boşluklar orkestratörün olay yayınlama ve sıradaki adıma geçiş süresi.
          </div>
        </div>
      </div>
    </>
  );
}

function Coin({ mood, walking, color, label }: { mood: string; walking: boolean; color: string; label: string }) {
  const mouth = mood === 'happy' ? 'M-8 4 Q0 11 8 4' : mood === 'sad' ? 'M-8 8 Q0 1 8 8' : mood === 'worried' ? 'M-7 6 Q-3 3 0 6 Q3 9 7 6' : 'M-6 6 L6 6';
  return (
    <g className={walking ? 'jr-walk' : 'jr-idle'}>
      <ellipse cx="0" cy="190" rx="22" ry="5" className="jr-shadow" />
      <g className="jr-legs">
        <line x1="-8" y1="168" x2="-11" y2="188" className="jr-leg l" />
        <line x1="8" y1="168" x2="11" y2="188" className="jr-leg r" />
      </g>
      <g className="jr-body">
        <circle cx="0" cy="146" r="27" fill={color} className="jr-coin" />
        <circle cx="0" cy="146" r="21" fill="none" stroke="rgba(0,0,0,.18)" strokeWidth="2" />
        <circle cx="-8" cy="140" r="3" className="jr-eye" />
        <circle cx="8" cy="140" r="3" className="jr-eye" />
        <path d={mouth} transform="translate(0,146)" className="jr-mouth" />
        <text x="0" y="114" textAnchor="middle" className="jr-amount">
          {label}
        </text>
      </g>
    </g>
  );
}

/** Adım çiftlerini (STARTED → bitiş) gerçek zaman ekseninde çizer. */
function Waterfall({ beats }: { beats: Beat[] }) {
  if (!beats.length) return <div className="muted">Olay bekleniyor.</div>;
  const t0 = beats[0].at;
  const end = Math.max(...beats.map((b) => b.at), t0 + 1);
  const span = end - t0;
  const rows: { name: string; a: number; b?: number; tone: Tone }[] = [];
  for (const b of beats) {
    if (b.type !== 'transfer.saga.step') continue;
    const name = (STEP_TEXT[b.step ?? ''] ?? b.step) + (b.attempt > 1 ? ` #${b.attempt}` : '');
    if (b.status === 'STARTED') rows.push({ name, a: b.at, tone: b.compensation ? 'warn' : 'run' });
    else {
      const r = [...rows].reverse().find((x) => x.name === name && x.b == null);
      if (r) {
        r.b = b.at;
        r.tone = b.tone;
      }
    }
  }
  const W = 100;
  return (
    <div className="jr-wf">
      {rows.map((r, i) => {
        const left = ((r.a - t0) / span) * W;
        const width = Math.max((((r.b ?? end) - r.a) / span) * W, 0.8);
        return (
          <div key={i} className="jr-wf-row">
            <span className="jr-wf-name">{r.name}</span>
            <div className="jr-wf-track">
              <div className={`jr-wf-bar ${r.b == null ? 'open' : ''}`} style={{ left: `${left}%`, width: `${width}%`, background: TONE_VAR[r.tone] }} />
            </div>
            <span className="mono faint jr-wf-ms">{r.b != null ? `${r.b - r.a} ms` : '…'}</span>
          </div>
        );
      })}
      <div className="jr-wf-row">
        <span className="jr-wf-name faint">toplam</span>
        <div className="jr-wf-track axis" />
        <span className="mono jr-wf-ms">{span} ms</span>
      </div>
    </div>
  );
}
