# Dijital Cüzdan ve Para Transferi

BSM 514 dönem projesi. Mikroservis mimarisinde bir dijital cüzdan: kullanıcılar kayıt olur, cüzdanları olaylarla açılır, birbirlerine para gönderir. Transfer, orkestrasyonlu bir saga ile yürür ve telafi destekler. Her kuruş çift kayıtlı bir defterde izlenir.

![ci](https://github.com/farukungit/bsm514-dijital-cuzdan/actions/workflows/ci.yml/badge.svg)

**Durum: tamamlandı.** Proje 17 Aralık 2026'da canlı gösteriyle savunuldu.

- Proje raporu: [docs/SDYT_Proje_Raporu_Faruk_Musa.pdf](docs/SDYT_Proje_Raporu_Faruk_Musa.pdf)
- Savunma sunumu: [PDF](docs/sunum/SDYT_Savunma_Faruk_Musa.pdf) · [PowerPoint](docs/sunum/SDYT_Savunma_Faruk_Musa.pptx) (geçişler PowerPoint'te çalışır)

## Videolar

Aşağıdaki önizlemeler kendiliğinden oynar (sessiz, hafif hızlandırılmış). Tam videolar: [kurulum.mp4](https://github.com/farukungit/bsm514-dijital-cuzdan/raw/main/docs/video/kurulum.mp4) · [kullanim.mp4](https://github.com/farukungit/bsm514-dijital-cuzdan/raw/main/docs/video/kullanim.mp4) (tıklayınca iner).

### 1. Kurulum: indir → `baslat.bat` → localhost:3000

Terminal çıktısı gerçek bir taze kurulumdan alındı; derleme beklemesi hızlandırıldı, sağ üstteki sayaç gerçek süreyi gösterir.

![Kurulum](docs/video/kurulum.gif)

### 2. Kullanıcı: giriş, transfer, saga telafisi, 3D akış

![Kullanıcı turu](docs/video/kullanim-1.gif)

### 3. Yönetici: topoloji, transferler, hata enjeksiyonu, defter, iz, API belgeleri

![Yönetici turu](docs/video/kullanim-2.gif)

## Hızlı deneme (3 adım)

Gereken tek şey **Docker Desktop** (Windows / macOS) ya da Docker Engine + Compose (Linux). Node.js vb. kurmaya gerek yok.

1. **İndirin:** bu sayfada yeşil **Code → Download ZIP**, sonra ZIP'i bir klasöre açın.
   (ya da `git clone https://github.com/farukungit/bsm514-dijital-cuzdan.git`)
2. **Başlatın:** Docker Desktop açıkken
   - Windows: klasördeki **`baslat.bat`** dosyasına çift tıklayın.
   - macOS / Linux: klasörde `sh baslat.sh`
   - ya da her yerde: `docker compose up -d --build --wait`
3. **Açın:** http://localhost:3000. Giriş ekranındaki hızlı giriş düğmeleriyle (Ayşe, Mehmet, Yönetici) parola yazmadan girilir.

İlk başlatma imajları derlediği için 3–5 dakika sürer, sonrakiler saniyeler içinde açılır. Durdurmak için `durdur.bat` ya da `docker compose down`. 3000, 8080 ve 15672 portlarının boş olması gerekir.

**Kısa gezinti önerisi:**
- **Ayşe** ile girin → *Cüzdanım* sayfasından Mehmet'e (CZ10000003) para gönderin.
- *Saga Tiyatrosu* veya *Vitrin* sayfalarında **Telafi** senaryosunu oynatın: kapalı hesaba gönderilen para düşülür, alacak reddedilir ve otomatik iade edilir.
- **Yönetici** ile girin → *Hata enjeksiyonu*, *Bütünlük testi*, *Çift kayıt defteri*, *Loglar ve iz*.
- API belgeleri: http://localhost:8080/docs/

## Tek komutla çalıştırma

```bash
cp .env.example .env        # isteğe bağlı; varsayılanlar demo için yeterli
docker compose up --build   # tüm servisler healthcheck ile ayağa kalkar
```

| Adres | Ne |
|---|---|
| http://localhost:3000 | Web arayüzü (yalnız gateway'e konuşur) |
| http://localhost:8080/api | API gateway (tek giriş noktası) |
| http://localhost:8080/docs/ | OpenAPI belgeleri (Swagger UI) |
| http://localhost:15672 | RabbitMQ yönetim paneli (`cuzdan` / `.env` içindeki `RABBITMQ_PASSWORD`, varsayılan `cuzdan-dev-pass`) |

Demo kullanıcıları:

| E-posta | Parola | Rol | Hesap |
|---|---|---|---|
| admin@cuzdan.dev | `Admin123!` | ADMIN | CZ10000001 |
| ayse@cuzdan.dev | `Demo1234!` | USER | CZ10000002 |
| mehmet@cuzdan.dev | `Demo1234!` | USER | CZ10000003 |
| zeynep@cuzdan.dev | `Demo1234!` | USER | CZ10000004 (kapalı, telafi senaryosu için) |

## Mimari

```
tarayıcı ──▶ web (nginx) ┐
                         ▼
Postman / curl ──▶ gateway :8080 ──JWT (JWKS, RS256), rol, hız sınırı, correlation-id, v1/v2 yönlendirme
                         │
     ┌───────────────┬───┴───────────┬─────────────────┐
     ▼               ▼               ▼                 ▼
auth-service    wallet-service   transfer-service   audit-service
 (auth-db)       (wallet-db)      (transfer-db)      (audit-db)
     │               ▲  ▲            │  saga          ▲
     │  UserRegistered │  └── HTTP ───┤  orkestratörü  │
     └──▶ RabbitMQ ────┘              ▼                │
          (outbox)              fraud-check λ          │
             └────────── olaylar + merkezi loglar ─────┘
```

- **auth-service**: kayıt, giriş, RS256 JWT, JWKS ucu. `UserRegistered` olayını outbox ile yayınlar.
- **wallet-service**: cüzdanlar, bakiye, çift kayıtlı defter (transit ve dış dünya hesapları). Olayla cüzdan açar.
- **transfer-service**: transfer API'si ve saga orkestratörü. Adımlar: fraud kontrolü → borç → alacak → tamam. Hata olursa iade ile telafi eder. Ayrıca hata enjeksiyonu ve bütünlük testi burada.
- **audit-service**: tüm olayları ve tüm servislerin JSON loglarını RabbitMQ'dan toplar. İz sorgusu ve SSE canlı akış sunar.
- **fraud-check**: AWS Lambda biçiminde sunucusuz fonksiyon. Compose'da Lambda Runtime Interface Emulator ile çalışır. Limit, hız ve kendine transfer kurallarını uygular, erişilemezse fail-closed davranır.
- **gateway**: tek giriş noktası. JWT doğrulama, rol denetimi, hız sınırı, devre kesici ve bulkhead burada. İç uçları dışarı kapatır.

Her servisin kendi PostgreSQL veritabanı vardır. Servisler birbirinin veritabanına dokunmaz.

Ayrıntılar: [docs/MIMARI.md](docs/MIMARI.md) (kullanım senaryoları, durum ve sıra diyagramları, ayrıştırma gerekçesi, sync/async tablosu), [docs/KARARLAR.md](docs/KARARLAR.md) (mimari kararlar ve yakalanan hatalar).

## API

Tasarım önce sözleşmeyle yapıldı: `openapi/*.yaml`. Servisler rotaları bu dosyalardaki `operationId`'lerle bağlar ve istekleri şemaya göre doğrular. TypeScript tipleri `npm run gen:types` ile üretilir. CI, üretilen tiplerin güncel olup olmadığını denetler.

v1 ile v2 yan yana çalışır. v1 tutarları ondalık TL olarak döner ve `Deprecation`, `Sunset` ve `Link` başlıkları taşır. v2 tutarları kuruş cinsinden tam sayı olarak verir ve bir para nesnesiyle döner.

```bash
TOKEN=$(curl -s localhost:8080/api/v1/auth/login -H 'content-type: application/json' \
  -d '{"email":"ayse@cuzdan.dev","password":"Demo1234!"}' | jq -r .accessToken)

curl -s localhost:8080/api/v2/transfers -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -H "idempotency-key: $(uuidgen)" -H 'prefer: wait=10' \
  -d '{"toAccountNo":"CZ10000003","amountMinor":2500,"description":"kira payı"}'
```

`Prefer: wait=N` verilirse yanıt saga bitince 200 olarak gelir. Verilmezse transfer 202 ile kabul edilir, durumu sorgulanır ya da SSE ile izlenir.

Postman: `postman/cuzdan.postman_collection.json`. Koleksiyonun giriş isteği tokenı otomatik olarak değişkene yazar.

## Testler

```bash
npm ci
npm test                                   # birim (33)
npm run test:e2e                           # uçtan uca, çalışan sisteme karşı (12)
npm run test:postman                       # newman, tüm uçlar (110 doğrulama)
bash scripts/integrity-run.sh 1000 16 0.15 # 1000 transfer, %15 hata, 8 değişmez
bash scripts/kaos-demo.sh                  # hata enjeksiyonu + servis kesintisi, 6 senaryo
bash loadtest/calistir.sh                  # k6 yük testi (sonuçlar: docs/ölçüm.md)
```

Test senaryoları tablosu: [docs/TEST-TABLOSU.md](docs/TEST-TABLOSU.md).

CI (GitHub Actions) her push'ta şunları koşar: OpenAPI lint, tip kontrolü, derleme, birim testler, web derlemesi, `docker compose up --wait`, uçtan uca testler, newman ve bütünlük testi.

## Gözlemlenebilirlik

Her istek bir `X-Correlation-Id` taşır. Gateway üretir ya da istemciden gelen değeri kullanır. Bu kimlik servisler arası HTTP çağrılarına ve RabbitMQ mesaj başlıklarına aktarılır. Tüm servisler JSON log yazar. Loglar RabbitMQ üzerinden audit-service'te toplanır. Yönetici, `GET /api/v1/admin/traces/{correlationId}` ile bir isteğin bütün yolculuğunu tek ekranda görür. Web arayüzünde "İz" sayfası bunu gösterir.

## Dizinler

```
openapi/            sözleşmeler (design-first)
packages/common/    ortak kütüphane: logger, hata modeli, outbox, RabbitMQ, dayanıklılık, OpenAPI bağlama
services/*          gateway, auth, wallet, transfer, audit
functions/fraud-check  sunucusuz fonksiyon (Lambda RIE)
web/                React + Vite arayüz
tests/              birim ve uçtan uca testler
scripts/            tip/Postman üretimi, bütünlük ve kaos betikleri
docs/               proje raporu (PDF), savunma sunumu, videolar, mimari, kararlar, test tablosu, ölçüm
```
