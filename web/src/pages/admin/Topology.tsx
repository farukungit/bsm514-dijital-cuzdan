import { useEffect, useState } from 'react';
import { get } from '../../api';
import { money } from '../../format';
import type { ServiceHealth } from '../../types';
import { ErrorLine, PageHead, useEvents, useLoad } from '../../components/ui';

// Canlı topoloji: gateway'in /api/v1/admin/system/health yanıtından çizilir (3 sn'de bir).
// Servis düşerse düğüm ve bağlantıları kırmızıya döner; veritabanı/RabbitMQ durumu servislerin kendi hazır olma denetiminden okunur.

interface N {
  id: string;
  x: number;
  y: number;
  title: string;
  kind: 'svc' | 'db' | 'mq' | 'fn' | 'edge';
}
const NODES: N[] = [
  { id: 'web', x: 70, y: 230, title: 'Web arayüzü', kind: 'edge' },
  { id: 'gateway', x: 250, y: 230, title: 'gateway', kind: 'svc' },
  { id: 'auth-service', x: 470, y: 70, title: 'auth-service', kind: 'svc' },
  { id: 'transfer-service', x: 470, y: 230, title: 'transfer-service', kind: 'svc' },
  { id: 'wallet-service', x: 470, y: 390, title: 'wallet-service', kind: 'svc' },
  { id: 'audit-service', x: 470, y: 530, title: 'audit-service', kind: 'svc' },
  { id: 'fraud-check', x: 720, y: 140, title: 'fraud-check λ', kind: 'fn' },
  { id: 'rabbitmq', x: 720, y: 460, title: 'RabbitMQ', kind: 'mq' },
  { id: 'db:auth-service', x: 900, y: 70, title: 'auth-db', kind: 'db' },
  { id: 'db:transfer-service', x: 900, y: 250, title: 'transfer-db', kind: 'db' },
  { id: 'db:wallet-service', x: 900, y: 360, title: 'wallet-db', kind: 'db' },
  { id: 'db:audit-service', x: 900, y: 560, title: 'audit-db', kind: 'db' },
];
const LINKS: [string, string, 'sync' | 'async' | 'db'][] = [
  ['web', 'gateway', 'sync'],
  ['gateway', 'auth-service', 'sync'],
  ['gateway', 'transfer-service', 'sync'],
  ['gateway', 'wallet-service', 'sync'],
  ['gateway', 'audit-service', 'sync'],
  ['transfer-service', 'fraud-check', 'sync'],
  ['transfer-service', 'wallet-service', 'sync'],
  ['auth-service', 'rabbitmq', 'async'],
  ['transfer-service', 'rabbitmq', 'async'],
  ['wallet-service', 'rabbitmq', 'async'],
  ['rabbitmq', 'audit-service', 'async'],
  ['auth-service', 'db:auth-service', 'db'],
  ['transfer-service', 'db:transfer-service', 'db'],
  ['wallet-service', 'db:wallet-service', 'db'],
  ['audit-service', 'db:audit-service', 'db'],
];
const W = 150;
const H = 50;

export function TopologyPage() {
  const health = useLoad((s) => get<{ checkedAt: string; services: ServiceHealth[] }>('/v1/admin/system/health', s), [], 3000);
  const stats = useLoad((s) => get<{ completed: number; rolledBack: number; failed: number; volumeMinor: number; events: number; logs: number }>('/v1/admin/stats', s), [], 5000);
  const [pulse, setPulse] = useState<Record<string, number>>({});
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 400);
    return () => clearInterval(t);
  }, []);

  useEvents((e) => {
    const d = e.data;
    const hit = (k: string) => setPulse((p) => ({ ...p, [k]: Date.now() }));
    hit('rabbitmq>audit-service');
    hit('transfer-service>rabbitmq');
    if (e.type === 'transfer.saga.step') {
      if (d.step === 'FRAUD_CHECK') hit('transfer-service>fraud-check');
      if (d.step === 'DEBIT_SENDER' || d.step === 'CREDIT_RECEIVER' || d.step === 'REFUND_SENDER') hit('transfer-service>wallet-service');
    }
  });

  const byName = new Map(health.data?.services.map((s) => [s.name, s]));
  const status = (id: string): 'up' | 'down' | 'unknown' => {
    if (id === 'web') return 'up';
    if (id.startsWith('db:')) {
      const s = byName.get(id.slice(3));
      return s?.checks?.database === 'up' ? 'up' : s ? 'down' : 'unknown';
    }
    if (id === 'rabbitmq') {
      const v = [...byName.values()].map((s) => s.checks?.rabbitmq).filter(Boolean);
      return v.length ? (v.every((x) => x === 'up') ? 'up' : 'down') : 'unknown';
    }
    const s = byName.get(id);
    return s ? s.status : 'unknown';
  };
  const pos = new Map(NODES.map((n) => [n.id, n]));
  const down = health.data?.services.filter((s) => s.status === 'down') ?? [];

  return (
    <>
      <PageHead title="Canlı topoloji" sub="Servis sağlığı 3 sn'de bir gateway üzerinden yoklanır; trafik olaylarla canlı akar.">
        {health.data && (
          <span className={`badge ${down.length ? 'bad' : 'ok'}`}>{down.length ? `${down.length} servis düştü` : 'tüm servisler ayakta'}</span>
        )}
      </PageHead>
      <ErrorLine error={health.error} />
      <div className="grid g4" style={{ marginBottom: 16 }}>
        <Stat v={stats.data?.completed} l="tamamlanan transfer" />
        <Stat v={stats.data?.rolledBack} l="telafiyle geri alınan" tone="var(--warn)" />
        <Stat v={stats.data?.failed} l="reddedilen" tone="var(--bad)" />
        <Stat v={stats.data ? money(stats.data.volumeMinor) : undefined} l="toplam hacim" />
      </div>
      <div className="card" style={{ padding: 10 }}>
        <svg className="stage" viewBox="0 0 1000 610">
          <text className="lane-label" x="20" y="24">
            istemci
          </text>
          <text className="lane-label" x="400" y="24">
            servisler (her biri kendi veritabanı)
          </text>
          <text className="lane-label" x="850" y="24">
            veri
          </text>
          {LINKS.map(([a, b, kind]) => {
            const A = pos.get(a)!;
            const B = pos.get(b)!;
            const ok = status(a) === 'up' && status(b) === 'up';
            const hot = Date.now() - (pulse[`${a}>${b}`] ?? 0) < 900;
            const d = path(A, B);
            return (
              <g key={a + b}>
                <path className={`link ${ok ? 'up' : 'down'} ${kind === 'async' ? 'async' : ''}`} d={d} style={kind === 'db' ? { opacity: 0.5 } : undefined} />
                {hot && <path d={d} fill="none" stroke="var(--accent)" strokeWidth="3" opacity="0.8" style={{ filter: 'drop-shadow(0 0 6px var(--accent))' }} />}
              </g>
            );
          })}
          {NODES.map((n) => {
            const st = status(n.id);
            const h = byName.get(n.id);
            return (
              <g key={n.id} className={`node ${st}`} transform={`translate(${n.x - W / 2},${n.y - H / 2})`}>
                <rect width={W} height={H} rx={n.kind === 'db' ? 22 : n.kind === 'fn' ? 6 : 12} />
                <circle cx="16" cy={H / 2} r="4.5" fill={st === 'up' ? 'var(--accent)' : st === 'down' ? 'var(--bad)' : 'var(--faint)'} />
                <text x="30" y="22">
                  {n.title}
                </text>
                <text className="sub" x="30" y="38">
                  {st === 'down' ? 'ERİŞİLEMİYOR' : h ? `${h.latencyMs} ms` : n.kind === 'db' ? 'PostgreSQL 16' : n.kind === 'mq' ? 'AMQP 0-9-1' : n.kind === 'edge' ? 'nginx · :3000' : ''}
                </text>
              </g>
            );
          })}
        </svg>
        <div className="row wrap muted" style={{ gap: 18, fontSize: 12, padding: '0 10px 6px' }}>
          <span>— — eşzamanlı HTTP</span>
          <span>· · · asenkron (AMQP)</span>
          <span>son yoklama: {health.data ? new Date(health.data.checkedAt).toLocaleTimeString('tr-TR') : '—'}</span>
        </div>
      </div>
      {down.length > 0 && (
        <div className="card" style={{ marginTop: 16 }}>
          <h3>Düşen servisler</h3>
          {down.map((s) => (
            <div key={s.name} className="error-banner" style={{ marginBottom: 8 }}>
              <b>{s.name}</b> · {Object.entries(s.checks ?? {}).map(([k, v]) => `${k}: ${v}`).join(', ')}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function path(a: N, b: N): string {
  const x1 = a.x + (b.x > a.x ? W / 2 : b.x < a.x ? -W / 2 : 0);
  const x2 = b.x + (b.x > a.x ? -W / 2 : b.x < a.x ? W / 2 : 0);
  if (a.x === b.x) {
    const y1 = a.y + (b.y > a.y ? H / 2 : -H / 2);
    const y2 = b.y + (b.y > a.y ? -H / 2 : H / 2);
    return `M${a.x},${y1} L${b.x},${y2}`;
  }
  const mx = (x1 + x2) / 2;
  return `M${x1},${a.y} C${mx},${a.y} ${mx},${b.y} ${x2},${b.y}`;
}

function Stat({ v, l, tone }: { v?: number | string; l: string; tone?: string }) {
  return (
    <div className="card">
      <div className="stat-v" style={{ color: tone }}>
        {v === undefined ? '—' : typeof v === 'number' ? v.toLocaleString('tr-TR') : v}
      </div>
      <div className="stat-l">{l}</div>
    </div>
  );
}
