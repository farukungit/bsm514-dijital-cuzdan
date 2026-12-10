import { describe, expect, it } from 'vitest';
import { matchRoute } from '../../services/gateway/src/routing.js';
import { FixedWindowLimiter } from '../../services/gateway/src/rate-limit.js';
import { Bulkhead, CircuitBreaker } from '../../packages/common/src/resilience.js';

const silent = { info() {}, warn() {}, error() {} } as never;

describe('gateway yönlendirme', () => {
  it('sürümlü yolları doğru servise yönlendirir', () => {
    expect(matchRoute('/api/v1/wallets/me')?.rule.upstream).toBe('wallet');
    expect(matchRoute('/api/v2/wallets/me')?.rule.upstream).toBe('wallet');
    expect(matchRoute('/api/v2/transfers?limit=5')?.rule.upstream).toBe('transfer');
    expect(matchRoute('/api/v1/admin/ledger/verify')?.rule.upstream).toBe('wallet');
    expect(matchRoute('/api/v1/admin/integrity-tests')?.rule.upstream).toBe('transfer');
    expect(matchRoute('/api/v1/admin/users')?.rule.upstream).toBe('auth');
  });

  it('giriş/kayıt herkese açık ve hassas, admin yolları işaretli', () => {
    const login = matchRoute('/api/v1/auth/login')!;
    expect(login.rule.public).toBe(true);
    expect(login.rule.sensitive).toBe(true);
    expect(matchRoute('/api/v1/auth/me')?.rule.public).toBeUndefined();
    expect(matchRoute('/api/v1/admin/transfers')?.admin).toBe(true);
    expect(matchRoute('/api/v1/transfers')?.admin).toBe(false);
  });

  it('iç uçlar ve yol geçişi denemeleri dışarı kapalıdır', () => {
    expect(matchRoute('/internal/wallets/operations')).toBeNull();
    expect(matchRoute('/api/internal/wallets')).toBeNull();
    expect(matchRoute('/api/v1/wallets/../../internal/x')).toBeNull();
    expect(matchRoute('/api/v1/wallets/%2e%2e/internal')).toBeNull();
    expect(matchRoute('/api/v1//wallets')).toBeNull();
    expect(matchRoute('/api/v3/wallets')).toBeNull();
  });
});

describe('rate limit (sabit pencere)', () => {
  it('limit aşılınca reddeder, pencere dolunca sıfırlanır, anahtarlar bağımsızdır', () => {
    let now = 0;
    const l = new FixedWindowLimiter(3, 60_000, () => now);
    expect([1, 2, 3].map(() => l.hit('ip1').allowed)).toEqual([true, true, true]);
    const r = l.hit('ip1');
    expect(r.allowed).toBe(false);
    expect(r.remaining).toBe(0);
    expect(r.resetSec).toBe(60);
    expect(l.hit('ip2').allowed).toBe(true);
    now = 60_000;
    expect(l.hit('ip1').allowed).toBe(true);
  });
});

describe('devre kesici', () => {
  it('eşik kadar hatada açılır, açıkken çağrı yapmaz, süre dolunca tek deneme ile kapanır', async () => {
    const b = new CircuitBreaker('fraud', silent, { failureThreshold: 2, openMs: 30 });
    const fail = () => Promise.reject(new Error('down'));
    await expect(b.exec(fail)).rejects.toThrow('down');
    await expect(b.exec(fail)).rejects.toThrow('down');
    expect(b.status.state).toBe('OPEN');
    let called = false;
    await expect(b.exec(async () => (called = true))).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
    expect(called).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(b.status.state).toBe('HALF_OPEN');
    await expect(b.exec(async () => 'ok')).resolves.toBe('ok');
    expect(b.status.state).toBe('CLOSED');
  });

  it('iş kuralı reddi (shouldTrip=false) devreyi açmaz', async () => {
    const b = new CircuitBreaker('x', silent, { failureThreshold: 1, openMs: 1000 });
    await expect(b.exec(() => Promise.reject(new Error('422')), () => false)).rejects.toThrow();
    expect(b.status.state).toBe('CLOSED');
  });
});

describe('bulkhead', () => {
  it('aynı anda en fazla N çağrı, fazlası sırada bekler, kuyruk dolunca 503', async () => {
    const bh = new Bulkhead('fraud', { maxConcurrent: 1, maxQueue: 2 });
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const job = () =>
      bh.exec(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => releases.push(r));
        active--;
      });
    const runs = [job(), job(), job()];
    await expect(job()).rejects.toMatchObject({ code: 'BULKHEAD_FULL', status: 503 });
    expect(bh.status).toMatchObject({ active: 1, queued: 2 });
    while (releases.length || bh.status.active) {
      await new Promise((r) => setTimeout(r, 1));
      releases.shift()?.();
    }
    await Promise.all(runs);
    expect(peak).toBe(1);
    expect(bh.status).toMatchObject({ active: 0, queued: 0 });
  });
});
