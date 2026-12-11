import { useEffect, useState, type ReactNode } from 'react';
import { API_BASE, getSession, onSession, setSession, type Session } from './api';
import { onStreamState, startStream, stopStream, subscribe, type StreamState } from './events';
import { money } from './format';
import { Toasts, toast } from './components/ui';
import { AuthPage } from './pages/Auth';
import { WalletPage } from './pages/Wallet';
import { TheaterPage } from './pages/Theater';
import { TopologyPage } from './pages/admin/Topology';
import { AdminTransfersPage } from './pages/admin/Transfers';
import { FaultPage } from './pages/admin/Fault';
import { IntegrityPage } from './pages/admin/Integrity';
import { LedgerPage } from './pages/admin/Ledger';
import { AccountsPage } from './pages/admin/Accounts';
import { TracePage } from './pages/admin/Trace';

interface Route {
  path: string;
  label: string;
  admin?: boolean;
  render: () => ReactNode;
}

const ROUTES: Route[] = [
  { path: '/cuzdan', label: 'Cüzdanım', render: () => <WalletPage /> },
  { path: '/tiyatro', label: 'Saga Tiyatrosu', render: () => <TheaterPage /> },
  { path: '/admin/topoloji', label: 'Canlı topoloji', admin: true, render: () => <TopologyPage /> },
  { path: '/admin/transferler', label: 'Tüm transferler', admin: true, render: () => <AdminTransfersPage /> },
  { path: '/admin/hata', label: 'Hata enjeksiyonu', admin: true, render: () => <FaultPage /> },
  { path: '/admin/butunluk', label: 'Bütünlük testi', admin: true, render: () => <IntegrityPage /> },
  { path: '/admin/defter', label: 'Çift kayıt defteri', admin: true, render: () => <LedgerPage /> },
  { path: '/admin/hesaplar', label: 'Kullanıcı ve cüzdanlar', admin: true, render: () => <AccountsPage /> },
  { path: '/admin/iz', label: 'Loglar ve iz', admin: true, render: () => <TracePage /> },
];

function useHash(): [string, (p: string) => void] {
  const read = () => window.location.hash.replace(/^#/, '') || '/cuzdan';
  const [h, setH] = useState(read);
  useEffect(() => {
    const on = () => setH(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [h, (p) => (window.location.hash = p)];
}

export function App() {
  const [session, setS] = useState<Session | null>(getSession());
  const [hash, go] = useHash();
  const [stream, setStream] = useState<StreamState>('closed');

  useEffect(() => onSession(setS), []);
  useEffect(() => onStreamState(setStream), []);
  useEffect(() => {
    if (session) startStream();
    else stopStream();
    return () => stopStream();
  }, [session?.token]);

  // Kullanıcıya kendi transferlerinin sonucunu anlık bildir (ADMIN tüm akışı görür, ona bildirim basma).
  useEffect(() => {
    if (!session || session.role === 'ADMIN') return;
    return subscribe((e) => {
      const d = e.data;
      const amt = typeof d.amountMinor === 'number' ? money(d.amountMinor) : '';
      if (e.type === 'transfer.completed') {
        const incoming = d.receiverUserId === session.userId;
        toast('ok', incoming ? `${amt} geldi` : `${amt} gönderildi`, incoming ? `${String(d.fromAccountNo)} hesabından` : `${String(d.toAccountNo)} hesabına`);
      } else if (e.type === 'transfer.rolled_back') toast('warn', `${amt} geri alındı`, String(d.failureMessage ?? 'Telafi ile iade edildi'));
      else if (e.type === 'transfer.failed') toast('bad', `${amt} reddedildi`, String(d.failureMessage ?? ''));
    });
  }, [session?.userId, session?.role]);

  if (!session) return (
    <>
      <AuthPage />
      <Toasts />
    </>
  );

  const allowed = ROUTES.filter((r) => !r.admin || session.role === 'ADMIN');
  const route = allowed.find((r) => r.path === hash) ?? allowed[0];

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">
          <div className="brand-mark">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <rect x="1.5" y="3.5" width="13" height="9" rx="2" stroke="#2ee6a8" strokeWidth="1.6" />
              <circle cx="11" cy="8" r="1.4" fill="#2ee6a8" />
            </svg>
          </div>
          Cüzdan
        </div>
        <Nav items={allowed.filter((r) => !r.admin)} current={route.path} go={go} />
        {session.role === 'ADMIN' && (
          <>
            <div className="nav-label">Yönetim</div>
            <Nav items={allowed.filter((r) => r.admin)} current={route.path} go={go} />
          </>
        )}
        <div className="side-foot">
          <div>
            <div style={{ fontWeight: 600 }}>{session.name}</div>
            <div className="muted" style={{ fontSize: 12 }}>
              {session.email} · <span className={`badge plain ${session.role === 'ADMIN' ? 'ok' : ''}`}>{session.role}</span>
            </div>
          </div>
          <div className="row between">
            <span className={`badge ${stream === 'open' ? 'ok' : stream === 'connecting' ? 'warn' : 'bad'}`} title="Sunucu olay akışı (SSE)">
              {stream === 'open' ? 'canlı' : stream === 'connecting' ? 'bağlanıyor' : 'kapalı'}
            </span>
            <button className="btn sm ghost" onClick={() => setSession(null)}>
              Çıkış
            </button>
          </div>
          <a className="faint mono" style={{ fontSize: 11 }} href={API_BASE.replace(/\/api$/, '') + '/docs/'} target="_blank" rel="noreferrer">
            API belgeleri ↗
          </a>
        </div>
      </aside>
      <main className="main" key={route.path}>
        {route.render()}
      </main>
      <Toasts />
    </div>
  );
}

function Nav({ items, current, go }: { items: Route[]; current: string; go: (p: string) => void }) {
  return (
    <>
      {items.map((r) => (
        <div key={r.path} className={`nav-item ${r.path === current ? 'active' : ''}`} onClick={() => go(r.path)}>
          <span className="dot" />
          {r.label}
        </div>
      ))}
    </>
  );
}
