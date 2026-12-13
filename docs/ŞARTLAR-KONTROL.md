# Şartlar Kontrol Listesi

Proje yönergesindeki her şart, karşılandığı yer ve kanıt. "Kanıt" sütunundaki her şey çalışan sistemde ya da CI'da tekrar üretilebilir.

| # | Şart | Karşılandığı yer | Kanıt |
|---|---|---|---|
| 1 | En az 3 mikroservis, her birinin ayrı veritabanı | auth, wallet, transfer, audit servisleri ve auth-db, wallet-db, transfer-db, audit-db (`docker-compose.yml`) | `docker compose ps`: 4 servis, 4 PostgreSQL |
| 2 | API Gateway, JWT doğrulaması | `services/gateway`: RS256 JWT, JWKS'ten açık anahtar, rol denetimi, hız sınırı, correlation-id | e2e "token yoksa 401, USER admin ucuna 403, ADMIN 200" |
| 3 | Asenkron iletişim (RabbitMQ) | `UserRegistered` → cüzdan açılışı; transfer olayları → audit/bildirim; merkezi loglar. Outbox ve DLQ (`packages/common/src/outbox.ts`, `rabbit.ts`) | e2e "yeni kullanıcı kaydolur, cüzdanı olaylarla oluşturulur"; RabbitMQ paneli |
| 4 | Saga deseni, telafi, sıra diyagramı | Orkestrasyonlu saga `services/transfer-service/src/saga.ts`; diyagram [MIMARI.md](MIMARI.md) | e2e "alıcı hesap kapalı: telafi ile ROLLED_BACK"; 14 saga birim testi; kaos senaryoları 3 ve 6 |
| 5 | Sunucusuz fonksiyon, compose içinde | `functions/fraud-check`: Lambda handler, AWS Lambda RIE imajı | `docker compose ps fraud-check`; kaos senaryosu 4 (fail-closed) |
| 6 | Tek komutla çalışma, healthcheck | `docker compose up --build`; her konteynerde healthcheck, `depends_on: service_healthy` | CI: `docker compose up -d --build --wait` |
| 7 | OpenAPI, design-first | `openapi/*.yaml`; rotalar `operationId` ile bağlanır, şema ile doğrulanır; tipler üretilir | CI: Redocly lint + "üretilen tipler güncel mi" adımı; Swagger UI `localhost:8080/docs/` |
| 8 | Roller (USER / ADMIN) | Gateway `/admin/` yollarında ADMIN ister; servisler rolü ve sahipliği tekrar denetler | e2e 401/403/200; Postman "04 Yetki kontrolleri" klasörü |
| 9 | API sürümleme (v1 ve v2 yan yana) | `/v1` ondalık TL + `Deprecation`/`Sunset`/`Link`; `/v2` kuruş + para nesnesi | e2e "v1 ondalık bakiye, v2 kuruş + para nesnesi döner" |
| 10 | Postman koleksiyonu, otomatik token | `postman/cuzdan.postman_collection.json` (OpenAPI'den üretilir); giriş isteği tokenı koleksiyon değişkenine yazar | CI: newman, 110 doğrulama |
| 11 | CI (GitHub Actions): derleme ve test | `.github/workflows/ci.yml`: lint, tip kontrolü, derleme, birim, web, compose, e2e, newman, bütünlük | Actions sekmesi, son koşular yeşil |
| 12 | Test senaryoları tablosu (≥5) | [TEST-TABLOSU.md](TEST-TABLOSU.md): 17 senaryo | Tablo |
| 13 | En az 10 otomatik test | 33 birim + 12 uçtan uca + 110 Postman doğrulaması + bütünlük testi | `npm test`, `npm run test:e2e` |
| 14 | Merkezi loglama, correlation-id | JSON log → `cuzdan.logs` exchange → audit-service; `X-Correlation-Id` HTTP ve AMQP başlıklarında | e2e "correlation-id istekten saga loglarına kadar taşınır"; arayüz *Loglar ve iz* |
| 15 | Arayüz yalnız gateway üzerinden | `web/` (React + Vite, nginx); tek API adresi `VITE_API_URL=http://localhost:8080/api` | Tarayıcı ağ sekmesi: yalnız `:8080/api` istekleri |
| 16 | Kullanım senaryoları | [MIMARI.md](MIMARI.md): UC-1…UC-13 + diyagram | — |
| 17 | Durum diyagramı | [MIMARI.md](MIMARI.md): transfer durum makinesi (Mermaid `stateDiagram-v2`) | Kodla aynı geçiş tablosu (`saga.ts` `TRANSITIONS`, birim testi "terminal durumlardan çıkış yok") |
| 18 | Servis ayrıştırma gerekçesi | [MIMARI.md](MIMARI.md) gerekçe tablosu; [KARARLAR.md](KARARLAR.md) | — |
| 19 | Senkron / asenkron tablosu | [MIMARI.md](MIMARI.md) | — |
| 20 | Mimari kararlar | [KARARLAR.md](KARARLAR.md): K1–K12 ve yakalanan hatalar H1–H4 | — |
| 21 | README | [../README.md](../README.md) | — |
| 22 | Canlı demo | Web arayüzü (Saga tiyatrosu, hata enjeksiyonu, defter doğrulama), `baslat.bat` / `baslat.sh` | `scripts/kaos-demo.sh` |
| 23 | Gizli bilgi depoda yok | `.env` izlenmiyor, `.env.example` var; JWT imza anahtarı auth-service açılışında üretilir (depoda anahtar yok) | `git ls-files` içinde `.env` yok |

## Şartların ötesinde

| Ek | Nerede | Kanıt |
|---|---|---|
| Çift kayıtlı defter | `services/wallet-service/src/ledger.ts`; transit ve dış dünya hesapları | `GET /api/v1/admin/ledger/verify`, arayüz *Çift kayıt defteri* |
| Bütünlük testi | `services/transfer-service/src/integrity.ts`; 1000 eşzamanlı transfer, rastgele hata, 8 değişmez | CI adımı; arayüz *Bütünlük testi* |
| Dayanıklılık | Devre kesici, bulkhead, zaman aşımı, üstel geri çekilmeli yeniden deneme, DLQ, ileri kurtarma, query-before-compensate, cancel-before-execute | Birim testleri; [KARARLAR.md](KARARLAR.md) H1–H4 |
| Hata enjeksiyonu | `PUT /api/v1/admin/fault-injection` (ONCE / ALWAYS / RANDOM, adım bazında) | Arayüz *Hata enjeksiyonu*; kaos senaryoları 2, 3, 6 |
| Kaos gösterimi | `scripts/kaos-demo.sh`: 6 senaryo (servis durdurma ve dondurma dahil) ve defter denetimi | Betiğin çıktısı |
| Canlı izleme | SSE ile bakiye ve bildirim; saga tiyatrosu ve canlı topoloji | Arayüz |
