/**
 * Dolandırıcılık / limit kuralları. Saf fonksiyon: girdi → karar. Durum tutmaz;
 * gereken geçmiş bilgisi (son 1 dakikadaki transfer sayısı, günlük toplam) çağıran
 * orkestratör tarafından olaya eklenir. Bu yüzden serverless'a çok uygundur.
 */
export interface FraudCheckEvent {
  transferId: string;
  senderUserId: string;
  fromAccountNo: string;
  toAccountNo: string;
  amountMinor: number;
  recentCount1m: number;
  dailyTotalMinor: number;
}

export interface FraudDecision {
  decision: 'APPROVE' | 'REJECT';
  score: number;
  reasons: string[];
  rulesVersion: string;
}

export const LIMITS = {
  singleMaxMinor: 2_000_000, // tek seferde en fazla 20.000,00 TL
  dailyMaxMinor: 5_000_000, // günlük toplam en fazla 50.000,00 TL
  perMinuteMax: 5, // dakikada en fazla 5 transfer
  rejectScore: 80,
};

export function evaluate(e: FraudCheckEvent): FraudDecision {
  const reasons: string[] = [];
  let score = 0;

  if (e.amountMinor > LIMITS.singleMaxMinor) {
    reasons.push('LIMIT_SINGLE: tek işlem limiti (20.000 TL) aşıldı');
    score += 100;
  }
  if (e.dailyTotalMinor + e.amountMinor > LIMITS.dailyMaxMinor) {
    reasons.push('LIMIT_DAILY: günlük transfer limiti (50.000 TL) aşıldı');
    score += 100;
  }
  if (e.recentCount1m >= LIMITS.perMinuteMax) {
    reasons.push('VELOCITY: 1 dakikada çok fazla transfer');
    score += 90;
  }
  if (e.amountMinor >= 1_000_000) score += 30; // yüksek tutar risk puanını artırır
  if (e.recentCount1m >= 3) score += 20;
  if (e.fromAccountNo === e.toAccountNo) {
    reasons.push('SELF_TRANSFER: kendi hesabına transfer');
    score += 100;
  }

  score = Math.min(score, 100);
  return { decision: score >= LIMITS.rejectScore ? 'REJECT' : 'APPROVE', score, reasons, rulesVersion: '2026.12.1' };
}
