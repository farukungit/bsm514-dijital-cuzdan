# Yük Ölçümü (k6)

Okuma yolunun ve uçtan uca transferin artan yük altındaki davranışı. Darboğaz nerede, ve sistem aşırı yükte nasıl bozuluyor?

## Yöntem

- Araç: k6 (`grafana/k6` imajı). Betik: `loadtest/yuk.js`, çalıştırıcı: `loadtest/calistir.sh`.
- k6, compose ağının içinden `gateway:8080`'e bağlanır. Her istek gerçek yoldan geçer: gateway → JWT doğrulama → servis → veritabanı.
- Aynı anda iki senaryo koşar, ikisi de `constant-arrival-rate` (açık model; yanıt yavaşlasa da gelen yük azalmaz):
  - **okuma**: `GET /api/v2/wallets/me`.
  - **transfer**: `POST /api/v2/transfers` ve `Prefer: wait=10`. Yanıt saga bitince döner. Yanıt süresi = fraud kontrolü + borç + alacak + tamamlama, yani **saganın uçtan uca süresi**.
- `setup()` her koşuda taze kullanıcılar açar (kayıt → cüzdan olayla açılır → yönetici ₺10.000 yükler). Fraud kuralı bir göndericiye dakikada en fazla 5 transfer izin verir. Göndericiler sırayla dağıtıldığından kullanıcı başına hız dakikada 2–3 kalır: ölçülen şey sistem, iş kuralı reddi değil.
- Ölçüm profili: demo için konan iki yapay sınır kapatıldı.
  - `DEMO_STEP_DELAY_MS=0`: arayüzde adımlar görülsün diye her adıma eklenen 600 ms bekleme yok.
  - `RATE_LIMIT_PER_MIN=1000000`: tüm yük tek IP'den geldiğinden, açık kalsaydı gateway hız sınırını ölçerdik.

  Fraud limitleri, devre kesici, bulkhead, zaman aşımları ve yeniden deneme olduğu gibi kaldı.
- Ortam: tek dizüstü bilgisayar, Windows 11 + Docker Desktop (WSL2), 12 mantıksal çekirdek, Docker'a 11,5 GiB bellek. Yük üreticisi de aynı makinede. Sonuçlar bu makineye özgüdür. Mutlak değerlerden çok **kademeler arası eğilim** anlamlıdır.
- Her kademe 60 sn. Tarih: 11 Aralık 2026.

```bash
DURATION=60s USERS=200 READ_RPS=200 TX_PER_MIN=600 bash loadtest/calistir.sh k2-orta
bash loadtest/calistir.sh --geri    # demo profiline dön
```

## Sonuçlar

| Kademe | Okuma hedefi | Transfer hedefi | Okuma p50 / p95 / p99 | Saga p50 / p95 / p99 | Başarılı transfer | Okuma hatası | Düşen iterasyon |
|---|---|---|---|---|---|---|---|
| K1 temel | 50/sn | 2/sn | 3,8 / 5,3 / 7,5 ms | 70 / 138 / 161 ms | 120 / 120 (%100) | 0 / 3.001 | 0 |
| K2 orta | 200/sn | 10/sn | 3,3 / 5,6 / 11,1 ms | 65 / 689 / 2.440 ms | 596 / 596 (%100) | 0 / 12.001 | 5 |
| K3 yüksek | 400/sn | 20/sn | 4,5 / 22,4 / 56,3 ms | 79 / 206 / 355 ms | 1.200 / 1.200 (%100) | 0 / 23.980 | 21 |
| K4 kırılma | 800/sn | 40/sn | 281 / 364 / 413 ms | 586 / 1.570 / 3.070 ms | 2.302 / 2.350 (%98,0) | 0 / 39.712 | 8.340 |

Eşikler (`loadtest/yuk.js`):
- okuma p95 < 250 ms;
- okuma hata oranı < %1;
- saga p95 < 3 sn;
- transfer başarısı > %99.

K1–K3 dört eşiği de geçti. K4 iki eşiği aştı: okuma p95 364 ms, transfer başarısı %98.

Her koşudan sonra `GET /api/v1/admin/ledger/verify`: **dengeli**. 14.464 yevmiye, dengesiz kayıt 0, defter toplamı 0, bakiye–defter uyuşmazlığı 0.

## Yorum

**Okuma yolu** 400 istek/sn'ye kadar düz: p50 ≈ 4 ms. Bu yol gateway'de JWT doğrulaması (JWKS önbellekte, ağ çağrısı yok) ve tek bir indeksli sorgudan ibaret. K4'te gecikmenin 280 ms'ye sıçraması sunucu tarafında bir doygunluk değil. Yük üreticisi 200 sanal kullanıcı tavanına dayandı ve 8.340 iterasyonu hiç gönderemedi. Okuma hatası yine sıfır. k6, 12 konteynerle aynı makinede koştuğundan bu kademede istemci ile sunucu aynı çekirdekler için yarışıyor.

**Transfer yolu** 20 transfer/sn'ye kadar p50 ≈ 70–80 ms ile tamamlanıyor. Bu süre, bir fraud çağrısı ve üç cüzdan işlemi içeriyor. Her cüzdan işlemi kendi veritabanı işleminde yapılıyor: transfer başına advisory lock, iyimser sürüm denetimi ve çift kayıt yazımı.

K2'deki uzun kuyruk (p99 2,4 sn) K3'te daha yüksek yükte tekrarlanmadı. Bu yüzden bir kapasite sınırı olarak değil, ısınma etkisi olarak değerlendiriyoruz: gateway ve transfer-service ölçüm profiliyle yeni başlatılmıştı. Kesin sonuç için kademeler tekrarlanmalı.

**Darboğaz fraud fonksiyonu.** Lambda Runtime Interface Emulator aynı anda yalnız bir çağrı işler. Bu yüzden transfer-service önünde eşzamanlılığı 1 olan bir bulkhead var (K7, H4). 40 transfer/sn'de emülatör yük altında bağlantı düşürmeye başladı. Adım geçmişine göre fraud çağrılarının 12'si `fetch failed` ile, 1'i 3 sn zaman aşımıyla bitti. 3 hata eşiği aşılınca devre kesici açıldı. Sonraki 137 deneme fonksiyona hiç gitmeden, ortalama 0,24 sn'de reddedildi. Açık devre süresince gelen 48 transfer **fail-closed** reddedildi (`FAILED`, `FRAUD_UNAVAILABLE`). Bu transferlerde hiç para hareket etmedi, defter dengede kaldı.

Aşırı yükte sistem yavaşlayıp her şeyi kaybetmedi. Kontrol edilemeyen transferleri hızla ve güvenli tarafta reddetti, kalanları tamamladı. Tasarlanan bozulma biçimi buydu.

Gerçek AWS Lambda'da fonksiyon eşzamanlılığı istekle birlikte ölçeklenir. Bulkhead sınırı `FRAUD_CONCURRENCY` ile yükseltildiğinde bu darboğaz kalkar. Sonraki sınır büyük olasılıkla cüzdan veritabanındaki satır kilitleri olur: aynı cüzdana eşzamanlı yazımlar sıraya girer.

## Sınırlar

- Tek makine ölçümü. Yük üreticisi ölçülen sistemle kaynak paylaşıyor. K4'teki okuma gecikmesinin bir kısmı bundan kaynaklanıyor.
- Her kademe bir kez koşuldu. Kuyruk yüzdelikleri (p99) koşudan koşuya değişebilir.
- Yazma yükü, sıcak nokta (aynı cüzdana yoğun yazım) içermiyor. Göndericiler 60–800 kullanıcıya dağıtıldı.
