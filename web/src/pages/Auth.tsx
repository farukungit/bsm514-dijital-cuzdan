import { useRef, useState, type FormEvent } from 'react';
import { call, errorText, setSession } from '../api';
import { Spinner } from '../components/ui';

const DEMO = [
  { label: 'Ayşe (USER)', email: 'ayse@cuzdan.dev', password: 'Demo1234!' },
  { label: 'Mehmet (USER)', email: 'mehmet@cuzdan.dev', password: 'Demo1234!' },
  { label: 'Yönetici (ADMIN)', email: 'admin@cuzdan.dev', password: 'Admin123!' },
];

async function login(email: string, password: string) {
  const { data } = await call<{ accessToken: string }>('/v1/auth/login', { method: 'POST', body: { email, password } });
  setSession(data.accessToken);
}

export function AuthPage() {
  const [flipped, setFlipped] = useState(false);
  const tilt = useRef<HTMLDivElement>(null);

  // İmlece göre hafif eğim ve parlama: kart fiziksel bir nesne gibi davranır.
  const onMove = (e: React.MouseEvent) => {
    const el = tilt.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    el.style.transform = `rotateX(${(-y * 10).toFixed(2)}deg) rotateY(${(x * 12).toFixed(2)}deg)`;
    el.style.setProperty('--mx', `${(x + 0.5) * 100}%`);
    el.style.setProperty('--my', `${(y + 0.5) * 100}%`);
  };
  const onLeave = () => {
    if (tilt.current) tilt.current.style.transform = '';
  };

  return (
    <div className="auth-wrap">
      <div className="auth-copy">
        <h1>
          Para transferi,
          <br />
          <em>her adımı görünür.</em>
        </h1>
        <p>
          Beş mikroservis, bir sunucusuz fonksiyon, RabbitMQ üzerinden olaylar ve telafili saga. Bir adım bozulursa para kaybolmaz: sistem ya ileri
          tamamlar ya da geri alır, ve bunu canlı izleyebilirsiniz.
        </p>
        <div className="auth-points">
          <div>
            <span>✓</span>Tüm istekler JWT doğrulayan API gateway üzerinden
          </div>
          <div>
            <span>↺</span>Alıcı adımı başarısızsa telafi ile iade
          </div>
          <div>
            <span>≡</span>Çift kayıt defteri: her kuruşun karşı kaydı var
          </div>
        </div>
      </div>
      <div className="scene" onMouseMove={onMove} onMouseLeave={onLeave}>
        <div className="tilt" ref={tilt}>
          <div className={`card3d ${flipped ? 'flipped' : ''}`}>
            <div className="face front">
              <div className="shine" />
              <LoginForm onFlip={() => setFlipped(true)} />
            </div>
            <div className="face back">
              <div className="shine" />
              <RegisterForm onFlip={() => setFlipped(false)} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function LoginForm({ onFlip }: { onFlip: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  const submit = async (e?: FormEvent, creds?: { email: string; password: string }) => {
    e?.preventDefault();
    setBusy(true);
    setErr(undefined);
    try {
      await login(creds?.email ?? email, creds?.password ?? password);
    } catch (ex) {
      setErr(errorText(ex));
      setBusy(false);
    }
  };

  return (
    <form className="stack" style={{ gap: 14, height: '100%' }} onSubmit={submit}>
      <div className="row between">
        <div className="chipcard" />
        <span className="mono faint">CZ •••• GİRİŞ</span>
      </div>
      <h2>Hesabınıza girin</h2>
      <div className="field">
        <label>E-posta</label>
        <input className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </div>
      <div className="field">
        <label>Parola</label>
        <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
      </div>
      {err && <div className="error-banner">{err}</div>}
      <button className="btn primary" disabled={busy}>
        {busy ? <Spinner /> : 'Giriş yap'}
      </button>
      <div className="field" style={{ marginTop: 'auto' }}>
        <label>Tanıtım hesapları</label>
        <div className="demo-users">
          {DEMO.map((d) => (
            <button
              type="button"
              key={d.email}
              className="btn sm"
              disabled={busy}
              onClick={() => {
                setEmail(d.email);
                setPassword(d.password);
                void submit(undefined, d);
              }}
            >
              {d.label}
            </button>
          ))}
        </div>
      </div>
      <div className="muted" style={{ fontSize: 13 }}>
        Hesabınız yok mu?{' '}
        <a href="#" onClick={(e) => (e.preventDefault(), onFlip())}>
          Kayıt olun →
        </a>
      </div>
    </form>
  );
}

function RegisterForm({ onFlip }: { onFlip: () => void }) {
  const [fullName, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(undefined);
    try {
      await call('/v1/auth/register', { method: 'POST', body: { email, password, fullName } });
      // Cüzdan, user.registered olayıyla wallet-service'te asenkron açılır; cüzdan sayfası hazır olana dek bekler.
      await login(email, password);
    } catch (ex) {
      setErr(errorText(ex));
      setBusy(false);
    }
  };

  return (
    <form className="stack" style={{ gap: 14, height: '100%' }} onSubmit={submit}>
      <div className="row between">
        <div className="chipcard" />
        <span className="mono faint">CZ •••• YENİ</span>
      </div>
      <h2>Yeni cüzdan açın</h2>
      <div className="field">
        <label>Ad soyad</label>
        <input className="input" value={fullName} onChange={(e) => setName(e.target.value)} required minLength={2} />
      </div>
      <div className="field">
        <label>E-posta</label>
        <input className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </div>
      <div className="field">
        <label>Parola (en az 8 karakter)</label>
        <input className="input" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} />
      </div>
      {err && <div className="error-banner">{err}</div>}
      <button className="btn primary" disabled={busy}>
        {busy ? <Spinner /> : 'Kayıt ol ve gir'}
      </button>
      <div className="muted" style={{ fontSize: 13, marginTop: 'auto' }}>
        Zaten hesabınız var mı?{' '}
        <a href="#" onClick={(e) => (e.preventDefault(), onFlip())}>
          ← Giriş yapın
        </a>
      </div>
    </form>
  );
}
