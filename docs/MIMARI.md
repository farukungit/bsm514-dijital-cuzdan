# Mimari

Bu belge sistemin nasıl bölündüğünü, servislerin birbiriyle nasıl konuştuğunu ve bir transferin hangi
durumlardan geçtiğini anlatır. Diyagramlar Mermaid ile yazıldı; GitHub bunları doğrudan çizer.

## 1. Kullanım senaryoları

| # | Aktör | Senaryo | Uç (gateway üzerinden) |
|---|-------|---------|------------------------|
| UC-1 | Ziyaretçi | Kayıt olur; cüzdanı olaylarla otomatik açılır | `POST /api/v1/auth/register` |
| UC-2 | Kullanıcı | Giriş yapar, JWT alır | `POST /api/v1/auth/login` |
| UC-3 | Kullanıcı | Bakiyesini ve hesap numarasını görür | `GET /api/v2/wallets/me` |
| UC-4 | Kullanıcı | Alıcı hesabı doğrular (ad maskeli) | `GET /api/v1/wallets/lookup/{accountNo}` |
| UC-5 | Kullanıcı | Para gönderir (idempotent) | `POST /api/v2/transfers` |
| UC-6 | Kullanıcı | Transfer geçmişini ve saga adımlarını görür | `GET /api/v2/transfers`, `/{id}` |
| UC-7 | Kullanıcı | Canlı bildirim alır (SSE) | `GET /api/v1/events/stream` |
| UC-8 | Yönetici | Tüm transferleri, geri alınanları izler | `GET /api/v1/admin/transfers` |
| UC-9 | Yönetici | Bir saga adımına hata enjekte eder | `PUT /api/v1/admin/fault-injection` |
| UC-10 | Yönetici | Bakiye yükler, hesap kapatır/açar | `POST /api/v1/admin/wallets/{id}/deposit`, `PUT .../status` |
| UC-11 | Yönetici | Çift kayıt defterini doğrular | `GET /api/v1/admin/ledger/verify` |
| UC-12 | Yönetici | Bütünlük testi koşturur | `POST /api/v1/admin/integrity-tests` |
| UC-13 | Yönetici | Bir isteğin servisler arası izini sürer | `GET /api/v1/admin/traces/{correlationId}` |

```mermaid
flowchart LR
  V(("👤 Ziyaretçi"))
  U(("👤 Kullanıcı"))
  A(("👤 Yönetici"))
  subgraph S["Dijital Cüzdan Sistemi"]
    direction TB
    UC1([Kayıt ol])
    UC2([Giriş yap])
    UC3([Bakiye gör])
    UC5([Para gönder])
    UC4([Alıcıyı doğrula])
    UC6([Geçmiş ve saga adımları])
    UC7([Canlı bildirim al])
    UC8([Transferleri izle])
    UC9([Hata enjekte et])
    UC10([Bakiye yükle / hesap kapat])
    UC11([Defteri doğrula])
    UC12([Bütünlük testi])
    UC13([İz sür])
  end
  V --- UC1
  U --- UC2 & UC3 & UC5 & UC6 & UC7
  UC5 -.->|"«include»"| UC4
  UC8 & UC9 & UC10 & UC11 & UC12 & UC13 --- A
  A -.->|"genelleme: kullanıcı işlemlerini de yapar"| U
```

## 2. Bileşenler

![Mimari genel görünüm](img/mimari.svg)

Aşağıdaki Mermaid çizimi aynı yapının metin tabanlı (sürümlenebilir) karşılığıdır.

```mermaid
flowchart TB
  web["Web arayüzü<br/>React · nginx :3000"]
  gw["API Gateway :8080<br/>JWT · RBAC · hız sınırı · correlation-id"]
  web -->|"HTTP/JSON + SSE"| gw
  subgraph SV["Servisler (her biri kendi veritabanıyla)"]
    direction LR
    auth[auth-service]
    wallet[wallet-service]
    transfer["transfer-service<br/>saga orkestratörü"]
    audit["audit-service<br/>olay deposu · SSE · loglar"]
  end
  gw --> auth & wallet & transfer & audit
  transfer -->|"HTTP · timeout + breaker"| wallet
  transfer -->|"Lambda Invoke · bulkhead"| fraud["fraud-check λ<br/>sunucusuz"]
  auth --> adb[(auth-db)]
  wallet --> wdb[(wallet-db)]
  transfer --> tdb[(transfer-db)]
  audit --> aud[(audit-db)]
  mq{{"RabbitMQ<br/>cuzdan.events · cuzdan.logs"}}
  auth & wallet & transfer & gw -.->|"outbox olayları · JSON loglar"| mq
  mq -.->|"user.registered"| wallet
  mq -.->|"transfer.# · user.# · loglar"| audit
```

Her servisin kendi PostgreSQL veritabanı var (`auth-db`, `wallet-db`, `transfer-db`, `audit-db`).
Hiçbir servis başka bir servisin veritabanına bağlanmaz; bağlantı dizeleri yalnız kendi servisine verilir.

## 3. Ayrıştırma gerekçesi

Bölmede ölçüt "iş yeteneği ve veri sahipliği" oldu. Her servis tek bir kavramın tek sahibidir:

| Servis | Sahip olduğu veri | Neden ayrı |
|--------|-------------------|------------|
| auth-service | kullanıcı, parola özeti, rol, imzalama anahtarı | Kimlik verisi en hassas veridir; erişimi en dar tutulmalı. Anahtar dönüşü diğer servisleri etkilemez (JWKS). |
| wallet-service | cüzdan, bakiye, çift kayıt defteri, uygulanan işlemler | Paranın tek doğruluk kaynağı. Bakiye değişimi yalnız burada, tek transaction'da ve defter kaydıyla olur. |
| transfer-service | transfer, saga durumu ve adım geçmişi, hata ayarı | İş akışı (orkestrasyon) paradan ayrı tutulur: akış değişir, defter kuralları değişmez. |
| audit-service | olay deposu, merkezi loglar, bildirimler | Okuma ağırlıklı, yazma yolunu yavaşlatmamalı; asenkron beslenir. |
| fraud-check (λ) | yok (durumsuz) | Kural değişimi sık, yük dalgalı; durumsuz fonksiyon olarak ölçeklenmesi ve ayrı dağıtılması doğal. |
| gateway | yok | Kesişen kaygılar (JWT, rol, hız sınırı, correlation-id) tek yerde. |

Neden transfer ve cüzdan aynı servis değil? Tek serviste para hareketi tek ACID transaction olurdu ve saga
gerekmezdi. Ama ödevin amacı tam da dağıtık tutarlılığı göstermek. Gerçek hayatta da hesaplar (core banking)
ile ödeme akışı genellikle ayrı ekiplerin ayrı sistemleridir. Bölmenin bedeli saga ve telafidir; bu bedel
bilinçli olarak ödendi ve bütünlük testiyle ölçüldü.

## 4. Eşzamanlı / asenkron iletişim tablosu

| Kaynak → Hedef | Tür | Protokol | Neden bu tür |
|----------------|-----|----------|--------------|
| web → gateway | Eşzamanlı | HTTP/JSON | Kullanıcı sonucu bekliyor |
| gateway → servisler | Eşzamanlı | HTTP (ters vekil) | İstek/yanıt; correlation-id başlıkta taşınır |
| transfer → wallet (borç/alacak/iade) | Eşzamanlı | HTTP + idempotency anahtarı | Saga bir sonraki adıma geçmeden sonucu bilmeli |
| transfer → fraud-check | Eşzamanlı | Lambda Invoke API | Karar verilmeden para hareket etmemeli (fail-closed) |
| gateway → auth (JWKS) | Eşzamanlı, önbellekli | HTTP | Anahtar nadiren değişir; her istekte çağrılmaz |
| auth → wallet: `user.registered` | Asenkron | RabbitMQ (outbox) | Kayıt, cüzdan servisi kapalıyken de başarılı olmalı |
| transfer → audit: `transfer.*` | Asenkron | RabbitMQ (outbox) | Denetim kaydı ve bildirim, transferi yavaşlatmamalı |
| tüm servisler → audit: loglar | Asenkron | RabbitMQ `cuzdan.logs` | Log gönderimi iş mantığını asla bloklamamalı |
| audit → web: canlı olaylar | Sunucu itmeli | SSE | Tek yönlü akış; WebSocket'e gerek yok |

Asenkron yolun garantileri:
- **Transactional outbox:** olay, iş verisiyle aynı transaction'da yazılır.
- **Publisher confirm:** relay döngüsü olayı ancak onay gelince yayınlanmış sayar.
- **En az bir kez teslim:** tüketici tarafında `processed_messages` ile tekrarlar elenir.
- **Hatalı mesajlar:** üç denemeden sonra `cuzdan.dead-letter` kuyruğuna düşer.

## 5. Transfer durum diyagramı

```mermaid
stateDiagram-v2
  [*] --> PENDING: POST /v2/transfers
  PENDING --> FAILED: fraud reddi · yetersiz bakiye · kapalı hesap
  PENDING --> DEBITED: fraud ✓ · borç ✓
  PENDING --> COMPENSATING: borç sonucu belirsiz
  DEBITED --> CREDITED: alacak ✓
  DEBITED --> COMPENSATING: alacak kesin red
  CREDITED --> COMPLETED: tamamla
  COMPENSATING --> ROLLED_BACK: iade ✓
  note right of DEBITED
    Alacak sonucu belirsizse
    adım yeniden denenir
    (ileri kurtarma).
  end note
  note left of COMPENSATING
    İade vazgeçilmezdir;
    başarana kadar denenir.
  end note
  COMPLETED --> [*]
  ROLLED_BACK --> [*]
  FAILED --> [*]
```

İzin verilen geçişler kodda da aynı tabloyla tanımlı (`TRANSITIONS`, [saga.ts](../services/transfer-service/src/saga.ts)).
Geçişler veritabanında koşullu `UPDATE ... WHERE status = $eski` ile yapılır; iki işçi aynı sagayı
ilerletmeye çalışırsa yalnız biri kazanır.

## 6. Saga sıra diyagramı (telafili senaryo)

```mermaid
sequenceDiagram
  autonumber
  actor U as Kullanıcı
  participant G as Gateway
  participant T as transfer-service
  participant F as fraud-check λ
  participant W as wallet-service
  participant Q as RabbitMQ
  participant A as audit-service

  U->>G: POST /api/v2/transfers (JWT, Idempotency-Key)
  G->>G: JWT doğrula, rol, hız sınırı, X-Correlation-Id
  G->>T: isteği ilet
  T->>T: transfer PENDING + outbox(transfer.created) [tek tx]
  T->>F: Invoke (tutar, son 1 dk sayısı, günlük toplam)
  F-->>T: APPROVE (puan)
  T->>W: DEBIT (key = id:debit)
  W->>W: bakiye − tutar, defter: cüzdan → transit [tek tx]
  W-->>T: 200
  T->>T: PENDING → DEBITED
  T->>W: CREDIT (key = id:credit)
  W-->>T: 422 WALLET_CLOSED (kesin red)
  T->>T: DEBITED → COMPENSATING
  Note over T,W: TELAFİ
  T->>W: REFUND (key = id:refund)
  W->>W: bakiye + tutar, defter: transit → cüzdan [tek tx]
  W-->>T: 200
  T->>T: COMPENSATING → ROLLED_BACK + outbox(transfer.rolled_back)
  T-->>G: 202 / 200 (Prefer: wait ile son durum)
  G-->>U: TransferV2 (saga.steps, compensated = true)
  T--)Q: outbox relay: transfer.* olayları
  Q--)A: audit.domain-events
  A--)U: SSE: transfer.rolled_back (bildirim)
```

Mutlu yolda 11. adımda `CREDIT` başarılı olur, transfer `CREDITED → COMPLETED` olur ve telafi bloğu çalışmaz.

## 7. Çift kayıt defteri

Her para hareketi, satır toplamı sıfır olan bir yevmiye kaydıdır. Üç hesap türü vardır: kullanıcı cüzdanları,
`TRANSIT` (yoldaki para) ve `EXTERNAL` (dış dünya: yönetici yüklemesi).

| İşlem | Borç (−) | Alacak (+) |
|-------|----------|------------|
| Yükleme | EXTERNAL | cüzdan |
| DEBIT | gönderen cüzdan | TRANSIT |
| CREDIT | TRANSIT | alıcı cüzdan |
| REFUND | TRANSIT | gönderen cüzdan |

Değişmez: `Σ cüzdan + TRANSIT + EXTERNAL = 0`. Tamamlanan ya da geri alınan her transferden sonra o
transferin TRANSIT bakiyesi sıfırdır. `GET /api/v1/admin/ledger/verify` bunu ve her cüzdanın bakiyesinin
defter toplamına eşit olduğunu denetler.

## 8. Dayanıklılık önlemleri

| Önlem | Nerede | Ne sağlar |
|-------|--------|-----------|
| Zaman aşımı | tüm servisler arası HTTP çağrıları (`AbortSignal.timeout`) | Asılı kalan çağrı işçiyi kilitlemez |
| Yeniden deneme + üstel geri çekilme | saga adımları (3 deneme, 200·2ⁿ ms) | Geçici hatalar kullanıcıya yansımaz |
| Kesin / geçici hata ayrımı | `classify()` | 4xx tekrar denenmez; 5xx, ağ ve iyimser kilit çakışması denenir |
| İdempotency | `Idempotency-Key` (istemci) ve `id:debit/credit/refund` (servisler arası) | Tekrar, çift para hareketi yaratmaz |
| Devre kesici | transfer → wallet, transfer → fraud | Çöken bağımlılığa yük bindirilmez, hızlı hata |
| Bölme (bulkhead) | fraud-check çağrıları | Fonksiyonun eşzamanlılık sınırı aşılmaz |
| İleri kurtarma | belirsiz alacak | Para iki kez var olmaz |
| Telafi öncesi sorgu | belirsiz adımdan sonra gelen kesin hata | Uygulanmış işlem yanlışlıkla telafi edilmez |
| Kurtarma döngüsü | transfer-service, 5 sn'de bir ve açılışta | Çökme sonrası yarım sagalar tamamlanır |
| DLQ | RabbitMQ `cuzdan.dead-letter` | Zehirli mesaj kuyruğu tıkamaz |
| Hız sınırı | gateway (genel 300/dk, giriş 20/dk) | Kaba kuvvet ve taşkın koruması |
