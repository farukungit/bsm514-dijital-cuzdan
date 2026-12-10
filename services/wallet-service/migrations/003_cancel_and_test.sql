-- "İptal önce gelirse" koruması: saga, sonucu belirsiz bir borçlandırmanın (zaman aşımı) ardından
-- iade gönderir. İade, borçtan ÖNCE işlenirse iade edilecek bir şey yoktur; ama geç kalan borç sonradan
-- yazılırsa para transit hesapta asılı kalır. Bu tablo o durumu engeller: borcu olmayan bir iade
-- transferi "iptal edildi" diye işaretler, sonradan gelen borç reddedilir. İkisi aynı advisory
-- lock altında çalıştığı için sıra her zaman tutarlıdır.
CREATE TABLE transfer_cancellations (
  transfer_id UUID PRIMARY KEY,
  wallet_id   UUID NOT NULL REFERENCES wallets(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Bütünlük testinin sentetik hesapları: gerçek kullanıcıların ekstrelerine karışmasın diye ayrı işaretli.
ALTER TABLE wallets ADD COLUMN is_test BOOLEAN NOT NULL DEFAULT false;
