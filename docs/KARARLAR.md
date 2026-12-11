# Mimari kararlar

Her karar kısa bir ADR (Architecture Decision Record) biçiminde: bağlam, karar, sonuç. Sonda geliştirme
sırasında bulunan ve tasarımı değiştiren hataların hikâyeleri var.

---

## K1. Saga: koreografi değil orkestrasyon

**Bağlam.** Transfer iki cüzdanı değiştirir. Cüzdanlar wallet-service'in veritabanında, transfer kaydı
transfer-service'te. Tek ACID transaction yok.

**Karar.** Merkezi bir orkestratör (transfer-service) kullanıldı. Saga durumu ve her adımın her denemesi
`transfers` ve `saga_steps` tablolarında kalıcı tutulur.

**Sonuç.**
- Akış tek dosyada okunur ([saga.ts](../services/transfer-service/src/saga.ts)); durum diyagramı koddaki `TRANSITIONS` tablosuyla birebir aynıdır.
- "Bu transfer şu an nerede?" sorusunun tek bir cevabı vardır; arayüzdeki adım şeridi buradan gelir.
- Telafi kararı tek yerde verilir. Koreografide her servis "başka biri başarısız oldu mu?" diye olay dinlemek zorunda kalırdı ve telafi zinciri dağınık olurdu.
- Bedeli: orkestratör kritik bileşendir. Çökerse açılışta ve 5 saniyede bir çalışan kurtarma döngüsü yarım sagaları kaldıkları durumdan sürdürür.

## K2. Para tam sayı kuruş olarak tutulur

**Karar.** Tüm tutarlar `BIGINT` kuruş. Kullanıcı girdisi kayan nokta kullanılmadan, metin olarak ayrıştırılır.

**Sonuç.** `0,10 + 0,20 = 0,30` tam olarak doğrudur (birim testi var). v2 API para nesnesi döner:
`{amountMinor, currency, formatted}`.

## K3. API sürümleme: v1 ve v2 yan yana

**Karar.**
- v1 ondalık tutar (`"amount": 12.5`) kullanır ve kullanımdan kalkıyor olarak işaretli: OpenAPI'de `deprecated: true`, yanıtta `Deprecation` ve `Sunset` başlıkları.
- v2 kuruş ve para nesnesi kullanır, saga adımlarını da döner.
- İkisi aynı servis içinde aynı alan mantığını paylaşır; yalnız sözleşme katmanı farklıdır.

**Sonuç.** Eski istemciler kırılmaz; yeni istemciler v2'ye geçer. Gateway yönlendirmesi `/v[12]/` desenini
aynı servise gönderir.

## K4. Design-first OpenAPI

**Karar.** Sözleşmeler ([openapi/](../openapi/)) koddan önce yazıldı.
- TypeScript tipleri bu sözleşmelerden üretilir (`npm run gen:types`).
- Servisler gelen istekleri çalışma anında aynı YAML'a göre doğrular.
- Redocly lint CI'da çalışır; CI ayrıca üretilen tiplerin güncel olduğunu da denetler.

**Sonuç.** Sözleşme ile kod ayrışamaz: sözleşme değişip tipler üretilmezse CI kırmızı olur.

## K5. Kimlik: RS256 JWT + JWKS, savunma derinliği

**Karar.**
- auth-service RS256 ile imzalar; açık anahtarı `/.well-known/jwks.json` ile yayınlar.
- Gateway her isteği doğrular ve rolü denetler.
- Servisler de token'ı ayrıca doğrular; gateway'e körü körüne güvenilmez.
- Servisler arası `/internal/*` uçları dışarıya hiç yönlendirilmez ve ek olarak paylaşılan bir anahtar ister.

**Sonuç.**
- Gizli anahtar yalnız auth-service'te.
- Anahtar dönüşü: bilinmeyen `kid` gelince JWKS yeniden çekilir.
- Yol geçişi denemeleri (`..`, `%2e`, `//`) gateway'de reddedilir (birim testi var).

## K6. Asenkron iletişim: transactional outbox + idempotent tüketici

**Bağlam.** "Veritabanına yaz, sonra kuyruğa yayınla" iki ayrı sistemdir; arada çökme olursa olay kaybolur.

**Karar.**
- Olay, iş verisiyle aynı transaction'da `outbox` tablosuna yazılır.
- Relay döngüsü olayı publisher confirm ile yayınlar.
- Tüketici `processed_messages` tablosuyla tekrarları eler.
- Üç kez başarısız olan mesaj `cuzdan.dead-letter` kuyruğuna gider.

**Sonuç.**
- En az bir kez teslim, etkisi tam bir kez.
- Örnek: kayıt sırasında wallet-service kapalıysa kullanıcı yine kaydolur; servis açılınca `user.registered` işlenir ve cüzdan açılır.

## K7. Sunucusuz fonksiyon: fraud-check, fail-closed

**Karar.**
- Dolandırıcılık ve limit kuralları durumsuz bir AWS Lambda fonksiyonu olarak yazıldı.
- Yerelde ve CI'da AWS'nin resmi Runtime Interface Emulator imajıyla compose içinde çalışır; çağrı gerçek Lambda Invoke API'siyle yapılır.
- Fonksiyona ulaşılamazsa transfer reddedilir (fail-closed). Kontrol edilmemiş para hareketi kabul edilmez.

**Sonuç.** Kural değişikliği servisleri etkilemeden ayrı dağıtılabilir. Kurallar saf fonksiyondur ve birim
testlidir: tek işlem 20.000 TL, günlük 50.000 TL, dakikada 5 transfer, kendine transfer yok.

## K8. Çift kayıt defteri

**Karar.**
- wallet-service'te bakiye sütununun yanında, yalnız eklemeli (append-only) bir yevmiye defteri tutulur.
- Her işlem satır toplamı sıfır olan bir kayıttır.
- Yoldaki para `SYS:TRANSIT`, dış dünya `SYS:EXTERNAL` hesabında durur.

**Sonuç.**
- "Para kayboldu mu?" sorusu tek SQL sorgusuyla cevaplanır.
- Bütünlük testi ve e2e testlerin sonunda defter dengesi doğrulanır.
- Bakiye ile defter toplamı her cüzdan için karşılaştırılır.

## K9. Merkezi log: RabbitMQ → audit-service

**Karar.**
- Her servis JSON log üretir (pino); her satırda `correlationId`, `service`, `userId` alanları bulunur.
- Satırlar tamponlanıp `cuzdan.logs` exchange'ine gönderilir; audit-service bunları kendi veritabanına yazar.
- ELK/Loki kurulmadı.

**Sonuç.**
- Tek `docker compose up` ile gelir, ek bileşen yok.
- Yönetici arayüzünde bir korelasyon kimliğine tıklayınca isteğin gateway → transfer → wallet → audit yolculuğu zaman çizelgesi olarak görünür.
- Log gönderimi hiçbir zaman iş mantığını bloklamaz: tampon dolarsa en eski satır atılır.

## K10. Canlı akış: SSE

**Karar.** Sunucudan istemciye tek yönlü olay akışı için Server-Sent Events kullanıldı.
Tarayıcının `EventSource`'u başlık gönderemediği için arayüz akışı `fetch` + `ReadableStream` ile okur ve
token'ı `Authorization` başlığında taşır. Token URL'ye konmaz, böylece loglara sızmaz.

## K11. `Prefer: wait` ile senkron görünüm

**Karar.** `POST /v2/transfers` saga'yı başlatır.
- `Prefer: wait=N` başlığı gelirse en fazla N saniye (üst sınır 15) son durumu bekler ve `200` döner.
- Başlık yoksa ya da süre dolarsa `202` ve o anki durum döner.

**Sonuç.** Arayüz tek istekle sonucu gösterebilir. Uzun süren bir saga HTTP bağlantısını kilitlemez.

## K12. Hız sınırı bellekte

**Karar.** Gateway'de IP başına sabit pencereli sayaç: genel 300/dk, giriş/kayıt 20/dk. Aşımda `429` ve `Retry-After` döner.

**Sonuç.** Tek gateway örneği için yeterli. Birden çok örnekte sayaç Redis'e taşınmalı; bu bilinçli bir
sınırlamadır.

---

## Geliştirme sırasında bulunan hatalar

Aşağıdaki dört hatanın hepsini bütünlük testi ya da hata enjeksiyonu yakaladı. Her biri için bir birim testi yazıldı.

### H1. İleri kurtarma (forward recovery)

**Belirti.** Bütünlük testinde "yanıt kaybı" (AFTER) hatası alacak adımına denk gelince toplam para arttı.

**Neden.** Alacak işlemi wallet'ta yapılmış ama yanıt kaybolmuştu. Orkestratör bunu başarısızlık sanıp
telafiye geçti ve göndericiye iade etti. Para hem alıcıda hem göndericide oldu.

**Düzeltme.**
- Alacak adımında geçici hata telafi sebebi değildir.
- Transfer `DEBITED`'da kalır; kurtarma döngüsü aynı idempotency anahtarıyla alacağı yeniden dener.
- İşlem zaten yapılmışsa wallet aynı sonucu döner.
- Telafiye yalnız kesin red (alıcı kapalı) ile geçilir.

### H2. Telafi öncesi sorgu (query-before-compensate)

**Belirti.** Nadir de olsa ileri kurtarmaya rağmen çift para oluştu.

**Neden.**
1. İlk deneme zaman aşımına uğradı ama karşı tarafta uygulanmıştı.
2. İkinci denemede alıcı hesap bu arada kapatılmıştı ve kesin red geldi.
3. Kesin red "hiçbir şey olmadı" anlamına gelmez.

**Düzeltme.**
- Belirsiz bir denemeden sonra kesin hata gelirse orkestratör önce wallet'a `GET /internal/wallets/operations/{idempotencyKey}` ile "bu işlem uygulandı mı?" diye sorar.
- Belirsizlik bilgisi bellekte değil kalıcı adım geçmişinde aranır. Böylece servis çökse ya da adım sonraki bir kurtarma turunda sürse de kaybolmaz; ikinci bir düzeltme bunu ekledi.

### H3. Önce iptal, sonra borç yarışı (cancel-before-execute)

**Belirti.** Borç adımında belirsizlik olunca saga telafiye geçti. İade "borç yok" diye boş geçti, sonra
gecikmiş borç isteği wallet'a ulaşıp yazıldı. Para transit hesapta takılı kaldı.

**Düzeltme.**
- İade, borçtan önce gelirse wallet transferi `transfer_cancellations` tablosunda iptal olarak işaretler.
- Sonradan gelen borç `TRANSFER_CANCELLED` ile reddedilir.
- Aynı transferin borç ve iade işlemleri transfer kimliğine bağlı bir PostgreSQL advisory kilidiyle sıraya girer.

### H4. Bölme (bulkhead) ve Lambda emülatörü

**Belirti.** Eşzamanlılık 32 olan bütünlük testinde fraud çağrılarının bir kısmı hata verdi ve transferler
haksız yere reddedildi.

**Neden.** Lambda Runtime Interface Emulator aynı anda yalnız bir çağrı işler. Gerçek Lambda'daki
"reserved concurrency" sınırına benzer.

**Düzeltme.**
- İstemci tarafında bir bölme eklendi: en fazla N eşzamanlı çağrı (`FRAUD_CONCURRENCY`, varsayılan 1), fazlası sınırlı bir kuyrukta bekler.
- Kuyruk da dolarsa hemen `503 BULKHEAD_FULL` döner.
- Fonksiyon kapasitesi saga işçilerini kilitleyemez.
