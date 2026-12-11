import { useState } from 'react';
import { get } from '../../api';
import { money, when } from '../../format';
import type { Page } from '../../types';
import { ErrorLine, PageHead, Spinner, useLoad } from '../../components/ui';

interface Verify {
  checkedAt: string;
  ok: boolean;
  totals: { walletsMinor: number; transitMinor: number; externalMinor: number; sumMinor: number };
  journals: { count: number; unbalanced: number };
  entries: number;
  walletMismatches: unknown[];
  negativeBalances: number;
  violations: string[];
}
interface Entry {
  id: number;
  journalId: string;
  account: string;
  accountNo?: string;
  amountMinor: number;
  operationType: string;
  transferId?: string;
  createdAt: string;
}

export function LedgerPage() {
  const verify = useLoad((s) => get<Verify>('/v1/admin/ledger/verify', s), []);
  const [q, setQ] = useState('');
  const [applied, setApplied] = useState('');
  const entries = useLoad((s) => get<Page<Entry>>(`/v1/admin/ledger/entries?limit=60${applied ? (/^CZ/i.test(applied) ? `&account=${applied.toUpperCase()}` : `&transferId=${applied}`) : ''}`, s), [applied]);

  // Aynı yevmiyeye ait satırları gruplayarak göster: her grubun toplamı sıfırdır.
  const groups: Entry[][] = [];
  for (const e of entries.data?.items ?? []) {
    const g = groups[groups.length - 1];
    if (g && g[0].journalId === e.journalId) g.push(e);
    else groups.push([e]);
  }
  const v = verify.data;

  return (
    <>
      <PageHead title="Çift kayıt defteri" sub="Her para hareketi toplamı sıfır olan bir yevmiye kaydıdır: cüzdanlar + transit + dış dünya = 0.">
        <button className="btn" onClick={() => void verify.reload()} disabled={verify.loading}>
          {verify.loading ? <Spinner /> : 'Defteri doğrula'}
        </button>
      </PageHead>
      <ErrorLine error={verify.error} />
      {v && (
        <div className="grid g4" style={{ marginBottom: 16 }}>
          <div className="card" style={{ borderColor: v.ok ? 'var(--accent-glow)' : 'var(--bad)' }}>
            <div className="stat-v" style={{ color: v.ok ? 'var(--accent)' : 'var(--bad)' }}>
              {v.ok ? 'Dengeli' : 'BOZUK'}
            </div>
            <div className="stat-l">{when(v.checkedAt)} denetimi</div>
          </div>
          <div className="card">
            <div className="stat-v">{money(v.totals.walletsMinor)}</div>
            <div className="stat-l">cüzdanlardaki toplam</div>
          </div>
          <div className="card">
            <div className="stat-v" style={{ color: v.totals.transitMinor ? 'var(--warn)' : undefined }}>
              {money(v.totals.transitMinor)}
            </div>
            <div className="stat-l">transit (yolda) hesap</div>
          </div>
          <div className="card">
            <div className="stat-v num">{v.journals.count.toLocaleString('tr-TR')}</div>
            <div className="stat-l">
              yevmiye · {v.entries.toLocaleString('tr-TR')} satır · {v.journals.unbalanced} dengesiz
            </div>
          </div>
        </div>
      )}
      {v && (
        <div className="card stack" style={{ marginBottom: 16 }}>
          <div className="row wrap mono" style={{ gap: 18 }}>
            <span>cüzdanlar {money(v.totals.walletsMinor)}</span>
            <span>+ transit {money(v.totals.transitMinor)}</span>
            <span>+ dış dünya {money(v.totals.externalMinor)}</span>
            <span style={{ color: v.totals.sumMinor === 0 ? 'var(--accent)' : 'var(--bad)' }}>= {money(v.totals.sumMinor)}</span>
          </div>
          <div className="muted" style={{ fontSize: 13 }}>
            Bakiye–defter uyuşmazlığı: {v.walletMismatches.length} · negatif bakiye: {v.negativeBalances}
            {v.violations.length > 0 && <span style={{ color: 'var(--bad)' }}> · {v.violations.join('; ')}</span>}
          </div>
        </div>
      )}
      <div className="card">
        <h3>
          Kayıtlar
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              setApplied(q.trim());
            }}
          >
            <input className="input mono" style={{ width: 300, padding: '6px 10px' }} placeholder="hesap no (CZ…) ya da transfer id" value={q} onChange={(e) => setQ(e.target.value)} />
            <button className="btn sm">Süz</button>
          </form>
        </h3>
        <ErrorLine error={entries.error} />
        <table className="table">
          <thead>
            <tr>
              <th>Yevmiye</th>
              <th>Hesap</th>
              <th>İşlem</th>
              <th style={{ textAlign: 'right' }}>Borç</th>
              <th style={{ textAlign: 'right' }}>Alacak</th>
              <th style={{ textAlign: 'right' }}>Zaman</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((g) =>
              g.map((e, i) => (
                <tr key={e.id} style={i === g.length - 1 ? undefined : { borderBottom: 0 }}>
                  <td className="mono faint" style={{ fontSize: 11 }}>
                    {i === 0 ? e.journalId.slice(0, 8) : ''}
                  </td>
                  <td className="mono">{e.accountNo ?? e.account}</td>
                  <td>
                    <span className={`chip ${e.operationType === 'REFUND' ? 'comp' : ''}`}>{e.operationType}</span>
                  </td>
                  <td className="num" style={{ textAlign: 'right' }}>
                    {e.amountMinor < 0 ? money(-e.amountMinor) : ''}
                  </td>
                  <td className="num" style={{ textAlign: 'right', color: 'var(--accent)' }}>
                    {e.amountMinor > 0 ? money(e.amountMinor) : ''}
                  </td>
                  <td className="faint" style={{ textAlign: 'right', fontSize: 12 }}>
                    {i === 0 ? when(e.createdAt) : ''}
                  </td>
                </tr>
              )),
            )}
          </tbody>
        </table>
        {!groups.length && !entries.loading && <div className="empty">Kayıt yok</div>}
      </div>
    </>
  );
}
