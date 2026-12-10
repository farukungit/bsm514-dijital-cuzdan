// Postman koleksiyonunu üretir: postman/cuzdan.postman_collection.json
// Uç listesi burada tek yerde; token alma betiği her klasöre rolüne göre eklenir.
// Kullanım: node scripts/gen-postman.mjs
import { writeFileSync } from 'node:fs';

const tokenScript = (role) => [
  `// Otomatik token (${role}): önbellekte geçerli token yoksa giriş yapar.`,
  `const role = '${role}';`,
  `const cached = pm.collectionVariables.get(role + 'Token');`,
  `const exp = Number(pm.collectionVariables.get(role + 'TokenExp') || 0);`,
  `if (cached && Date.now() < exp - 30000) {`,
  `  pm.collectionVariables.set('token', cached);`,
  `} else {`,
  `  pm.sendRequest({`,
  `    url: pm.collectionVariables.get('baseUrl') + '/api/v1/auth/login',`,
  `    method: 'POST',`,
  `    header: { 'content-type': 'application/json' },`,
  `    body: { mode: 'raw', raw: JSON.stringify({ email: pm.collectionVariables.get(role + 'Email'), password: pm.collectionVariables.get(role + 'Password') }) },`,
  `  }, (err, res) => {`,
  `    if (err || res.code !== 200) throw new Error('otomatik giriş başarısız: ' + (err || res.code));`,
  `    const j = res.json();`,
  `    pm.collectionVariables.set(role + 'Token', j.accessToken);`,
  `    pm.collectionVariables.set(role + 'TokenExp', String(Date.now() + j.expiresIn * 1000));`,
  `    pm.collectionVariables.set('token', j.accessToken);`,
  `  });`,
  `}`,
];

const status = (...codes) => `pm.test('durum ${codes.join(' / ')}', () => pm.expect(pm.response.code).to.be.oneOf([${codes.join(', ')}]));`;
const problem = `pm.test('RFC 7807 problem+json', () => { pm.expect(pm.response.headers.get('content-type')).to.include('problem+json'); pm.expect(pm.response.json()).to.have.property('code'); });`;
const cid = `pm.test('correlation-id döner', () => pm.expect(pm.response.headers.get('x-correlation-id')).to.be.a('string'));`;

/** r(ad, metot, yol, {body, headers, tests, pre, noauth, query}) */
function r(name, method, path, o = {}) {
  const [p, qs] = path.split('?');
  const item = {
    name,
    event: [],
    request: {
      method,
      header: Object.entries(o.headers ?? {}).map(([key, value]) => ({ key, value })),
      url: {
        raw: `{{baseUrl}}/api${path}`,
        host: ['{{baseUrl}}'],
        path: ['api', ...p.split('/').filter(Boolean)],
        ...(qs ? { query: qs.split('&').map((kv) => ({ key: kv.split('=')[0], value: kv.split('=')[1] ?? '' })) } : {}),
      },
      ...(o.description ? { description: o.description } : {}),
    },
  };
  if (o.noauth) item.request.auth = { type: 'noauth' };
  if (o.body !== undefined) {
    item.request.header.push({ key: 'content-type', value: 'application/json' });
    item.request.body = { mode: 'raw', raw: JSON.stringify(o.body, null, 2) };
  }
  if (o.pre) item.event.push({ listen: 'prerequest', script: { type: 'text/javascript', exec: [].concat(o.pre) } });
  item.event.push({ listen: 'test', script: { type: 'text/javascript', exec: [cid, ...[].concat(o.tests ?? [])] } });
  return item;
}

function folder(name, description, items, role) {
  return {
    name,
    description,
    item: items,
    ...(role ? { event: [{ listen: 'prerequest', script: { type: 'text/javascript', exec: tokenScript(role) } }] } : {}),
  };
}

const idem = { 'Idempotency-Key': '{{$guid}}' };

const folders = [
  folder('01 Kimlik (herkese açık)', 'Giriş ve kayıt. Token gerektirmez; gateway bu uçlara sıkı rate limit uygular.', [
    r('Giriş (USER)', 'POST', '/v1/auth/login', {
      noauth: true,
      body: { email: '{{userEmail}}', password: '{{userPassword}}' },
      tests: [status(200), `pm.test('JWT ve rol döner', () => { const j = pm.response.json(); pm.expect(j.tokenType).to.eql('Bearer'); pm.expect(j.user.role).to.eql('USER'); });`],
    }),
    r('Giriş: yanlış parola → 401', 'POST', '/v1/auth/login', { noauth: true, body: { email: '{{userEmail}}', password: 'yanlis-parola-1' }, tests: [status(401), problem] }),
    r('Kayıt (yeni kullanıcı)', 'POST', '/v1/auth/register', {
      noauth: true,
      pre: `pm.collectionVariables.set('newEmail', 'pm-' + Date.now() + '@cuzdan.dev');`,
      body: { email: '{{newEmail}}', password: 'Postman123', fullName: 'Postman Deneme' },
      tests: [status(201), `pm.test('yeni kullanıcı USER rolünde', () => pm.expect(pm.response.json().user.role).to.eql('USER'));`],
    }),
    r('Kayıt: zayıf parola → 400', 'POST', '/v1/auth/register', { noauth: true, body: { email: 'zayif@cuzdan.dev', password: 'kisa', fullName: 'X' }, tests: [status(400), problem] }),
  ]),
  folder('02 Kullanıcı: cüzdan', 'USER rolü (Ayşe). v1 ve v2 aynı veriyi farklı sözleşmeyle döner.', [
    r('Profilim', 'GET', '/v1/auth/me', { tests: [status(200), `pm.test('e-posta', () => pm.expect(pm.response.json().email).to.eql(pm.collectionVariables.get('userEmail')));`] }),
    r('Cüzdanım v1 (ondalık TL, kullanımdan kalkıyor)', 'GET', '/v1/wallets/me', {
      tests: [status(200), `pm.test('v1: bakiye sayı', () => pm.expect(pm.response.json().balance).to.be.a('number'));`, `pm.test('Deprecation başlığı', () => pm.expect(pm.response.headers.has('deprecation')).to.be.true);`],
    }),
    r('Cüzdanım v2 (kuruş + para nesnesi)', 'GET', '/v2/wallets/me', {
      tests: [status(200), `const j = pm.response.json(); pm.test('v2: tamsayı kuruş', () => pm.expect(Number.isInteger(j.balance.amountMinor)).to.be.true); pm.collectionVariables.set('userWalletId', j.id); pm.collectionVariables.set('userBalance', j.balance.amountMinor);`],
    }),
    r('Hesap hareketlerim', 'GET', '/v1/wallets/me/operations?limit=10', { tests: [status(200)] }),
    r('Alıcı hesabı sorgula', 'GET', '/v1/wallets/lookup/CZ10000003', { tests: [status(200), `pm.test('maskeli ad döner', () => pm.expect(pm.response.json().ownerName).to.be.a('string'));`] }),
    r('Olmayan hesap → 404', 'GET', '/v1/wallets/lookup/CZ99999999', { tests: [status(404), problem] }),
  ], 'user'),
  folder('03 Kullanıcı: transfer (saga)', 'Prefer: wait=10 ile yanıt saga bitince döner. Idempotency-Key her istekte yeni üretilir; tekrar isteği aynı anahtarı kullanır.', [
    r('Transfer v2 → COMPLETED', 'POST', '/v2/transfers', {
      pre: [`pm.collectionVariables.set('idemKey', pm.variables.replaceIn('{{$guid}}'));`, `pm.collectionVariables.set('cid', 'pm-' + pm.variables.replaceIn('{{$guid}}'));`],
      headers: { 'Idempotency-Key': '{{idemKey}}', Prefer: 'wait=10', 'x-correlation-id': '{{cid}}' },
      body: { toAccountNo: 'CZ10000003', amountMinor: 1250, description: 'Postman v2' },
      tests: [
        status(200, 202),
        `const j = pm.response.json(); pm.collectionVariables.set('transferId', j.id);`,
        `pm.test('saga tamamlandı', () => pm.expect(j.status).to.eql('COMPLETED'));`,
        `pm.test('saga adımları görünür', () => pm.expect(j.saga.steps.map(s => s.step)).to.include.members(['FRAUD_CHECK', 'DEBIT_SENDER', 'CREDIT_RECEIVER']));`,
        `pm.test('korelasyon ID transfere işlendi', () => pm.expect(j.correlationId).to.eql(pm.collectionVariables.get('cid')));`,
      ],
    }),
    r('Aynı Idempotency-Key ile tekrar → aynı transfer', 'POST', '/v2/transfers', {
      headers: { 'Idempotency-Key': '{{idemKey}}', Prefer: 'wait=10' },
      body: { toAccountNo: 'CZ10000003', amountMinor: 1250, description: 'Postman v2' },
      tests: [status(200), `pm.test('aynı transfer id', () => pm.expect(pm.response.json().id).to.eql(pm.collectionVariables.get('transferId')));`, `pm.test('Idempotent-Replayed başlığı', () => pm.expect(pm.response.headers.get('idempotent-replayed')).to.eql('true'));`],
    }),
    r('Transfer v1 (ondalık tutarlı yanıt)', 'POST', '/v1/transfers', {
      headers: { ...idem, Prefer: 'wait=10' },
      body: { toAccountNo: 'CZ10000003', amountMinor: 500, description: 'Postman v1' },
      tests: [status(200, 202), `pm.test('v1: amount ondalık TL', () => pm.expect(pm.response.json().amount).to.eql(5));`],
    }),
    r('Kapalı hesaba transfer → telafi (ROLLED_BACK)', 'POST', '/v2/transfers', {
      headers: { ...idem, Prefer: 'wait=10' },
      body: { toAccountNo: 'CZ10000004', amountMinor: 700, description: 'Telafi senaryosu' },
      tests: [
        status(200, 202),
        `const j = pm.response.json(); pm.collectionVariables.set('rolledBackId', j.id);`,
        `pm.test('ROLLED_BACK', () => pm.expect(j.status).to.eql('ROLLED_BACK'));`,
        `pm.test('telafi adımı çalıştı', () => pm.expect(j.saga.compensated).to.be.true);`,
      ],
    }),
    r('Geçersiz tutar → 400', 'POST', '/v2/transfers', { headers: idem, body: { toAccountNo: 'CZ10000003', amountMinor: -1 }, tests: [status(400), problem] }),
    r('Idempotency-Key yok → 400', 'POST', '/v2/transfers', { body: { toAccountNo: 'CZ10000003', amountMinor: 100 }, tests: [status(400), problem] }),
    r('Transferlerim v1', 'GET', '/v1/transfers', { tests: [status(200)] }),
    r('Transferlerim v2 (imleçli)', 'GET', '/v2/transfers?limit=5', { tests: [status(200), `pm.test('items dizisi', () => pm.expect(pm.response.json().items).to.be.an('array'));`] }),
    r('Transfer ayrıntısı v1', 'GET', '/v1/transfers/{{transferId}}', { tests: [status(200)] }),
    r('Transfer ayrıntısı v2 (saga adımlarıyla)', 'GET', '/v2/transfers/{{rolledBackId}}', {
      tests: [status(200), `pm.test('REFUND_SENDER telafi adımı', () => pm.expect(pm.response.json().saga.steps.some(s => s.step === 'REFUND_SENDER' && s.compensation)).to.be.true);`],
    }),
    r('Bildirimlerim', 'GET', '/v1/notifications', { tests: [status(200)] }),
  ], 'user'),
  folder('04 Yetki kontrolleri', 'Token yoksa 401, USER admin ucuna giderse 403. İç uçlar gateway üzerinden hiç görünmez.', [
    r('Token yok → 401', 'GET', '/v2/wallets/me', { noauth: true, tests: [status(401), problem] }),
    r('USER → admin ucu 403', 'GET', '/v1/admin/transfers', { tests: [status(403), problem] }),
    r('İç uç dışarı kapalı → 404', 'GET', '/internal/wallets/by-account/CZ10000002', { tests: [status(404)] }),
  ], 'user'),
  folder('05 Admin: cüzdan ve defter', 'ADMIN rolü. Para yükleme idempotent; defter doğrulama çift taraflı kaydın tutarlılığını denetler.', [
    r('Kullanıcılar', 'GET', '/v1/admin/users?limit=20', { tests: [status(200)] }),
    r('Cüzdanlar', 'GET', '/v1/admin/wallets?limit=20', { tests: [status(200)] }),
    r('Para yükle (idempotent)', 'POST', '/v1/admin/wallets/10000000-0000-4000-8000-000000000002/deposit', {
      headers: idem,
      body: { amountMinor: 100 },
      tests: [status(200), `pm.test('bakiye döner', () => pm.expect(pm.response.json().balance.amountMinor).to.be.a('number'));`],
    }),
    r('Cüzdan durumunu değiştir (Zeynep: CLOSED)', 'PATCH', '/v1/admin/wallets/10000000-0000-4000-8000-000000000004/status', {
      body: { status: 'CLOSED' },
      tests: [status(200), `pm.test('CLOSED', () => pm.expect(pm.response.json().status).to.eql('CLOSED'));`],
    }),
    r('Defteri doğrula', 'GET', '/v1/admin/ledger/verify', {
      tests: [status(200), `const j = pm.response.json(); pm.test('defter dengeli ve bakiyelerle uyumlu', () => pm.expect(j.ok).to.be.true);`],
    }),
    r('Defter kayıtları (transfere göre)', 'GET', '/v1/admin/ledger/entries?transferId={{transferId}}', {
      tests: [status(200), `pm.test('borç ve alacak satırlarının toplamı 0', () => pm.expect(pm.response.json().items.reduce((s, e) => s + e.amountMinor, 0)).to.eql(0));`],
    }),
  ], 'admin'),
  folder('06 Admin: transfer, hata enjeksiyonu, bütünlük', 'Canlı demoda hata enjeksiyonu ile telafi gösterilir; bütünlük testi binlerce transferi rastgele hatalarla koşup değişmezleri denetler.', [
    r('Tüm transferler', 'GET', '/v1/admin/transfers?limit=20', { tests: [status(200)] }),
    r('Hata enjeksiyonu: oku', 'GET', '/v1/admin/fault-injection', { tests: [status(200)] }),
    r('Hata enjeksiyonu: kapat', 'PUT', '/v1/admin/fault-injection', { body: { step: 'NONE', mode: 'ONCE' }, tests: [status(200)] }),
    r('Bütünlük testi başlat (küçük)', 'POST', '/v1/admin/integrity-tests', {
      body: { count: 50, concurrency: 8, faultProbability: 0.2 },
      tests: [status(202, 409), `if (pm.response.code === 202) pm.collectionVariables.set('integrityId', pm.response.json().id);`],
    }),
    r('Bütünlük testi durumu', 'GET', '/v1/admin/integrity-tests/{{integrityId}}', { tests: [status(200), `pm.test('aşama bilgisi', () => pm.expect(pm.response.json().phase).to.be.a('string'));`] }),
    r('Bütünlük testi koşuları', 'GET', '/v1/admin/integrity-tests', { tests: [status(200)] }),
  ], 'admin'),
  folder('07 Admin: gözlemlenebilirlik', 'Merkezi loglar, olaylar ve korelasyon ID ile uçtan uca iz.', [
    r('Olaylar', 'GET', '/v1/admin/events?limit=20', { tests: [status(200)] }),
    r('Loglar (servise göre)', 'GET', '/v1/admin/logs?service=transfer-service&limit=20', { tests: [status(200)] }),
    r('İz: korelasyon ID ile', 'GET', '/v1/admin/traces/{{cid}}', {
      tests: [status(200), `pm.test('birden fazla servis aynı ID ile log yazmış', () => { const j = pm.response.json(); const s = new Set((j.logs || []).map(l => l.service)); pm.expect(s.size).to.be.above(1); });`],
    }),
    r('İstatistikler', 'GET', '/v1/admin/stats', { tests: [status(200)] }),
  ], 'admin'),
  folder('08 Canlı akış (SSE)', 'Server-Sent Events: bağlantı açık kalır. Postman\'de elle açılır; newman koşusuna dahil edilmez.', [
    r('Saga olay akışı', 'GET', '/v1/events/stream', { headers: { Accept: 'text/event-stream' } }),
  ], 'admin'),
];

const collection = {
  info: {
    name: 'Dijital Cüzdan API (gateway)',
    description: 'Tüm istekler gateway üzerinden (/api). Token klasör düzeyinde otomatik alınır ve süresi dolana dek önbellekte tutulur. Koşu: npm run test:postman',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}', type: 'string' }] },
  variable: [
    ['baseUrl', 'http://localhost:8080'],
    ['userEmail', 'ayse@cuzdan.dev'],
    ['userPassword', 'Demo1234!'],
    ['adminEmail', 'admin@cuzdan.dev'],
    ['adminPassword', 'Admin123!'],
    ['token', ''],
  ].map(([key, value]) => ({ key, value })),
  item: folders,
};

writeFileSync(new URL('../postman/cuzdan.postman_collection.json', import.meta.url), JSON.stringify(collection, null, 2) + '\n');
console.log(`${folders.reduce((n, f) => n + f.item.length, 0)} istek, ${folders.length} klasör yazıldı`);
