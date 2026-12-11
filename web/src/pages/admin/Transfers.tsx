import { useState } from 'react';
import { get } from '../../api';
import type { Page, Transfer } from '../../types';
import { ErrorLine, PageHead, Spinner, useDebounced, useEvents, useLoad } from '../../components/ui';
import { TransferTable } from '../Wallet';

const FILTERS: [string, string][] = [
  ['', 'Tümü'],
  ['COMPLETED', 'Tamamlanan'],
  ['ROLLED_BACK', 'Geri alınan'],
  ['FAILED', 'Reddedilen'],
  ['COMPENSATING', 'Telafi sürüyor'],
];
const PAGE = 25;

export function AdminTransfersPage() {
  const [status, setStatus] = useState('');
  const [offset, setOffset] = useState(0);
  const list = useLoad((s) => get<Page<Transfer>>(`/v1/admin/transfers?limit=${PAGE}&offset=${offset}${status ? `&status=${status}` : ''}`, s), [status, offset]);
  const refresh = useDebounced(() => offset === 0 && void list.reload(), 600);
  useEvents((e) => e.type !== 'transfer.saga.step' && !e.data.testRunId && refresh());

  return (
    <>
      <PageHead title="Tüm transferler" sub="Saga durumu ve adımlarıyla; geri alınanlar turuncu, reddedilenler kırmızı işaretli. Satıra tıklayınca adım ayrıntısı açılır.">
        <div className="seg">
          {FILTERS.map(([v, l]) => (
            <button
              key={v}
              className={status === v ? 'on' : ''}
              onClick={() => {
                setStatus(v);
                setOffset(0);
              }}
            >
              {l}
            </button>
          ))}
        </div>
      </PageHead>
      <ErrorLine error={list.error} />
      <div className="card">
        {list.loading && !list.data ? (
          <div className="empty">
            <Spinner />
          </div>
        ) : list.data?.items.length ? (
          <TransferTable items={list.data.items} admin />
        ) : (
          <div className="empty">Kayıt yok</div>
        )}
        <div className="row between" style={{ marginTop: 12 }}>
          <span className="muted">
            {list.data?.total !== undefined && `${offset + 1}–${Math.min(offset + PAGE, list.data.total)} / ${list.data.total.toLocaleString('tr-TR')}`}
          </span>
          <div className="row">
            <button className="btn sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              ← Önceki
            </button>
            <button className="btn sm" disabled={!list.data || offset + PAGE >= (list.data.total ?? 0)} onClick={() => setOffset(offset + PAGE)}>
              Sonraki →
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
