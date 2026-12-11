import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { API_BASE, get, getSession, onSession, setSession, type Session } from './api';
import { useTheme } from './theme';
import { Icon } from './components/icons';
import { Palette, type PaletteItem } from './components/Palette';
import type { ServiceHealth } from './types';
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
import { City3DPage } from './lab/City3D';
import { JourneyPage } from './lab/Journey';
import { SequencePage } from './lab/Sequence';

interface Route {
  path: string;
  label: string;
  icon: string;
  admin?: boolean;
  lab?: boolean;
  render: () => ReactNode;
}

const ROUTES: Route[] = [
  { path: '/cuzdan', icon: 'wallet', label: 'Cüzdanım', render: () => <WalletPage /> },
  { path: '/tiyatro', icon: 'theater', label: 'Saga Tiyatrosu', render: () => <TheaterPage /> },
  { path: '/lab/sehir', icon: 'cube', label: 'A · 3D şehir', lab: true, render: () => <City3DPage /> },
  { path: '/lab/yolculuk', icon: 'route', label: 'B · Paranın yolculuğu', lab: true, render: () => <JourneyPage /> },
  { path: '/lab/sekans', icon: 'sequence', label: 'C · Canlı sıralama', lab: true, render: () => <SequencePage /> },
  { path: '/admin/topoloji', icon: 'topology', label: 'Canlı topoloji', admin: true, render: () => <TopologyPage /> },
  { path: '/admin/transferler', icon: 'transfers', label: 'Tüm transferler', admin: true, render: () => <AdminTransfersPage /> },
  { path: '/admin/hata', icon: 'fault', label: 'Hata enjeksiyonu', admin: true, render: () => <FaultPage /> },
  { path: '/admin/butunluk', icon: 'integrity', label: 'Bütünlük testi', admin: true, render: () => <IntegrityPage /> },
  { path: '/admin/defter', icon: 'ledger', label: 'Çift kayıt defteri', admin: true, render: () => <LedgerPage /> },
  { path: '/admin/hesaplar', icon: 'accounts', label: 'Kullanıcı ve cüzdanlar', admin: true, render: () => <AccountsPage /> },
  { path: '/admin/iz', icon: 'trace', label: 'Loglar ve iz', admin: true, render: () => <TracePage /> },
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
  const [theme, toggleTheme] = useTheme();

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

  const palette = useMemo<PaletteItem[]>(() => {
    if (!session) return [];
    const pages = ROUTES.filter((r) => !r.admin || session.role === 'ADMIN').map((r) => ({
      id: r.path, label: r.label, hint: r.admin ? 'Yönetim' : 'Sayfa', icon: r.icon, run: () => go(r.path),
    }));
    return [
      ...pages,
      { id: 'theme', label: theme === 'dark' ? 'Aydınlık temaya geç' : 'Karanlık temaya geç', hint: 'Görünüm', icon: theme === 'dark' ? 'sun' : 'moon', run: toggleTheme },
      { id: 'docs', label: 'API belgelerini aç (Swagger)', hint: 'Bağlantı', icon: 'docs', run: () => window.open(API_BASE.replace(/\/api$/, '') + '/docs/', '_blank') },
      { id: 'out', label: 'Çıkış yap', hint: 'Oturum', icon: 'logout', run: () => setSession(null) },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token, session?.role, theme]);

  if (!session) return (
    <>
      <button className="theme-fab" onClick={toggleTheme} title="Tema">
        <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
      </button>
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
        <button className="search-btn" onClick={() => window.dispatchEvent(new Event('palette:open'))}>
          <Icon name="search" size={15} />
          <span>Ara veya git…</span>
          <span className="kbd" style={{ marginLeft: 'auto' }}>Ctrl K</span>
        </button>
        <Nav items={allowed.filter((r) => !r.admin && !r.lab)} current={route.path} go={go} />
        <div className="nav-label">Vitrin · deneysel</div>
        <Nav items={allowed.filter((r) => r.lab)} current={route.path} go={go} />
        {session.role === 'ADMIN' && (
          <>
            <div className="nav-label">Yönetim</div>
            <Nav items={allowed.filter((r) => r.admin)} current={route.path} go={go} />
            <HealthPill onClick={() => go('/admin/topoloji')} />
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
            <div className="row" style={{ gap: 4 }}>
              <button className="btn sm ghost icon" onClick={toggleTheme} title={theme === 'dark' ? 'Aydınlık tema' : 'Karanlık tema'}>
                <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
              </button>
              <button className="btn sm ghost" onClick={() => setSession(null)}>
                Çıkış
              </button>
            </div>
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
      <Palette items={palette} />
    </div>
  );
}

/** Yönetici menüsünde servislerin anlık sağlık özeti (5 sn'de bir yoklanır). */
function HealthPill({ onClick }: { onClick: () => void }) {
  const [svc, setSvc] = useState<ServiceHealth[]>();
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const r = await get<{ services: ServiceHealth[] }>('/v1/admin/system/health');
        if (alive) setSvc(r.services);
      } catch {
        if (alive) setSvc(undefined);
      }
    };
    void tick();
    const t = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  const up = svc?.filter((s) => s.status === 'up').length ?? 0;
  const all = svc?.length ?? 0;
  const bad = !svc || up < all;
  return (
    <div className={`health-pill ${bad ? 'bad' : ''}`} onClick={onClick} title="Canlı topolojiye git">
      <div className="row between">
        <span>{svc ? `${up}/${all} servis ayakta` : 'sağlık bilinmiyor'}</span>
      </div>
      <div className="health-dots">
        {svc?.map((s) => (
          <i key={s.name} className={s.status} title={`${s.name}: ${s.status} · ${s.latencyMs} ms`} />
        ))}
      </div>
    </div>
  );
}

function Nav({ items, current, go }: { items: Route[]; current: string; go: (p: string) => void }) {
  return (
    <>
      {items.map((r) => (
        <div key={r.path} className={`nav-item ${r.path === current ? 'active' : ''}`} onClick={() => go(r.path)}>
          <Icon name={r.icon} size={17} />
          {r.label}
        </div>
      ))}
    </>
  );
}
