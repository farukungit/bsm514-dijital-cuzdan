-- ÇİFT TARAFLI DEFTER (double-entry ledger)
--
-- Her bakiye hareketi (wallet_operations satırı) bir "yevmiye kaydı" (journal) açar ve en az iki
-- defter satırı yazar; bir kaydın satırlarının toplamı DAİMA sıfırdır (para yoktan var olmaz, yok olmaz).
-- Hesaplar:
--   W:<walletId>   kullanıcı cüzdanı          (bakiye = satırlarının toplamı)
--   SYS:TRANSIT    yoldaki para (saga ara hesabı: borçlandırıldı ama henüz alıcıya/iadeye gitmedi)
--   SYS:EXTERNAL   sistem dışı (para yatırma kaynağı; bakiyesi = -sistemdeki toplam para)
--
--   DEPOSIT X : EXTERNAL -X , W(alıcı)  +X
--   DEBIT   X : W(gönd.) -X , TRANSIT   +X
--   CREDIT  X : TRANSIT  -X , W(alıcı)  +X
--   REFUND  X : TRANSIT  -X , W(gönd.)  +X
CREATE TABLE ledger_entries (
  id            BIGSERIAL PRIMARY KEY,
  journal_id    UUID NOT NULL REFERENCES wallet_operations(id),
  account       TEXT NOT NULL CHECK (account ~ '^(W:[0-9a-f-]{36}|SYS:TRANSIT|SYS:EXTERNAL)$'),
  amount_minor  BIGINT NOT NULL CHECK (amount_minor <> 0),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_journal ON ledger_entries (journal_id);
CREATE INDEX ledger_entries_account ON ledger_entries (account);

-- Append-only: defter ve hareket tabloları güncellenemez/silinemez (düzeltme = yeni ters kayıt).
CREATE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% tablosu append-only: % yasak', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER wallet_operations_append_only BEFORE UPDATE OR DELETE ON wallet_operations FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Denge kısıtı: commit anında her yevmiye kaydının toplamı 0 olmalı (DEFERRABLE: satırlar tek tek eklenebilsin).
CREATE FUNCTION check_journal_balanced() RETURNS trigger AS $$
DECLARE s BIGINT;
BEGIN
  SELECT sum(amount_minor) INTO s FROM ledger_entries WHERE journal_id = NEW.journal_id;
  IF s <> 0 THEN
    RAISE EXCEPTION 'dengesiz yevmiye kaydı %: toplam %', NEW.journal_id, s;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER ledger_journal_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();

-- Mevcut hareketleri deftere taşı (migration öncesi veri varsa)
INSERT INTO ledger_entries (journal_id, account, amount_minor, created_at)
SELECT o.id, x.account, x.amount, o.created_at
  FROM wallet_operations o
  CROSS JOIN LATERAL (VALUES
    (CASE o.type WHEN 'DEPOSIT' THEN 'SYS:EXTERNAL' WHEN 'DEBIT' THEN 'W:' || o.wallet_id ELSE 'SYS:TRANSIT' END, -o.amount_minor),
    (CASE o.type WHEN 'DEBIT' THEN 'SYS:TRANSIT' ELSE 'W:' || o.wallet_id END, o.amount_minor)
  ) AS x(account, amount);
