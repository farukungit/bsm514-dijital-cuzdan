import { describe, expect, it } from 'vitest';
import { LIMITS, evaluate, type FraudCheckEvent } from '../../functions/fraud-check/src/rules.js';
import { money, parseToMinor, toDecimal } from '../../packages/common/src/money.js';
import { EXTERNAL, TRANSIT, postings, walletAccount } from '../../services/wallet-service/src/ledger.js';
import { hashPassword, verifyPassword } from '../../services/auth-service/src/password.js';

const base: FraudCheckEvent = {
  transferId: 't',
  senderUserId: 'u',
  fromAccountNo: 'CZ10000001',
  toAccountNo: 'CZ10000002',
  amountMinor: 10_000,
  recentCount1m: 0,
  dailyTotalMinor: 0,
};

describe('fraud kuralları (serverless fonksiyon)', () => {
  it('normal transfer onaylanır', () => {
    const d = evaluate(base);
    expect(d.decision).toBe('APPROVE');
    expect(d.reasons).toEqual([]);
  });

  it('tek işlem limiti sınırda geçer, bir kuruş fazlası reddedilir', () => {
    expect(evaluate({ ...base, amountMinor: LIMITS.singleMaxMinor }).reasons.some((r) => r.startsWith('LIMIT_SINGLE'))).toBe(false);
    const d = evaluate({ ...base, amountMinor: LIMITS.singleMaxMinor + 1 });
    expect(d.decision).toBe('REJECT');
    expect(d.reasons[0]).toMatch(/^LIMIT_SINGLE/);
  });

  it('günlük limit önceki transferlerle birlikte hesaplanır', () => {
    const d = evaluate({ ...base, amountMinor: 100_000, dailyTotalMinor: LIMITS.dailyMaxMinor - 50_000 });
    expect(d.decision).toBe('REJECT');
    expect(d.reasons.some((r) => r.startsWith('LIMIT_DAILY'))).toBe(true);
  });

  it('dakikada 5. transfer hız kuralına takılır', () => {
    expect(evaluate({ ...base, recentCount1m: 4 }).decision).toBe('APPROVE');
    expect(evaluate({ ...base, recentCount1m: 5 }).decision).toBe('REJECT');
  });

  it('kendi hesabına transfer reddedilir, puan 100 ile sınırlıdır', () => {
    const d = evaluate({ ...base, toAccountNo: base.fromAccountNo, amountMinor: 9_999_999, recentCount1m: 9 });
    expect(d.decision).toBe('REJECT');
    expect(d.score).toBe(100);
  });
});

describe('para (tamsayı kuruş)', () => {
  it('kullanıcı girdisini kayan nokta kullanmadan kuruşa çevirir', () => {
    expect(parseToMinor('1.250,50')).toBe(125_050);
    expect(parseToMinor('1250.5')).toBe(125_050);
    expect(parseToMinor('0,1')).toBe(10);
    expect(parseToMinor('₺ 42')).toBe(4_200);
    expect(parseToMinor('12,345')).toBeNull();
    expect(parseToMinor('abc')).toBeNull();
    expect(parseToMinor('-5')).toBeNull();
  });

  it('0,10 + 0,20 tam olarak 0,30 eder', () => {
    expect(parseToMinor('0,10')! + parseToMinor('0,20')!).toBe(parseToMinor('0,30'));
  });

  it('kuruş olmayan tutar reddedilir, biçim tr-TR', () => {
    expect(() => money(1.5)).toThrow();
    expect(money(125_050).formatted).toMatch(/1\.250,50/);
    expect(toDecimal(125_050)).toBe(1250.5);
  });
});

describe('çift taraflı defter', () => {
  it('her hareketin satır toplamı sıfırdır', () => {
    for (const type of ['DEPOSIT', 'DEBIT', 'CREDIT', 'REFUND'] as const) {
      const ps = postings(type, 'w1', 12_345);
      expect(ps.reduce((a, p) => a + p.amountMinor, 0)).toBe(0);
      expect(ps).toHaveLength(2);
    }
  });

  it('borç parayı transit hesaba taşır, alacak transitten çıkarır', () => {
    expect(postings('DEBIT', 'w1', 100)).toEqual([
      { account: walletAccount('w1'), amountMinor: -100 },
      { account: TRANSIT, amountMinor: 100 },
    ]);
    expect(postings('CREDIT', 'w2', 100).find((p) => p.account === TRANSIT)?.amountMinor).toBe(-100);
    expect(postings('DEPOSIT', 'w1', 100).find((p) => p.account === EXTERNAL)?.amountMinor).toBe(-100);
  });

  it('tamamlanan transferde (borç + alacak) transit hesap sıfırlanır', () => {
    const all = [...postings('DEBIT', 'a', 700), ...postings('CREDIT', 'b', 700)];
    const transit = all.filter((p) => p.account === TRANSIT).reduce((s, p) => s + p.amountMinor, 0);
    expect(transit).toBe(0);
  });
});

describe('parola hash (scrypt)', () => {
  it('doğru parola doğrulanır, yanlışı reddedilir, aynı parola farklı tuz alır', async () => {
    const h1 = await hashPassword('Demo1234!');
    const h2 = await hashPassword('Demo1234!');
    expect(h1).not.toBe(h2);
    expect(await verifyPassword('Demo1234!', h1)).toBe(true);
    expect(await verifyPassword('demo1234!', h1)).toBe(false);
    expect(await verifyPassword('x', 'bozuk')).toBe(false);
  });
});
