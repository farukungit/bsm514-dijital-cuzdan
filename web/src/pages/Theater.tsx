import { useEffect, useRef, useState } from 'react';
import { call, errorText, getSession } from '../api';
import type { DomainEvent } from '../events';
import { STATUS_TEXT, STEP_SHORT, STEP_TEXT, money, uuid } from '../format';
import { Badge, PageHead, toast, useEvents } from '../components/ui';
import type { FaultConfig } from '../types';

// Sahne: orkestratör (transfer-service) ortada; her saga adımı hedef düğüme giden ve dönen bir parçacıktır.
// Yeşil = ileri adım başarılı, kırmızı = adım başarısız, turuncu = telafi (iade). Olaylar RabbitMQ → audit → SSE ile gelir.

type NodeId = 'gw' | 'orch' | 'fraud' | 'sender' | 'receiver' | 'mq' | 'audit';
const NODES: Record<NodeId, { x: number; y: number; title: string; sub: string }> = {
  gw: { x: 90, y: 200, title: 'API Gateway', sub: 'JWT · hız sınırı' },
  orch: { x: 340, y: 200, title: 'Transfer servisi', sub: 'saga orkestratörü' },
  fraud: { x: 620, y: 60, title: 'fraud-check λ', sub: 'sunucusuz' },
  sender: { x: 620, y: 200, title: 'Cüzdan: gönderen', sub: 'borç · iade' },
  receiver: { x: 620, y: 340, title: 'Cüzdan: alıcı', sub: 'alacak' },
  mq: { x: 880, y: 130, title: 'RabbitMQ', sub: 'outbox → exchange' },
  audit: { x: 880, y: 290, title: 'Audit + SSE', sub: 'olay deposu' },
};
const W = 150;
const H = 54;
const STEP_NODE: Record<string, NodeId> = { FRAUD_CHECK: 'fraud', DEBIT_SENDER: 'sender', CREDIT_RECEIVER: 'receiver', REFUND_SENDER: 'sender', COMPLETE: 'orch' };
const COLORS = { ok: 'var(--accent)', bad: 'var(--bad)', warn: 'var(--warn)', dim: 'var(--muted)' };

interface Particle {
  id: number;
  from: NodeId;
  to: NodeId;
  color: string;
  t0: number;
  dur: number;
  r: number;
}

interface Track {
  id: string;
  from?: string;
  to?: string;
  amountMinor?: number;
  status: string;
  steps: { step: string; status: string; compensation: boolean; attempt: number }[];
  at: number;
  test: boolean;
}

let pid = 0;

export function TheaterPage() {
  const me = getSession()!;
  const [particles, setParticles] = useState<Particle[]>([]);
  const [glow, setGlow] = useState<Partial<Record<NodeId, { cls: string; until: number }>>>({});
  const [now, setNow] = useState(performance.now());
  const [tracks, setTracks] = useState<Track[]>([]);
  const [feed, setFeed] = useState<{ id: string; text: string; tone: string; t: string }[]>([]);
  const [hideTests, setHideTests] = useState(true);
  const [speed, setSpeed] = useState(1);
  const queue = useRef<{ e: DomainEvent; at: number }[]>([]);
  const last = useRef(0);

  // Olaylar aynı milisaniyede gelebilir; sahne okunur kalsın diye kısa aralıklarla sırayla oynatılır.
  useEvents((e) => {
    if (hideTests && e.data.testRunId) return;
    queue.current.push({ e, at: performance.now() });
    if (queue.current.length > 80) queue.current.splice(0, queue.current.length - 80);
  });

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const t = performance.now();
      const gap = 260 / speed;
      if (queue.current.length && t - last.current > gap) {
        last.current = t;
        play(queue.current.shift()!.e, t);
      }
      setNow(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speed]);

  useEffect(() => {
    setParticles((ps) => ps.filter((p) => now - p.t0 < p.dur));
  }, [Math.floor(now / 500)]);

  const fire = (from: NodeId, to: NodeId, color: string, t: number, r = 6) => {
    const dur = 700 / speed;
    setParticles((ps) => [...ps.slice(-60), { id: ++pid, from, to, color, t0: t, dur, r }]);
  };
  const light = (n: NodeId, cls: string, t: number, ms = 900) => setGlow((g) => ({ ...g, [n]: { cls, until: t + ms / speed } }));

  function play(e: DomainEvent, t: number) {
    const d = e.data;
    const tid = e.transferId ?? d.transferId ?? '';
    const amt = typeof d.amountMinor === 'number' ? money(d.amountMinor) : '';
    let line: { text: string; tone: string } | undefined;

    if (e.type === 'transfer.created') {
      fire('gw', 'orch', COLORS.ok, t);
      light('gw', 'hot', t);
      line = { text: `Yeni transfer ${amt}: ${d.fromAccountNo} → ${d.toAccountNo}`, tone: '' };
    } else if (e.type === 'transfer.saga.step' && d.step) {
      const target = STEP_NODE[d.step] ?? 'orch';
      const comp = !!d.compensation;
      if (d.status === 'STARTED') {
        if (target !== 'orch') fire('orch', target, comp ? COLORS.warn : COLORS.ok, t);
        light('orch', 'hot', t, 400);
      } else if (d.status === 'SUCCEEDED') {
        if (target !== 'orch') fire(target, 'orch', comp ? COLORS.warn : COLORS.ok, t);
        light(target, comp ? 'comp' : 'hot', t);
      } else if (d.status === 'FAILED') {
        if (target !== 'orch') fire(target, 'orch', COLORS.bad, t, 7);
        light(target, 'fail', t, 1400);
      }
      if (d.status !== 'STARTED')
        line = {
          text: `${STEP_TEXT[d.step] ?? d.step}${(d.attempt ?? 1) > 1 ? ` (deneme ${d.attempt})` : ''}: ${d.status === 'SUCCEEDED' ? 'başarılı' : 'başarısız'}${d.detail ? ` · ${d.detail}` : ''}`,
          tone: d.status === 'FAILED' ? 'bad' : comp ? 'warn' : 'ok',
        };
    } else if (e.type === 'transfer.completed' || e.type === 'transfer.rolled_back' || e.type === 'transfer.failed') {
      const color = e.type === 'transfer.completed' ? COLORS.ok : e.type === 'transfer.failed' ? COLORS.bad : COLORS.warn;
      fire('orch', 'mq', color, t, 5);
      setTimeout(() => fire('mq', 'audit', color, performance.now(), 5), 350 / speed);
      setTimeout(() => fire('audit', 'gw', color, performance.now(), 5), 700 / speed);
      light('orch', e.type === 'transfer.completed' ? 'hot' : e.type === 'transfer.failed' ? 'fail' : 'comp', t, 1500);
      line = {
        text:
          e.type === 'transfer.completed'
            ? `Tamamlandı: ${amt} ${d.toAccountNo} hesabına geçti`
            : e.type === 'transfer.rolled_back'
              ? `GERİ ALINDI: ${amt} gönderene iade edildi (${d.failureMessage ?? 'alıcı adımı başarısız'})`
              : `Reddedildi: ${d.failureMessage ?? ''}`,
        tone: e.type === 'transfer.completed' ? 'ok' : e.type === 'transfer.failed' ? 'bad' : 'warn',
      };
    } else if (e.type === 'transfer.status.changed') {
      fire('orch', 'mq', COLORS.dim, t, 3);
    }

    if (tid) {
      setTracks((ts) => {
        const cur = ts.find((x) => x.id === tid) ?? {
          id: tid,
          status: 'PENDING',
          steps: [],
          at: Date.now(),
          test: !!d.testRunId,
        };
        const next: Track = { ...cur, from: d.fromAccountNo ?? cur.from, to: d.toAccountNo ?? cur.to, amountMinor: d.amountMinor ?? cur.amountMinor, at: Date.now() };
        if (d.transferStatus) next.status = d.transferStatus;
        if (e.type === 'transfer.completed') next.status = 'COMPLETED';
        if (e.type === 'transfer.rolled_back') next.status = 'ROLLED_BACK';
        if (e.type === 'transfer.failed') next.status = 'FAILED';
        if (e.type === 'transfer.saga.step' && d.step && d.status !== 'STARTED')
          next.steps = [...cur.steps, { step: d.step, status: d.status!, compensation: !!d.compensation, attempt: d.attempt ?? 1 }];
        return [next, ...ts.filter((x) => x.id !== tid)].slice(0, 8);
      });
    }
    if (line) {
      const l = line;
      setFeed((f) => [{ id: e.eventId + l.text, ...l, t: new Date(e.occurredAt).toLocaleTimeString('tr-TR') }, ...f].slice(0, 40));
    }
  }

  return (
    <>
      <PageHead
        title="Saga Tiyatrosu"
        sub={me.role === 'ADMIN' ? 'Sistemdeki tüm transferlerin saga adımları canlı oynatılır.' : 'Taraf olduğunuz transferlerin saga adımları canlı oynatılır.'}
      >
        <div className="seg">
          {[0.5, 1, 2].map((s) => (
            <button key={s} className={speed === s ? 'on' : ''} onClick={() => setSpeed(s)}>
              {s}×
            </button>
          ))}
        </div>
        {me.role === 'ADMIN' && (
          <label className="row muted" style={{ fontSize: 13 }}>
            <input type="checkbox" checked={hideTests} onChange={(e) => setHideTests(e.target.checked)} /> bütünlük testi transferlerini gizle
          </label>
        )}
      </PageHead>

      <div className="card" style={{ padding: 10 }}>
        <svg className="stage" viewBox="0 0 1000 410">
          <defs>
            <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="4" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>
          <text className="lane-label" x="20" y="24">
            eşzamanlı (HTTP)
          </text>
          <text className="lane-label" x="830" y="24">
            asenkron (AMQP)
          </text>
          {(
            [
              ['gw', 'orch', ''],
              ['orch', 'fraud', ''],
              ['orch', 'sender', ''],
              ['orch', 'receiver', ''],
              ['orch', 'mq', 'async'],
              ['mq', 'audit', 'async'],
              ['audit', 'gw', 'async'],
            ] as [NodeId, NodeId, string][]
          ).map(([a, b, c]) => (
            <path key={a + b} className={`link ${c}`} d={curve(a, b)} />
          ))}
          {(Object.keys(NODES) as NodeId[]).map((id) => {
            const n = NODES[id];
            const g = glow[id];
            const cls = g && g.until > now ? g.cls : '';
            return (
              <g key={id} className={`node up ${cls}`} transform={`translate(${n.x - W / 2},${n.y - H / 2})`}>
                <rect width={W} height={H} rx="12" />
                <text x={W / 2} y="23" textAnchor="middle">
                  {n.title}
                </text>
                <text className="sub" x={W / 2} y="40" textAnchor="middle">
                  {n.sub}
                </text>
              </g>
            );
          })}
          {particles.map((p) => {
            const k = Math.min(1, (now - p.t0) / p.dur);
            if (k >= 1) return null;
            const [x, y] = along(p.from, p.to, ease(k));
            return <circle key={p.id} cx={x} cy={y} r={p.r} fill={p.color} filter="url(#glow)" opacity={k > 0.85 ? (1 - k) / 0.15 : 1} />;
          })}
        </svg>
        <div className="row wrap muted" style={{ gap: 18, fontSize: 12, padding: '0 10px 6px' }}>
          <Legend c={COLORS.ok} t="ileri adım" />
          <Legend c={COLORS.bad} t="adım başarısız" />
          <Legend c={COLORS.warn} t="telafi (iade) / geri alındı" />
          <Legend c={COLORS.dim} t="durum olayı" />
        </div>
      </div>

      <div className="grid g2" style={{ marginTop: 16 }}>
        <div className="card">
          <h3>Sahnedeki transferler</h3>
          {tracks.length === 0 ? (
            <div className="empty">Henüz olay yok. Aşağıdaki senaryolardan birini başlatın ya da başka sekmeden transfer yapın.</div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {tracks.map((t) => (
                <div key={t.id} className={`feed-item ${t.status === 'ROLLED_BACK' ? 'warn' : t.status === 'FAILED' ? 'bad' : t.status === 'COMPLETED' ? 'ok' : ''}`} style={{ gridTemplateColumns: '1fr auto' }}>
                  <div>
                    <div className="row" style={{ gap: 8 }}>
                      <span className="mono">
                        {t.from ?? '?'} → {t.to ?? '?'}
                      </span>
                      {t.amountMinor !== undefined && <b className="num">{money(t.amountMinor)}</b>}
                    </div>
                    <div className="steps" style={{ marginTop: 6 }}>
                      {t.steps.map((s, i) => (
                        <span key={i} className={`chip ${s.compensation ? 'comp' : s.status}${t.status === 'ROLLED_BACK' && s.step === 'DEBIT_SENDER' && s.status === 'SUCCEEDED' ? ' undone' : ''}`}>
                          {STEP_SHORT[s.step] ?? s.step}
                          {s.attempt > 1 ? `×${s.attempt}` : ''}
                          {s.status === 'FAILED' ? ' ✗' : ''}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    {['COMPLETED', 'ROLLED_BACK', 'FAILED', 'COMPENSATING'].includes(t.status) ? <Badge status={t.status} /> : <span className="badge live">{STATUS_TEXT[t.status] ?? t.status}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="card">
          <h3>Olay akışı</h3>
          <div className="feed">
            {feed.length === 0 && <div className="empty">SSE akışı dinleniyor…</div>}
            {feed.map((f) => (
              <div key={f.id} className={`feed-item ${f.tone}`}>
                <span className="mono faint">{f.t}</span>
                <span>{f.text}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <Scenarios />
    </>
  );
}

function Legend({ c, t }: { c: string; t: string }) {
  return (
    <span className="row" style={{ gap: 6 }}>
      <span style={{ width: 9, height: 9, borderRadius: 9, background: c, boxShadow: `0 0 8px ${c}` }} />
      {t}
    </span>
  );
}

function center(id: NodeId): [number, number] {
  return [NODES[id].x, NODES[id].y];
}
function anchor(a: NodeId, b: NodeId): [[number, number], [number, number]] {
  const [ax, ay] = center(a);
  const [bx, by] = center(b);
  const sx = Math.sign(bx - ax);
  if (sx === 0) return [[ax, ay + (Math.sign(by - ay) * H) / 2], [bx, by - (Math.sign(by - ay) * H) / 2]];
  return [[ax + (sx * W) / 2, ay], [bx - (sx * W) / 2, by]];
}
function curve(a: NodeId, b: NodeId): string {
  const [[x1, y1], [x2, y2]] = anchor(a, b);
  if (a === 'audit' && b === 'gw') return `M${NODES.audit.x},${NODES.audit.y + H / 2} C${NODES.audit.x},405 ${NODES.gw.x},405 ${NODES.gw.x},${NODES.gw.y + H / 2}`;
  const mx = (x1 + x2) / 2;
  return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
}
function along(a: NodeId, b: NodeId, k: number): [number, number] {
  if (a === 'audit' && b === 'gw') {
    const p0 = [NODES.audit.x, NODES.audit.y + H / 2], p1 = [NODES.audit.x, 405], p2 = [NODES.gw.x, 405], p3 = [NODES.gw.x, NODES.gw.y + H / 2];
    return bez(p0, p1, p2, p3, k);
  }
  const [[x1, y1], [x2, y2]] = anchor(a, b);
  const mx = (x1 + x2) / 2;
  return bez([x1, y1], [mx, y1], [mx, y2], [x2, y2], k);
}
function bez(p0: number[], p1: number[], p2: number[], p3: number[], t: number): [number, number] {
  const u = 1 - t;
  const f = (i: number) => u * u * u * p0[i] + 3 * u * u * t * p1[i] + 3 * u * t * t * p2[i] + t * t * t * p3[i];
  return [f(0), f(1)];
}
const ease = (k: number) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);

/** Tanıtım senaryoları: aynı tarayıcıdan tek tıkla mutlu yol, telafi ve red. ADMIN ayrıca sonraki transferde adım bozabilir. */
function Scenarios() {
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
      toast(step === 'NONE' ? 'ok' : 'warn', step === 'NONE' ? 'Hata enjeksiyonu kapalı' : `${STEP_TEXT[step]} adımı ${mode === 'ONCE' ? 'sonraki transferde bir kez' : 'her transferde'} bozulacak`);
    } catch (e) {
      toast('bad', 'Ayar yapılamadı', errorText(e));
    }
  };
  return (
    <div className="grid g2" style={{ marginTop: 16 }}>
      {me.role === 'USER' && (
        <div className="card">
          <h3>Senaryolar</h3>
          <div className="stack">
            <ScenarioRow title="Mutlu yol" desc={`${peer} hesabına ₺12,50`} busy={busy === 'a'} onClick={() => send('a', peer, 1250, 'Tiyatro: mutlu yol')} />
            <ScenarioRow title="Telafi (geri alma)" desc="Kapalı hesaba (CZ10000004) ₺7 · borç yapılır, alacak reddedilir, iade edilir" busy={busy === 'b'} onClick={() => send('b', 'CZ10000004', 700, 'Tiyatro: telafi')} />
            <ScenarioRow title="Dolandırıcılık reddi" desc="₺25.000 · tek işlem sınırı aşılır, para hiç hareket etmez" busy={busy === 'c'} onClick={() => send('c', peer, 2_500_000, 'Tiyatro: limit')} />
          </div>
        </div>
      )}
      {me.role === 'ADMIN' && (
        <div className="card">
          <h3>Sonraki transferi boz</h3>
          <div className="stack">
            <div className="muted" style={{ fontSize: 13 }}>
              Ayarı yapın, sonra başka sekmede kullanıcı olarak transfer başlatın. Geçici hata tekrar denenir; kalıcı hata alacak adımındaysa telafi devreye girer.
            </div>
            <div className="row wrap">
              <button className="btn sm" onClick={() => fault('CREDIT_RECEIVER', 'ONCE')}>
                Alacak · bir kez
              </button>
              <button className="btn sm danger" onClick={() => fault('CREDIT_RECEIVER', 'ALWAYS')}>
                Alacak · her zaman
              </button>
              <button className="btn sm" onClick={() => fault('DEBIT_SENDER', 'ALWAYS')}>
                Borç · her zaman
              </button>
              <button className="btn sm" onClick={() => fault('FRAUD_CHECK', 'ONCE')}>
                Fraud · bir kez
              </button>
              <button className="btn sm primary" onClick={() => fault('NONE', 'ONCE')}>
                Kapat
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ScenarioRow({ title, desc, busy, onClick }: { title: string; desc: string; busy: boolean; onClick: () => void }) {
  return (
    <div className="row between">
      <div>
        <div style={{ fontWeight: 600 }}>{title}</div>
        <div className="muted" style={{ fontSize: 12.5 }}>
          {desc}
        </div>
      </div>
      <button className="btn sm" disabled={busy} onClick={onClick}>
        {busy ? '…' : 'Oynat ▸'}
      </button>
    </div>
  );
}
