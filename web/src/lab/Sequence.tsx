import { useEffect, useMemo, useRef } from 'react';
import { money } from '../format';
import { PageHead, toast } from '../components/ui';
import { Narration, PlayControls, ScenarioBar, STATION_TEXT, TONE_VAR, useFollow, usePlayback, type Beat, type Station, type Tone } from './flow';

// Deneme C: canlı olaylardan kendini çizen UML sıralama (sequence) diyagramı. Raporda/sunumda kullanılabilsin diye
// SVG olarak indirilebilir ya da Mermaid metni olarak kopyalanabilir.

const LANES: Station[] = ['user', 'gw', 'orch', 'fraud', 'sender', 'receiver', 'bus'];
const LANE_W = 136;
const LEFT = 70;
const TOP = 62;
const ROW = 38;
const lx = (s: Station) => LEFT + LANES.indexOf(s) * LANE_W + LANE_W / 2;

interface Msg {
  from: Station;
  to: Station;
  text: string;
  tone: Tone;
  reply?: boolean;
  fail?: boolean;
  beat: number;
  at: number;
}

const STEP_CALL: Record<string, string> = {
  FRAUD_CHECK: 'invoke(kurallar)',
  DEBIT_SENDER: 'POST /internal/debit',
  CREDIT_RECEIVER: 'POST /internal/credit',
  REFUND_SENDER: 'POST /internal/refund',
};

function messagesOf(beats: Beat[], amount?: number): Msg[] {
  const out: Msg[] = [];
  const amt = amount != null ? money(amount) : '';
  beats.forEach((b, i) => {
    const m = (x: Omit<Msg, 'beat' | 'at'>) => out.push({ ...x, beat: i, at: b.at });
    if (b.type === 'transfer.created') {
      m({ from: 'user', to: 'gw', text: `POST /v2/transfers ${amt}`, tone: 'run' });
      m({ from: 'gw', to: 'orch', text: 'JWT ✓ · Idempotency-Key', tone: 'run' });
      m({ from: 'orch', to: 'user', text: '202 PENDING', tone: 'run', reply: true });
      return;
    }
    if (b.type === 'transfer.saga.step') {
      if (b.step === 'COMPLETE') {
        if (b.status !== 'STARTED') m({ from: 'orch', to: 'orch', text: 'durum = COMPLETED', tone: b.tone });
        return;
      }
      const target = b.station;
      const n = b.attempt > 1 ? ` #${b.attempt}` : '';
      if (b.status === 'STARTED') m({ from: 'orch', to: target, text: (STEP_CALL[b.step ?? ''] ?? b.step ?? '') + n, tone: b.compensation ? 'warn' : 'run' });
      else if (b.status === 'SUCCEEDED') m({ from: target, to: 'orch', text: b.compensation ? 'iade ✓' : 'ok', tone: b.tone, reply: true });
      else m({ from: target, to: 'orch', text: `✕ ${b.detail ?? 'hata'}`.slice(0, 44), tone: 'bad', reply: true, fail: true });
      return;
    }
    m({ from: 'orch', to: 'bus', text: `${b.type} (outbox)`, tone: b.tone });
    m({ from: 'bus', to: 'user', text: 'SSE push', tone: b.tone, reply: true });
  });
  return out;
}

function mermaid(msgs: Msg[]): string {
  const id: Record<Station, string> = { user: 'U', gw: 'GW', orch: 'TR', fraud: 'FR', sender: 'WS', receiver: 'WR', bus: 'MQ' };
  const lines = ['sequenceDiagram', ...LANES.map((s) => `  participant ${id[s]} as ${STATION_TEXT[s].title}`)];
  for (const x of msgs) lines.push(`  ${id[x.from]}${x.reply ? '-->>' : '->>'}${id[x.to]}: ${x.text.replace(/[:;#]/g, ' ')}`);
  return lines.join('\n');
}

export function SequencePage() {
  const { followed, beats } = useFollow();
  const pb = usePlayback(beats.length, followed?.id, 1200);
  const beat = pb.idx >= 0 ? beats[pb.idx] : undefined;
  const seen = useMemo(() => beats.slice(0, pb.idx + 1), [beats, pb.idx]);
  const msgs = useMemo(() => messagesOf(seen, followed?.amountMinor), [seen, followed?.amountMinor]);
  const svgRef = useRef<SVGSVGElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const width = LEFT + LANES.length * LANE_W + 10;
  const height = TOP + Math.max(msgs.length, 6) * ROW + 40;
  const t0 = beats[0]?.at ?? 0;

  useEffect(() => {
    const el = box.current;
    if (el && el.scrollHeight > el.clientHeight + 4) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [msgs.length]);

  // Aktivasyon çubukları: bir adımın STARTED'ından bitişine kadar hedef yaşam çizgisinde dikdörtgen
  const acts: { lane: Station; y1: number; y2: number; tone: Tone }[] = [];
  msgs.forEach((x, i) => {
    if (x.reply || x.from !== 'orch' || x.to === 'orch' || x.to === 'bus' || x.to === 'user') return;
    const j = msgs.findIndex((y, k) => k > i && y.reply && y.from === x.to && y.to === 'orch');
    acts.push({ lane: x.to, y1: TOP + i * ROW + 20, y2: TOP + (j < 0 ? msgs.length : j) * ROW + 20, tone: j < 0 ? x.tone : msgs[j].tone });
  });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(mermaid(msgs));
      toast('ok', 'Mermaid metni kopyalandı');
    } catch {
      toast('bad', 'Pano erişimi yok');
    }
  };
  const download = () => {
    const el = svgRef.current;
    if (!el) return;
    const css = getComputedStyle(document.documentElement);
    let src = new XMLSerializer().serializeToString(el);
    for (const v of ['--accent', '--bad', '--warn', '--text', '--muted', '--faint', '--line', '--line-2', '--panel', '--panel-2', '--bg']) src = src.split(`var(${v})`).join(css.getPropertyValue(v).trim() || '#888');
    const url = URL.createObjectURL(new Blob([src], { type: 'image/svg+xml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `saga-${followed?.id.slice(0, 8) ?? 'akis'}.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <>
      <PageHead title="Canlı sıralama diyagramı" sub="Deneme C · Gerçek olaylardan kendini çizen UML sequence diyagramı. Sol sütunda transferin başından itibaren geçen süre (ms) var.">
        <button className="btn sm" onClick={copy} disabled={!msgs.length}>
          Mermaid kopyala
        </button>
        <button className="btn sm" onClick={download} disabled={!msgs.length}>
          SVG indir
        </button>
      </PageHead>
      <ScenarioBar />
      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <div ref={box} className="sq-box">
          <svg ref={svgRef} xmlns="http://www.w3.org/2000/svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="sq-svg" fontFamily="Inter, system-ui, sans-serif">
            <defs>
              {(['run', 'ok', 'bad', 'warn'] as Tone[]).map((t) => (
                <marker key={t} id={`sq-ar-${t}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0 0 L10 5 L0 10 z" fill={TONE_VAR[t]} />
                </marker>
              ))}
            </defs>
            {LANES.map((s) => (
              <g key={s}>
                <line x1={lx(s)} x2={lx(s)} y1={TOP - 8} y2={height - 10} stroke="var(--line-2)" strokeDasharray="4 5" />
                <rect x={lx(s) - 60} y={10} width={120} height={38} rx={9} fill="var(--panel-2)" stroke={beat?.station === s ? TONE_VAR[beat.tone] : 'var(--line-2)'} strokeWidth={beat?.station === s ? 2 : 1} />
                <text x={lx(s)} y={27} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--text)">
                  {STATION_TEXT[s].title}
                </text>
                <text x={lx(s)} y={41} textAnchor="middle" fontSize="10" fill="var(--muted)">
                  {STATION_TEXT[s].sub}
                </text>
              </g>
            ))}
            {acts.map((a, i) => (
              <rect key={i} x={lx(a.lane) - 5} y={a.y1} width={10} height={Math.max(a.y2 - a.y1, 8)} rx={2} fill={TONE_VAR[a.tone]} opacity={0.35} />
            ))}
            {msgs.map((x, i) => {
              const y = TOP + i * ROW + 20;
              const x1 = lx(x.from);
              const x2 = lx(x.to);
              const cur = x.beat === pb.idx;
              const color = TONE_VAR[x.tone];
              const prevAt = i > 0 && msgs[i - 1].beat === x.beat;
              return (
                <g key={i} className={`sq-msg ${cur ? 'cur' : ''}`}>
                  {!prevAt && (
                    <text x={8} y={y + 4} fontSize="10.5" fill="var(--faint)" fontFamily="ui-monospace, monospace">
                      +{x.at - t0}
                    </text>
                  )}
                  {x1 === x2 ? (
                    <path d={`M${x1} ${y - 8} h36 v16 h-34`} fill="none" stroke={color} strokeWidth="1.6" markerEnd={`url(#sq-ar-${x.tone})`} className="sq-line" pathLength={1} />
                  ) : (
                    <line x1={x1} y1={y} x2={x2 + (x2 > x1 ? -6 : 6)} y2={y} stroke={color} strokeWidth="1.6" strokeDasharray={x.reply ? '5 4' : undefined} markerEnd={`url(#sq-ar-${x.tone})`} className={x.reply ? 'sq-reply' : 'sq-line'} pathLength={1} />
                  )}
                  <text x={x1 === x2 ? x1 + 44 : (x1 + x2) / 2} y={y - 6} textAnchor={x1 === x2 ? 'start' : 'middle'} fontSize="11.5" fill={x.fail ? 'var(--bad)' : 'var(--text)'} className="sq-text">
                    {x.text}
                  </text>
                  {x.fail && (
                    <text x={x1} y={y + 4} textAnchor="middle" fontSize="14" fontWeight="700" fill="var(--bad)">
                      ✕
                    </text>
                  )}
                </g>
              );
            })}
            {!msgs.length && (
              <text x={width / 2} y={TOP + 90} textAnchor="middle" fill="var(--muted)" fontSize="13">
                Bir senaryo başlatın; diyagram olaylar geldikçe çizilecek.
              </text>
            )}
          </svg>
        </div>
        <div style={{ padding: 14, borderTop: '1px solid var(--line)' }}>
          <Narration beat={beat} index={pb.idx} />
          <div style={{ marginTop: 10 }}>
            <PlayControls pb={pb} total={beats.length} done={!!followed?.done} />
          </div>
        </div>
      </div>
    </>
  );
}
