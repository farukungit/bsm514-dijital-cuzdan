import { useState } from 'react';
import { get } from '../../api';
import type { LogEntry, Page } from '../../types';
import { Copy, ErrorLine, PageHead, Spinner, useLoad } from '../../components/ui';

// Merkezi loglar: her servis JSON logunu RabbitMQ üzerinden audit-service'e gönderir.
// Aynı korelasyon kimliği gateway → transfer → wallet → audit boyunca taşınır; iz görünümü bunu zaman çizelgesine dizer.

const SERVICES = ['', 'gateway', 'auth-service', 'wallet-service', 'transfer-service', 'audit-service'];
const LEVELS = ['', 'info', 'warn', 'error'];
const SVC_COLOR: Record<string, string> = {
  gateway: '#2ee6a8',
  'auth-service': '#9aa7ff',
  'wallet-service': '#ffd166',
  'transfer-service': '#ff9f80',
  'audit-service': '#7fd4ff',
  'fraud-check': '#d59cff',
};

interface Trace {
  correlationId: string;
  services: string[];
  logs: LogEntry[];
  events?: { eventId: string; type: string; source: string; occurredAt: string }[];
}

export function TracePage() {
  const [svc, setSvc] = useState('');
  const [lvl, setLvl] = useState('');
  const [cid, setCid] = useState('');
  const [traceId, setTraceId] = useState<string>();
  const logs = useLoad((s) => get<Page<LogEntry>>(`/v1/admin/logs?limit=80${svc ? `&service=${svc}` : ''}${lvl ? `&level=${lvl}` : ''}`, s), [svc, lvl], 4000);

  return (
    <>
      <PageHead title="Loglar ve iz" sub="Tüm servislerin JSON logları tek yerde. Bir korelasyon kimliğine tıklayınca isteğin servisler arası yolculuğu açılır." />
      <div className="card" style={{ marginBottom: 16 }}>
        <form
          className="row wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (cid.trim()) setTraceId(cid.trim());
          }}
        >
          <input className="input mono" style={{ flex: 1, minWidth: 280 }} placeholder="korelasyon kimliği (x-correlation-id)" value={cid} onChange={(e) => setCid(e.target.value)} />
          <button className="btn primary">İzi getir</button>
        </form>
      </div>
      {traceId && <TraceView id={traceId} onClose={() => setTraceId(undefined)} />}
      <div className="card">
        <h3>
          Son loglar
          <span className="row">
            <select className="input" style={{ width: 170, padding: '5px 8px' }} value={svc} onChange={(e) => setSvc(e.target.value)}>
              {SERVICES.map((s) => (
                <option key={s} value={s}>
                  {s || 'tüm servisler'}
                </option>
              ))}
            </select>
            <select className="input" style={{ width: 120, padding: '5px 8px' }} value={lvl} onChange={(e) => setLvl(e.target.value)}>
              {LEVELS.map((s) => (
                <option key={s} value={s}>
                  {s || 'tüm seviyeler'}
                </option>
              ))}
            </select>
          </span>
        </h3>
        <ErrorLine error={logs.error} />
        <div className="timeline">
          {logs.data?.items.map((l) => (
            <LogRow
              key={l.id}
              l={l}
              onTrace={(id) => {
                setCid(id);
                setTraceId(id);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            />
          ))}
        </div>
      </div>
    </>
  );
}

function LogRow({ l, onTrace, t0 }: { l: LogEntry; onTrace?: (id: string) => void; t0?: number }) {
  const [open, setOpen] = useState(false);
  const c = SVC_COLOR[l.service] ?? '#8a93a6';
  return (
    <div>
      <div className="tl-row" style={{ cursor: 'pointer' }} onClick={() => setOpen(!open)}>
        <span className="mono faint">{t0 !== undefined ? `+${new Date(l.time).getTime() - t0} ms` : new Date(l.time).toLocaleTimeString('tr-TR')}</span>
        <span>
          <span className="svc" style={{ color: c, borderColor: c + '55' }}>
            {l.service}
          </span>
        </span>
        <span>
          {l.level !== 'info' && <span className={`badge plain ${l.level === 'error' ? 'bad' : 'warn'}`} style={{ marginRight: 6 }}>{l.level}</span>}
          {l.msg}
          {typeof l.data.url === 'string' && <span className="faint mono"> {String(l.data.method ?? '')} {l.data.url} → {String(l.data.statusCode ?? '')}</span>}
          {onTrace && l.correlationId && (
            <a
              className="mono"
              style={{ fontSize: 11, marginLeft: 8 }}
              onClick={(e) => {
                e.stopPropagation();
                onTrace(l.correlationId!);
              }}
            >
              iz:{l.correlationId.slice(0, 8)}
            </a>
          )}
        </span>
      </div>
      {open && <pre className="json" style={{ margin: '2px 8px 8px 230px' }}>{JSON.stringify(l, null, 2)}</pre>}
    </div>
  );
}

function TraceView({ id, onClose }: { id: string; onClose: () => void }) {
  const tr = useLoad((s) => get<Trace>(`/v1/admin/traces/${encodeURIComponent(id)}`, s), [id]);
  const logs = [...(tr.data?.logs ?? [])].sort((a, b) => a.time.localeCompare(b.time) || a.id - b.id);
  const t0 = logs.length ? new Date(logs[0].time).getTime() : 0;
  const span = logs.length ? new Date(logs[logs.length - 1].time).getTime() - t0 : 0;
  return (
    <div className="card" style={{ marginBottom: 16, borderColor: 'var(--accent-glow)' }}>
      <h3>
        <span>
          İz <span className="mono" style={{ textTransform: 'none', letterSpacing: 0, color: 'var(--text)' }}>{id}</span> <Copy text={id} />
        </span>
        <button className="btn sm ghost" onClick={onClose}>
          kapat ✕
        </button>
      </h3>
      <ErrorLine error={tr.error} />
      {tr.loading && !tr.data && <Spinner />}
      {tr.data && (
        <>
          <div className="row wrap" style={{ marginBottom: 10 }}>
            {tr.data.services.map((s) => (
              <span key={s} className="svc" style={{ color: SVC_COLOR[s], borderColor: (SVC_COLOR[s] ?? '#888') + '55' }}>
                {s}
              </span>
            ))}
            <span className="muted">
              · {logs.length} log · {span} ms
            </span>
          </div>
          <div className="timeline">
            {logs.map((l) => (
              <LogRow key={l.id} l={l} t0={t0} />
            ))}
          </div>
          {!logs.length && <div className="empty">Bu kimlikle log yok (loglar 24 saat saklanır).</div>}
        </>
      )}
    </div>
  );
}
