/**
 * Uçtan uca testler: çalışan sisteme (docker compose) YALNIZCA gateway üzerinden gider.
 * Çalıştırma: docker compose up -d && npm run test:e2e   (GATEWAY_URL ile adres değiştirilebilir)
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

const BASE = (process.env.GATEWAY_URL ?? 'http://localhost:8080') + '/api';

interface Res<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

async function call<T = any>(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res<T>> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(BASE + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
}

async function login(email: string, password = 'Demo1234!'): Promise<string> {
  const r = await call('POST', '/v1/auth/login', { body: { email, password } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.accessToken;
}

function transfer(token: string, body: object, key = randomUUID(), version = 'v2') {
  return call('POST', `/${version}/transfers`, { token, body, headers: { 'idempotency-key': key, prefer: 'wait=10' } });
}

async function balance(token: string): Promise<number> {
  return (await call('GET', '/v2/wallets/me', { token })).body.balance.amountMinor;
}

/** Yeni kullanıcı açar, cüzdanının (olayla) oluşmasını bekler, istenirse admin ile para yükler. */
async function freshUser(label: string, depositMinor = 0): Promise<{ token: string; accountNo: string }> {
  const email = `e2e-${label}-${randomUUID().slice(0, 8)}@cuzdan.dev`;
  const r = await call('POST', '/v1/auth/register', { body: { email, password: 'Gizli1234', fullName: `E2E ${label}` } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const token = r.body.accessToken;
  let w: Res | null = null;
  for (let i = 0; i < 40; i++) {
    w = await call('GET', '/v2/wallets/me', { token });
    if (w.status === 200) break;
    await new Promise((res) => setTimeout(res, 250));
  }
  expect(w?.status).toBe(200);
  if (depositMinor > 0) {
    const d = await call('POST', `/v1/admin/wallets/${w!.body.id}/deposit`, { token: admin, body: { amountMinor: depositMinor }, headers: { 'idempotency-key': randomUUID() } });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
  }
  return { token, accountNo: w!.body.accountNo };
}

let admin: string;
let gonderen: string;
let alici: string;
let gonderenHesap: string;
let aliciHesap: string;

// Her koşu kendi kullanıcılarını açar: dakika başı hız kuralı ve paylaşılan bakiyeler testleri etkilemez.
beforeAll(async () => {
  admin = await login('admin@cuzdan.dev', 'Admin123!');
  // Önceki bir demo hata enjeksiyonunu açık bıraktıysa testler yanlış sonuç vermesin.
  await call('PUT', '/v1/admin/fault-injection', { token: admin, body: { step: 'NONE', mode: 'ONCE' } });
  const [a, m] = await Promise.all([freshUser('gonderen', 100_000), freshUser('alici', 5_000)]);
  [gonderen, gonderenHesap, alici, aliciHesap] = [a.token, a.accountNo, m.token, m.accountNo];
});

describe('kimlik ve yetki', () => {
  it('yanlış parola 401 ve problem+json döner', async () => {
    const r = await call('POST', '/v1/auth/login', { body: { email: 'ayse@cuzdan.dev', password: 'yanlis-parola1' } });
    expect(r.status).toBe(401);
    expect(r.headers.get('content-type')).toMatch(/problem\+json/);
    expect(r.body.code).toBeDefined();
  });

  it('yeni kullanıcı kaydolur, cüzdanı olaylarla oluşturulur', async () => {
    const email = `e2e-${Date.now()}@cuzdan.dev`;
    const r = await call('POST', '/v1/auth/register', { body: { email, password: 'Gizli1234', fullName: 'E2E Kullanıcı' } });
    expect(r.status).toBe(201);
    expect(r.body.user.role).toBe('USER');
    // Cüzdan RabbitMQ üzerinden asenkron açılır: kısa süre içinde görünmeli.
    let w: Res | null = null;
    for (let i = 0; i < 20; i++) {
      w = await call('GET', '/v2/wallets/me', { token: r.body.accessToken });
      if (w.status === 200) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    expect(w?.status).toBe(200);
    expect(w?.body.balance.amountMinor).toBe(0);
  });

  it('token yoksa 401, USER admin ucuna 403, ADMIN 200', async () => {
    expect((await call('GET', '/v2/wallets/me')).status).toBe(401);
    expect((await call('GET', '/v1/admin/transfers', { token: gonderen })).status).toBe(403);
    expect((await call('GET', '/v1/admin/transfers', { token: admin })).status).toBe(200);
  });

  it('iç uçlar gateway üzerinden erişilemez', async () => {
    expect((await call('GET', '/internal/wallets/by-account/CZ10000002', { token: admin })).status).toBe(404);
  });
});

describe('sürümleme (v1 / v2 yan yana)', () => {
  it('v1 ondalık bakiye, v2 kuruş + para nesnesi döner; v1 kullanımdan kalkıyor başlığı taşır', async () => {
    const v1 = await call('GET', '/v1/wallets/me', { token: gonderen });
    const v2 = await call('GET', '/v2/wallets/me', { token: gonderen });
    expect(typeof v1.body.balance).toBe('number');
    expect(v2.body.balance.amountMinor).toBe(Math.round(v1.body.balance * 100));
    expect(v1.headers.get('deprecation')).toBeTruthy();
    expect(v2.headers.get('deprecation')).toBeNull();
  });
});

describe('transfer sagası', () => {
  it('başarılı transfer: COMPLETED, iki bakiye tutar kadar değişir', async () => {
    const [a0, m0] = await Promise.all([balance(gonderen), balance(alici)]);
    const r = await transfer(gonderen, { toAccountNo: aliciHesap, amountMinor: 1_234, description: 'e2e' });
    expect(r.body.status).toBe('COMPLETED');
    expect(r.body.saga.steps.map((s: { step: string }) => s.step)).toEqual(expect.arrayContaining(['FRAUD_CHECK', 'DEBIT_SENDER', 'CREDIT_RECEIVER']));
    expect(await balance(gonderen)).toBe(a0 - 1_234);
    expect(await balance(alici)).toBe(m0 + 1_234);
  });

  it('aynı Idempotency-Key ile tekrar: aynı transfer döner, para bir kez çekilir', async () => {
    const key = randomUUID();
    const a0 = await balance(gonderen);
    const r1 = await transfer(gonderen, { toAccountNo: aliciHesap, amountMinor: 500 }, key);
    const r2 = await transfer(gonderen, { toAccountNo: aliciHesap, amountMinor: 500 }, key);
    expect(r2.body.id).toBe(r1.body.id);
    expect(await balance(gonderen)).toBe(a0 - 500);
  });

  it('alıcı hesap kapalı: telafi ile ROLLED_BACK, gönderenin bakiyesi değişmez', async () => {
    const a0 = await balance(gonderen);
    const r = await transfer(gonderen, { toAccountNo: 'CZ10000004', amountMinor: 700 });
    expect(r.body.status).toBe('ROLLED_BACK');
    expect(r.body.saga.compensated).toBe(true);
    expect(r.body.saga.steps.some((s: { step: string; compensation?: boolean }) => s.step === 'REFUND_SENDER' && s.compensation)).toBe(true);
    expect(await balance(gonderen)).toBe(a0);
  });

  it('yetersiz bakiye: FAILED, telafiye gerek yok', async () => {
    const r = await transfer(alici, { toAccountNo: gonderenHesap, amountMinor: 900_000 });
    expect(r.body.status).toBe('FAILED');
    expect(r.body.failure.code).toBe('INSUFFICIENT_FUNDS');
  });

  it('olmayan hesaba transfer 404, geçersiz tutar 400', async () => {
    expect((await transfer(gonderen, { toAccountNo: 'CZ99999999', amountMinor: 100 })).status).toBe(404);
    expect((await transfer(gonderen, { toAccountNo: aliciHesap, amountMinor: -5 })).status).toBe(400);
  });

  it('correlation-id istekten saga loglarına kadar taşınır ve iz olarak sorgulanabilir', async () => {
    const cid = `e2e-${randomUUID()}`;
    const r = await call('POST', '/v2/transfers', {
      token: gonderen,
      body: { toAccountNo: aliciHesap, amountMinor: 100 },
      headers: { 'idempotency-key': randomUUID(), prefer: 'wait=10', 'x-correlation-id': cid },
    });
    expect(r.headers.get('x-correlation-id')).toBe(cid);
    expect(r.body.correlationId).toBe(cid);
    let services: string[] = [];
    const want = ['gateway', 'transfer-service', 'wallet-service'];
    for (let i = 0; i < 20 && !want.every((s) => services.includes(s)); i++) {
      const tr = await call('GET', `/v1/admin/traces/${cid}`, { token: admin });
      services = [...new Set<string>((tr.body?.logs ?? tr.body?.items ?? []).map((l: { service: string }) => l.service))];
      await new Promise((res) => setTimeout(res, 300));
    }
    expect(services).toEqual(expect.arrayContaining(['gateway', 'transfer-service', 'wallet-service']));
  });
});

describe('defter bütünlüğü', () => {
  it('tüm testlerden sonra defter dengeli ve bakiyelerle uyumlu', async () => {
    const r = await call('GET', '/v1/admin/ledger/verify', { token: admin });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
  });
});
