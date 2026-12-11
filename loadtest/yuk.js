// k6 yük testi: okuma yolu ve uçtan uca transfer (saga) gecikmesi.
//
// Çalıştırma: bash loadtest/calistir.sh   (ayrıntı ve ölçüm profili: docs/ölçüm.md)
//
// İki eşzamanlı senaryo:
//   okuma    → GET /v2/wallets/me, sabit istek hızı (READ_RPS)
//   transfer → POST /v2/transfers + Prefer: wait=10; yanıt süresi = sagının uçtan uca süresi
// Fraud kuralı bir göndericiye dakikada en fazla 4 transfer izin verir. Bu yüzden setup() USERS adet
// kullanıcı açar ve göndericileri sırayla dağıtır: kullanıcı başına hız = TX_PER_MIN / USERS.
import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://gateway:8080/api';
const USERS = Number(__ENV.USERS || 60);
const READ_RPS = Number(__ENV.READ_RPS || 50);
const TX_PER_MIN = Number(__ENV.TX_PER_MIN || 120);
const DURATION = __ENV.DURATION || '60s';

const sagaSure = new Trend('saga_sure', true);
const transferBasari = new Rate('transfer_basari');
const sonuc = new Counter('transfer_sonuc');

export const options = {
  setupTimeout: '300s',
  scenarios: {
    okuma: {
      executor: 'constant-arrival-rate', exec: 'okuma', rate: READ_RPS, timeUnit: '1s',
      duration: DURATION, preAllocatedVUs: 20, maxVUs: 200, tags: { senaryo: 'okuma' },
    },
    transfer: {
      executor: 'constant-arrival-rate', exec: 'transfer', rate: TX_PER_MIN, timeUnit: '1m',
      duration: DURATION, preAllocatedVUs: 20, maxVUs: 200, tags: { senaryo: 'transfer' },
    },
  },
  thresholds: {
    'http_req_failed{senaryo:okuma}': ['rate<0.01'],
    'http_req_duration{senaryo:okuma}': ['p(95)<250'],
    saga_sure: ['p(95)<3000'],
    transfer_basari: ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const json = { 'content-type': 'application/json' };
const auth = (t) => ({ authorization: `Bearer ${t}` });
const uuid = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });

export function setup() {
  const admin = http.post(`${BASE}/v1/auth/login`, JSON.stringify({ email: 'admin@cuzdan.dev', password: 'Admin123!' }), { headers: json }).json('accessToken');
  const run = Date.now().toString(36);
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const reg = http.post(`${BASE}/v1/auth/register`, JSON.stringify({ email: `k6-${run}-${i}@cuzdan.dev`, password: 'Yuk12345!', fullName: `Yük ${i}` }), { headers: json });
    if (reg.status !== 201) throw new Error(`kayıt başarısız: ${reg.status} ${reg.body}`);
    const token = reg.json('accessToken');
    let w = null;
    for (let k = 0; k < 40 && !w; k++) {
      const r = http.get(`${BASE}/v2/wallets/me`, { headers: auth(token) });
      if (r.status === 200) w = r.json();
      else sleep(0.25);
    }
    if (!w) throw new Error('cüzdan olayla açılmadı');
    const d = http.post(`${BASE}/v1/admin/wallets/${w.id}/deposit`, JSON.stringify({ amountMinor: 1_000_000 }), {
      headers: { ...json, ...auth(admin), 'idempotency-key': uuid() },
    });
    if (d.status !== 200) throw new Error(`yükleme başarısız: ${d.status}`);
    users.push({ token, accountNo: w.accountNo });
  }
  return { users };
}

export function okuma(data) {
  const u = data.users[exec.scenario.iterationInTest % data.users.length];
  const r = http.get(`${BASE}/v2/wallets/me`, { headers: auth(u.token), tags: { name: 'GET /v2/wallets/me' } });
  check(r, { 'okuma 200': (x) => x.status === 200 });
}

export function transfer(data) {
  const n = data.users.length;
  const i = exec.scenario.iterationInTest % n;
  const from = data.users[i];
  const to = data.users[(i + 1) % n];
  const r = http.post(
    `${BASE}/v2/transfers`,
    JSON.stringify({ toAccountNo: to.accountNo, amountMinor: 100, description: 'k6' }),
    { headers: { ...json, ...auth(from.token), prefer: 'wait=10', 'idempotency-key': uuid() }, tags: { name: 'POST /v2/transfers' }, timeout: '15s' },
  );
  const status = r.status === 200 || r.status === 202 ? r.json('status') : `HTTP_${r.status}`;
  sonuc.add(1, { durum: String(status) });
  const ok = r.status === 200 && status === 'COMPLETED';
  transferBasari.add(ok);
  if (ok) sagaSure.add(r.timings.duration);
}
