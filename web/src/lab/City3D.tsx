import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { money } from '../format';
import { PageHead } from '../components/ui';
import { Narration, PlayControls, ScenarioBar, STATION_TEXT, TONE_VAR, useFollow, usePlayback, type Beat, type Station, type Tone } from './flow';

// Deneme A: servisler bir şehirdeki binalar, para/talep bir kurye. Her SSE olayı kuryeyi ilgili binaya yürütür.
// Kütüphane yok: binalar CSS 3D yüzeyleri (preserve-3d), kamera sürükleyerek döndürülür.

type Pt = [number, number];
const FLOOR_W = 1000;
const FLOOR_H = 600;
const HUB: Pt = [460, 300];

const BUILD: Record<Station, { at: Pt; w: number; d: number; h: number }> = {
  user: { at: [70, 300], w: 46, d: 46, h: 34 },
  gw: { at: [230, 300], w: 90, d: 80, h: 70 },
  orch: { at: HUB, w: 130, d: 110, h: 120 },
  fraud: { at: [770, 100], w: 96, d: 86, h: 80 },
  sender: { at: [770, 300], w: 116, d: 92, h: 92 },
  receiver: { at: [770, 500], w: 116, d: 92, h: 92 },
  bus: { at: [460, 80], w: 150, d: 64, h: 46 },
};

// Merkezden (orkestratör) her binaya giden yol; iki bina arası yol bu iki kolun birleşimidir.
const ARM: Record<Station, Pt[]> = {
  orch: [HUB],
  gw: [HUB, [230, 300]],
  user: [HUB, [230, 300], [70, 300]],
  fraud: [HUB, [610, 300], [610, 100], [770, 100]],
  sender: [HUB, [770, 300]],
  receiver: [HUB, [610, 300], [610, 500], [770, 500]],
  bus: [HUB, [460, 80]],
};

function route(a: Station, b: Station): Pt[] {
  const back = [...ARM[a]].reverse();
  const out = ARM[b];
  // ortak önek varsa (ör. fraud ↔ receiver aynı kavşaktan geçer) tekrar merkeze inme
  let k = 0;
  while (k < Math.min(ARM[a].length, out.length) && ARM[a][k][0] === out[k][0] && ARM[a][k][1] === out[k][1]) k++;
  const pts = [...back.slice(0, back.length - k + 1), ...out.slice(k)];
  return pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
}

function lengthOf(pts: Pt[]) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return s;
}
function pointAt(pts: Pt[], dist: number): Pt {
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (dist <= l) {
      const k = l ? dist / l : 1;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k];
    }
    dist -= l;
  }
  return pts[pts.length - 1];
}

/** Kuryenin taşıdığı şey: önce talep zarfı, borçtan sonra para, alacaktan sonra makbuz. */
function cargoOf(seen: Beat[]): { glyph: string; label: string } {
  let g = { glyph: '✉', label: 'talep' };
  for (const b of seen) {
    if (b.step === 'DEBIT_SENDER' && b.status === 'SUCCEEDED') g = { glyph: '₺', label: 'para' };
    if (b.step === 'CREDIT_RECEIVER' && b.status === 'SUCCEEDED') g = { glyph: '✓', label: 'makbuz' };
    if (b.step === 'REFUND_SENDER' && b.status === 'SUCCEEDED') g = { glyph: '↺', label: 'iade' };
    if (b.type === 'transfer.failed') g = { glyph: '✕', label: 'red' };
  }
  return g;
}

function floatText(b: Beat | undefined, amount?: number): { station: Station; text: string; tone: Tone } | null {
  if (!b || b.status !== 'SUCCEEDED' || amount == null) return null;
  if (b.step === 'DEBIT_SENDER') return { station: 'sender', text: `−${money(amount)}`, tone: 'bad' };
  if (b.step === 'CREDIT_RECEIVER') return { station: 'receiver', text: `+${money(amount)}`, tone: 'ok' };
  if (b.step === 'REFUND_SENDER') return { station: 'sender', text: `+${money(amount)} iade`, tone: 'warn' };
  return null;
}

const VIEWS = {
  izometrik: { tilt: 58, rot: -32, zoom: 0.82 },
  üstten: { tilt: 18, rot: 0, zoom: 0.78 },
  yakın: { tilt: 64, rot: -18, zoom: 1.12 },
};

export function City3DPage() {
  const { followed, beats } = useFollow();
  const pb = usePlayback(beats.length, followed?.id, 2100);
  const [cam, setCam] = useState(VIEWS.izometrik);
  const beat = pb.idx >= 0 ? beats[pb.idx] : undefined;
  const seen = useMemo(() => beats.slice(0, pb.idx + 1), [beats, pb.idx]);
  const target: Station = beat?.station ?? 'user';
  const tone: Tone = beat?.tone ?? 'run';

  // Kurye: hedef değişince yol boyunca yürür (rAF; React yeniden çizimi gerekmez).
  const courier = useRef<HTMLDivElement>(null);
  const trail = useRef<SVGPolylineElement>(null);
  const at = useRef<Station>('user');
  const pos = useRef<Pt>(BUILD.user.at);
  const [walking, setWalking] = useState(false);
  useEffect(() => {
    const place = (p: Pt) => {
      pos.current = p;
      if (courier.current) courier.current.style.transform = `translate3d(${p[0]}px, ${p[1]}px, 0)`;
    };
    if (pb.idx < 0) {
      at.current = 'user';
      place(BUILD.user.at);
      trail.current?.setAttribute('points', '');
      return;
    }
    if (at.current === target) return;
    const pts = [pos.current, ...route(at.current, target).slice(1)];
    at.current = target;
    trail.current?.setAttribute('points', pts.map((p) => p.join(',')).join(' '));
    const total = lengthOf(pts);
    const v = 0.5 * pb.speed;
    const t0 = performance.now();
    let raf = 0;
    setWalking(true);
    const tick = (t: number) => {
      const d = Math.min((t - t0) * v, total);
      place(pointAt(pts, d));
      if (d < total) raf = requestAnimationFrame(tick);
      else setWalking(false);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, pb.idx, pb.speed]);

  // Kamera: sürükle = döndür / eğ, tekerlek = yakınlaştır
  const drag = useRef<{ x: number; y: number; rot: number; tilt: number } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, rot: cam.rot, tilt: cam.tilt };
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    setCam((c) => ({ ...c, rot: d.rot + (e.clientX - d.x) * 0.3, tilt: Math.max(10, Math.min(72, d.tilt - (e.clientY - d.y) * 0.25)) }));
  };
  const onWheel = (e: React.WheelEvent) => setCam((c) => ({ ...c, zoom: Math.max(0.5, Math.min(1.6, c.zoom * (e.deltaY > 0 ? 0.94 : 1.06))) }));

  const billboard = `rotateZ(${-cam.rot}deg) rotateX(${-cam.tilt}deg)`;
  const cargo = cargoOf(seen);
  const fl = floatText(beat, followed?.amountMinor);
  const failedAt = beat?.tone === 'bad' ? beat.station : undefined;

  return (
    <>
      <PageHead
        title="3D şehir"
        sub={
          <>
            Deneme A · Servisler bina, para bir kurye. Her canlı saga olayı kuryeyi ilgili binaya yürütür. Sürükleyerek döndürün, tekerlekle yakınlaştırın.
          </>
        }
      >
        {Object.entries(VIEWS).map(([k, v]) => (
          <button key={k} className="btn sm ghost" onClick={() => setCam(v)}>
            {k}
          </button>
        ))}
      </PageHead>
      <ScenarioBar />
      <div className="c3-view" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={() => (drag.current = null)} onWheel={onWheel}>
        <div className="c3-scene" style={{ transform: `scale(${cam.zoom}) rotateX(${cam.tilt}deg) rotateZ(${cam.rot}deg)` }}>
          <svg className="c3-roads" width={FLOOR_W} height={FLOOR_H} viewBox={`0 0 ${FLOOR_W} ${FLOOR_H}`}>
            {(Object.keys(ARM) as Station[]).map((s) => (
              <polyline key={s} points={ARM[s].map((p) => p.join(',')).join(' ')} className="c3-road" />
            ))}
            {(Object.keys(ARM) as Station[]).map((s) => (
              <polyline key={'m' + s} points={ARM[s].map((p) => p.join(',')).join(' ')} className="c3-road-mark" />
            ))}
            <polyline ref={trail} className="c3-trail" style={{ stroke: TONE_VAR[tone] }} />
          </svg>
          {(Object.keys(BUILD) as Station[]).map((s) => (
            <Building key={s} id={s} active={target === s && pb.idx >= 0} tone={tone} failed={failedAt === s} billboard={billboard} />
          ))}
          {fl && (
            <div className="c3-anchor" style={{ transform: `translate3d(${BUILD[fl.station].at[0]}px, ${BUILD[fl.station].at[1]}px, ${BUILD[fl.station].h + 60}px)` }}>
              <div style={{ transform: billboard }}>
                <div key={beat!.key} className="c3-float" style={{ color: TONE_VAR[fl.tone] }}>
                  {fl.text}
                </div>
              </div>
            </div>
          )}
          <div ref={courier} className="c3-anchor c3-courier" style={{ transform: `translate3d(${BUILD.user.at[0]}px, ${BUILD.user.at[1]}px, 0)` }}>
            <div className="c3-shadow" />
            <div style={{ transform: `translateZ(26px) ${billboard}` }}>
              <div className={`c3-coin ${walking ? 'walk' : ''} ${beat?.tone === 'bad' ? 'shake' : ''}`} style={{ '--tone': TONE_VAR[tone] } as CSSProperties}>
                <span>{cargo.glyph}</span>
                {walking && <i className="c3-legs" />}
              </div>
            </div>
          </div>
        </div>
        <div className="c3-hud">
          <Narration beat={beat} index={pb.idx} />
          <div className="row between wrap" style={{ gap: 8 }}>
            <PlayControls pb={pb} total={beats.length} done={!!followed?.done} />
            {followed && (
              <span className="faint mono" style={{ fontSize: 12 }}>
                {followed.from} → {followed.to} · {followed.amountMinor != null ? money(followed.amountMinor) : ''} · kurye: {cargo.label}
              </span>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

function Building({ id, active, tone, failed, billboard }: { id: Station; active: boolean; tone: Tone; failed: boolean; billboard: string }) {
  const b = BUILD[id];
  const style = {
    left: b.at[0] - b.w / 2,
    top: b.at[1] - b.d / 2,
    width: b.w,
    height: b.d,
    '--tone': TONE_VAR[tone],
  } as CSSProperties;
  return (
    <div className={`b3 b3-${id} ${active ? 'on' : ''} ${failed ? 'fail' : ''}`} style={style}>
      <div className="f top" style={{ width: b.w, height: b.d, transform: `translateZ(${b.h}px)` }}>
        {id === 'orch' && <div className="b3-ring" />}
      </div>
      <div className="f s" style={{ width: b.w, height: b.h, top: b.d, transform: 'rotateX(90deg)' }} />
      <div className="f n" style={{ width: b.w, height: b.h, top: 0, transform: 'rotateX(90deg)' }} />
      <div className="f e" style={{ width: b.h, height: b.d, left: b.w, transform: 'rotateY(-90deg)' }} />
      <div className="f w" style={{ width: b.h, height: b.d, left: 0, transform: 'rotateY(-90deg)' }} />
      <div className="c3-label" style={{ transform: `translate3d(${b.w / 2}px, ${b.d / 2}px, ${b.h + 18}px) ${billboard} translate(-50%, -100%)` }}>
        <b>{STATION_TEXT[id].title}</b>
        <span>{STATION_TEXT[id].sub}</span>
      </div>
    </div>
  );
}
