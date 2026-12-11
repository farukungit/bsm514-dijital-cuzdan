# Test Tablosu

Testler altı katmanda koşar. Hepsi gateway'in dışından, gerçek sisteme karşı ya da saf birim olarak çalışır. CI her push'ta ilk dördünü koşar (`.github/workflows/ci.yml`).

| Katman | Komut | Ne doğrular | Sayı |
|---|---|---|---|
| Birim | `npm test` | Para aritmetiği, defter, fraud kuralları, gateway yönlendirme/hız sınırı/devre kesici/bulkhead, saga durum makinesi ve telafi | 33 test (domain 12, gateway-dayanıklılık 7, saga 14) |
| Uçtan uca | `npm run test:e2e` | Çalışan sistem, yalnız `localhost:8080/api` üzerinden: kimlik, roller, sürümler, transfer, idempotency, telafi, iz | 12 test |
| Sözleşme (Postman) | `npm run test:postman` | Koleksiyondaki her uç: durum kodu, şema, otomatik token | 110 doğrulama |
| Bütünlük | `scripts/integrity-run.sh 1000 16 0.15` | 1000 eşzamanlı transfer, %15 rastgele hata (öncesi/sonrası), 8 değişmez | 1 koşu, 8 değişmez |
| Kaos gösterimi | `scripts/kaos-demo.sh` | Hata enjeksiyonu ve gerçek servis kesintisi altında saga, sonunda defter denetimi | 6 senaryo + defter |
| Yük (k6) | `loadtest/calistir.sh` | Okuma ve uçtan uca saga gecikmesi, 4 kademe, eşikler; ayrıntı [ölçüm.md](ölçüm.md) | 4 kademe |

## Test senaryoları (test case tablosu)

Gerçekleşen sütunu, 11 Aralık 2026'da yerel `docker compose up --build` ortamında alınan çıktılardır. Aynı senaryolar CI'da da koşar.

| No | Senaryo | Ön koşul | Adımlar | Beklenen | Gerçekleşen | Sonuç |
|---|---|---|---|---|---|---|
| TC-01 | Geçerli giriş | Seed kullanıcı ayse@cuzdan.dev | `POST /api/v1/auth/login` doğru parola | 200, RS256 imzalı `accessToken` | 200, token alındı | Geçti |
| TC-02 | Yanlış parola | — | Aynı uç, yanlış parola | 401, `application/problem+json` | 401, `UNAUTHORIZED` (problem+json) | Geçti |
| TC-03 | Rol denetimi | USER ve ADMIN tokenları | USER ile `GET /api/v1/admin/wallets` | Tokensız 401, USER 403, ADMIN 200 | 401 / 403 / 200 | Geçti |
| TC-04 | İç uçlar kapalı | — | Gateway üzerinden `/internal/...` ve `../` yol denemesi | 404, servise iletilmez | 404 | Geçti |
| TC-05 | v1/v2 yan yana | Giriş yapmış kullanıcı | `GET /api/v1/wallets/me`, `GET /api/v2/wallets/me` | v1 ondalık bakiye + `Deprecation`/`Sunset` başlıkları; v2 kuruş + para nesnesi | İkisi de doğru biçimde | Geçti |
| TC-06 | Başarılı transfer | Gönderenin bakiyesi yeterli | `POST /api/v2/transfers` + `Idempotency-Key` + `Prefer: wait=10` | `COMPLETED`, iki bakiye tutar kadar değişir | `COMPLETED`, bakiyeler doğru | Geçti |
| TC-07 | Idempotency | TC-06 sonrası | Aynı anahtarla aynı istek tekrar | Aynı transfer döner, para bir kez çekilir | Aynı id, bakiye tek kez düştü | Geçti |
| TC-08 | Telafi (saga) | Alıcı hesap kapalı (CZ10000004) | Kapalı hesaba transfer | Borç → alacak reddi (422) → iade, `ROLLED_BACK`, gönderen bakiyesi değişmez | `ROLLED_BACK`, adımlar `DEBIT✓ CREDIT✗ ↺REFUND✓` | Geçti |
| TC-09 | Yetersiz bakiye | Bakiyeden büyük tutar | Transfer | `FAILED`, telafi yok, para hareketi yok | `FAILED`, `INSUFFICIENT_FUNDS` | Geçti |
| TC-10 | Girdi doğrulama | — | Olmayan hesap, negatif/kesirli tutar | 404 / 400 | 404 / 400 `VALIDATION_ERROR` | Geçti |
| TC-11 | Fraud limiti | — | 20.000,01 TL transfer | `FAILED`, `FRAUD_REJECTED` | Birim testte sınır 20.000,00 geçti, 20.000,01 reddedildi | Geçti |
| TC-12 | Geçici hata | Enjeksiyon `CREDIT_RECEIVER` · `ONCE` | Transfer | Aynı idempotency anahtarıyla yeniden deneme, `COMPLETED`, para bir kez yazılır | `CREDIT✗ → CREDIT✓ → COMPLETE✓` | Geçti |
| TC-13 | Sunucusuz fonksiyon kapalı | `docker compose stop fraud-check` | Transfer | Fail-closed: 3 deneme sonra `FAILED`, para hareketi yok | `FRAUD_UNAVAILABLE`, `FAILED` | Geçti |
| TC-14 | Servis saga ortasında donuyor | `docker compose pause wallet-service` 202'den hemen sonra | Transfer, sonra `unpause` | Saga takılı kalmaz; kurtarma döngüsü aynı anahtarlarla tamamlar ya da telafi eder | Borç denemesi zaman aşımı ×2, çözülünce `COMPLETED` | Geçti |
| TC-15 | İz sürme | — | `X-Correlation-Id` ile transfer, `GET /api/v1/admin/traces/{id}` | Gateway → transfer → wallet → fraud → audit kayıtları tek id altında | Tüm servislerin logları görüldü | Geçti |
| TC-16 | Defter bütünlüğü | Tüm testlerden sonra | `GET /api/v1/admin/ledger/verify` | Toplam = 0, dengesiz yevmiye 0, bakiye = defter | `ok: true`, toplam 0 | Geçti |
| TC-17 | Eşzamanlılık ve hata altında bütünlük | Boş test hesapları | 1000 transfer, 16 paralel, %15 rastgele hata | 8 değişmezin hepsi sağlanır | `PASSED` (CI) | Geçti |

## Bütünlük testinin 8 değişmezi

| Kod | Değişmez |
|---|---|
| ALL_TERMINAL | Her transfer `COMPLETED` / `ROLLED_BACK` / `FAILED` durumuna ulaştı |
| MONEY_CONSERVED | Test öncesi ve sonrası cüzdanlardaki toplam para eşit |
| NO_NEGATIVE_BALANCE | Hiçbir bakiye eksiye düşmedi |
| LEDGER_BALANCED | Her yevmiye kaydı dengeli, defter toplamı 0, her bakiye defter toplamına eşit |
| TRANSIT_EMPTY | Transit hesapta asılı para kalmadı |
| COMPLETED_DOUBLE_SIDED | Tamamlanan her transferde borç = alacak = tutar |
| COMPENSATED_NET_ZERO | Telafi edilen transferlerde iade = borç, alacak yok |
| FAILED_NO_MOVEMENT | Başarısız transferlerde hiç para hareketi yok |

Bu test iki gerçek hata yakaladı. İkisi de [KARARLAR.md](KARARLAR.md) H1 ve H2'de anlatılıyor: alacak zaman aşımında yanlışlıkla telafiye geçilmesi ve belirsiz denemeden sonra gelen kesin redde güvenilmesi.

## Otomatik testlerin listesi

**Birim: saga** (`tests/unit/saga.test.ts`)
mutlu yol · fraud reddi · yetersiz bakiye (yeniden denenmez) · alıcı kapalı → telafi · geçici ağ hatası yeniden denenir, tek kez uygulanır · enjekte geçici hata (ONCE) yeniden denenir, kesin hata (ALWAYS) telafiye götürür · alacak yanıtı kaybolursa ileri kurtarma · belirsiz denemeden sonra kesin hata uzlaştırma sorgusuyla çözülür · belirsizlik kurtarma turları arasında kaybolmaz · belirsiz ve yazılmamış borç boş iade ile kapanır · telafi geçici başarısızlıkta vazgeçilmez · eşzamanlı ikinci başlatma aynı çalışmayı döner · terminal durumlardan çıkış yok · hata sınıflandırma (4xx kesin, 5xx geçici)

**Birim: alan** (`tests/unit/domain.test.ts`)
fraud: normal onay, tek işlem limiti sınırı, günlük limit, dakikalık hız kuralı, kendine transfer · para: kayan nokta olmadan kuruşa çevirme, 0,10 + 0,20 = 0,30, biçim tr-TR · defter: her hareket sıfır toplamlı, transit hesap akışı · parola: doğrulama ve tuz

**Birim: gateway dayanıklılık** (`tests/unit/gateway-resilience.test.ts`)
sürümlü yönlendirme · açık/hassas/admin yol işaretleri · iç uçlar ve yol geçişi kapalı · hız sınırı penceresi · devre kesici aç/yarı açık/kapa · iş kuralı reddi devreyi açmaz · bulkhead eşzamanlılık ve kuyruk taşması (503)

**Uçtan uca** (`tests/e2e/api.e2e.test.ts`)
TC-01…TC-10, TC-15 ve TC-16, yukarıdaki tabloyla birebir.
