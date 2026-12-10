/**
 * Para kuralı: tutarlar her yerde tamsayı KURUŞ (minor unit) olarak tutulur ve taşınır.
 * 0.1 + 0.2 = 0.30000000000000004 gibi kayan nokta hataları böylece imkânsız olur.
 * Ondalık gösterim yalnızca çıktıda üretilir.
 */
export const CURRENCY = 'TRY';

const fmt = new Intl.NumberFormat('tr-TR', { style: 'currency', currency: CURRENCY, minimumFractionDigits: 2 });

export interface Money {
  amountMinor: number;
  currency: 'TRY';
  formatted: string;
}

export function money(amountMinor: number): Money {
  if (!Number.isSafeInteger(amountMinor)) throw new Error('tutar tamsayı kuruş olmalı');
  return { amountMinor, currency: CURRENCY, formatted: fmt.format(amountMinor / 100) };
}

/** v1 uyumluluğu için ondalık TL. Yalnızca gösterim amaçlı; hesaplamada kullanılmaz. */
export function toDecimal(amountMinor: number): number {
  return Math.trunc(amountMinor) / 100;
}

/** "1.250,50" veya "1250.50" gibi kullanıcı girdisini kayan nokta kullanmadan kuruşa çevirir. */
export function parseToMinor(input: string): number | null {
  const s = input.trim().replace(/\s|₺|TL/gi, '');
  const m = /^(\d{1,3}(?:[.]\d{3})*|\d+)(?:[,.](\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const whole = m[1].replace(/\./g, '');
  const frac = (m[2] ?? '').padEnd(2, '0');
  const v = Number(whole) * 100 + Number(frac);
  return Number.isSafeInteger(v) ? v : null;
}
