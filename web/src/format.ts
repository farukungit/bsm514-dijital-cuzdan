const tl = new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY', minimumFractionDigits: 2 });

export const money = (minor: number): string => tl.format(minor / 100);

/** "1.250,50" / "1250.5" / "1250" → kuruş. Geçersizse null. */
export function parseAmount(input: string): number | null {
  const s = input.trim().replace(/\s|₺/g, '');
  if (!s) return null;
  let norm = s;
  if (s.includes(',')) norm = s.replace(/\./g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(norm)) return null;
  const [int, frac = ''] = norm.split('.');
  return Number(int) * 100 + Number(frac.padEnd(2, '0'));
}

const dt = new Intl.DateTimeFormat('tr-TR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const when = (iso: string): string => dt.format(new Date(iso));

export function ago(iso: string): string {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 5) return 'şimdi';
  if (s < 60) return `${s} sn önce`;
  if (s < 3600) return `${Math.floor(s / 60)} dk önce`;
  if (s < 86400) return `${Math.floor(s / 3600)} sa önce`;
  return when(iso);
}

export const STATUS_TEXT: Record<string, string> = {
  PENDING: 'Bekliyor',
  DEBITED: 'Gönderenden düşüldü',
  CREDITED: 'Alıcıya geçti',
  COMPLETED: 'Tamamlandı',
  COMPENSATING: 'Geri alınıyor',
  ROLLED_BACK: 'Geri alındı',
  FAILED: 'Reddedildi',
};

export const STEP_TEXT: Record<string, string> = {
  FRAUD_CHECK: 'Dolandırıcılık kontrolü',
  DEBIT_SENDER: 'Gönderenden düş',
  CREDIT_RECEIVER: 'Alıcıya ekle',
  REFUND_SENDER: 'Telafi: iade',
  COMPLETE: 'Tamamla',
};

export const STEP_SHORT: Record<string, string> = {
  FRAUD_CHECK: 'Fraud',
  DEBIT_SENDER: 'Borç',
  CREDIT_RECEIVER: 'Alacak',
  REFUND_SENDER: 'İade',
  COMPLETE: 'Bitti',
};

export const tone = (status: string): 'ok' | 'bad' | 'warn' | 'live' =>
  status === 'COMPLETED' ? 'ok' : status === 'FAILED' ? 'bad' : status === 'ROLLED_BACK' || status === 'COMPENSATING' ? 'warn' : 'live';

export function uuid(): string {
  return crypto.randomUUID();
}
