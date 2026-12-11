import { useState } from 'react';
import { call, errorText, get } from '../../api';
import { money, parseAmount, uuid, when } from '../../format';
import type { Page, Wallet } from '../../types';
import { ErrorLine, PageHead, toast, useLoad } from '../../components/ui';

interface User {
  id: string;
  email: string;
  fullName: string;
  role: 'USER' | 'ADMIN';
  createdAt: string;
}

export function AccountsPage() {
  const wallets = useLoad((s) => get<Page<Wallet>>('/v1/admin/wallets?limit=100', s), []);
  const users = useLoad((s) => get<Page<User>>('/v1/admin/users?limit=100', s), []);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [hideTest, setHideTest] = useState(true);
  const userById = new Map(users.data?.items.map((u) => [u.id, u]));

  const deposit = async (w: Wallet) => {
    const minor = parseAmount(amounts[w.id] ?? '');
    if (!minor) return toast('bad', 'Geçersiz tutar');
    try {
      await call(`/v1/admin/wallets/${w.id}/deposit`, { method: 'POST', body: { amountMinor: minor }, headers: { 'Idempotency-Key': uuid() } });
      toast('ok', `${money(minor)} yüklendi`, w.accountNo);
      setAmounts((a) => ({ ...a, [w.id]: '' }));
      void wallets.reload();
    } catch (e) {
      toast('bad', 'Yükleme başarısız', errorText(e));
    }
  };
  const toggle = async (w: Wallet) => {
    const status = w.status === 'ACTIVE' ? 'CLOSED' : 'ACTIVE';
    try {
      await call(`/v1/admin/wallets/${w.id}/status`, { method: 'PATCH', body: { status } });
      toast(status === 'CLOSED' ? 'warn' : 'ok', `${w.accountNo} ${status === 'CLOSED' ? 'kapatıldı' : 'açıldı'}`, status === 'CLOSED' ? 'Bu hesaba gelen transferler telafiyle geri alınır.' : undefined);
      void wallets.reload();
    } catch (e) {
      toast('bad', 'Durum değişmedi', errorText(e));
    }
  };

  const list = (wallets.data?.items ?? []).filter((w) => !hideTest || !w.accountNo.startsWith('CZ9'));

  return (
    <>
      <PageHead title="Kullanıcı ve cüzdanlar" sub="Bakiye yükleme (dış dünyadan defter kaydıyla) ve hesap açma/kapama.">
        <label className="row muted" style={{ fontSize: 13 }}>
          <input type="checkbox" checked={hideTest} onChange={(e) => setHideTest(e.target.checked)} /> test hesaplarını gizle
        </label>
      </PageHead>
      <ErrorLine error={wallets.error ?? users.error} />
      <div className="card scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Hesap</th>
              <th>Sahip</th>
              <th>Rol</th>
              <th style={{ textAlign: 'right' }}>Bakiye</th>
              <th>Durum</th>
              <th>Yükle (₺)</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((w) => {
              const u = userById.get(w.userId);
              return (
                <tr key={w.id}>
                  <td className="mono">{w.accountNo}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{w.ownerName}</div>
                    <div className="faint" style={{ fontSize: 12 }}>
                      {u?.email ?? '—'}
                      {u && ` · ${when(u.createdAt)}`}
                    </div>
                  </td>
                  <td>{u && <span className={`badge plain ${u.role === 'ADMIN' ? 'ok' : ''}`}>{u.role}</span>}</td>
                  <td className="num" style={{ textAlign: 'right', fontWeight: 600 }}>
                    {w.balance.formatted}
                  </td>
                  <td>{w.status === 'ACTIVE' ? <span className="badge ok">Aktif</span> : <span className="badge bad">Kapalı</span>}</td>
                  <td>
                    <form
                      className="row"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void deposit(w);
                      }}
                    >
                      <input
                        className="input num"
                        style={{ width: 110, padding: '5px 8px' }}
                        placeholder="0,00"
                        value={amounts[w.id] ?? ''}
                        onChange={(e) => setAmounts((a) => ({ ...a, [w.id]: e.target.value }))}
                      />
                      <button className="btn sm" disabled={!amounts[w.id]}>
                        Yükle
                      </button>
                    </form>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <button className={`btn sm ${w.status === 'ACTIVE' ? 'danger' : ''}`} onClick={() => toggle(w)}>
                      {w.status === 'ACTIVE' ? 'Kapat' : 'Aç'}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
