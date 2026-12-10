-- wallet-db: bakiyenin TEK sahibi. Diğer servisler bakiyeyi yalnız bu servisin API'si üzerinden değiştirebilir.
CREATE SEQUENCE account_no_seq START 10000100;

CREATE TABLE wallets (
  id            UUID PRIMARY KEY,
  user_id       UUID NOT NULL UNIQUE,          -- auth-db'deki kullanıcıya mantıksal referans (FK yok: ayrı veritabanı)
  account_no    TEXT NOT NULL UNIQUE,
  owner_name    TEXT NOT NULL,                 -- user.registered olayından gelen kopya (event-carried state)
  balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),   -- kuruş; negatif bakiye veritabanı seviyesinde imkânsız
  currency      TEXT NOT NULL DEFAULT 'TRY',
  status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CLOSED')),
  version       INT NOT NULL DEFAULT 0,       -- iyimser kilitleme sürümü
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Her bakiye değişikliği bir hareket satırı üretir. idempotency_key UNIQUE olduğu için
-- aynı saga adımı ikinci kez gelse bile bakiye ikinci kez değişmez.
CREATE TABLE wallet_operations (
  id                  UUID PRIMARY KEY,
  wallet_id           UUID NOT NULL REFERENCES wallets(id),
  type                TEXT NOT NULL CHECK (type IN ('DEBIT', 'CREDIT', 'REFUND', 'DEPOSIT')),
  amount_minor        BIGINT NOT NULL CHECK (amount_minor > 0),
  balance_after_minor BIGINT NOT NULL,
  idempotency_key     TEXT NOT NULL UNIQUE,
  transfer_id         UUID,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX wallet_operations_wallet ON wallet_operations (wallet_id, created_at DESC);
CREATE INDEX wallet_operations_transfer ON wallet_operations (transfer_id);
