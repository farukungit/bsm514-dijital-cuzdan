-- transfer-db: transferler ve saga durumu. Bakiye burada TUTULMAZ (wallet-service'in verisi).
CREATE TABLE transfers (
  id                 UUID PRIMARY KEY,
  sender_user_id     UUID NOT NULL,
  sender_wallet_id   UUID NOT NULL,
  from_account_no    TEXT NOT NULL,
  from_owner_name    TEXT NOT NULL,
  receiver_user_id   UUID NOT NULL,
  receiver_wallet_id UUID NOT NULL,
  to_account_no      TEXT NOT NULL,
  to_owner_name      TEXT NOT NULL,
  amount_minor       BIGINT NOT NULL CHECK (amount_minor > 0),
  currency           TEXT NOT NULL DEFAULT 'TRY',
  description        TEXT,
  status             TEXT NOT NULL CHECK (status IN ('PENDING','DEBITED','CREDITED','COMPLETED','COMPENSATING','ROLLED_BACK','FAILED')),
  failure_code       TEXT,
  failure_message    TEXT,
  idempotency_key    TEXT NOT NULL,
  request_hash       TEXT NOT NULL,
  correlation_id     TEXT,
  version            INT NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Aynı kullanıcı aynı Idempotency-Key ile ikinci bir transfer OLUŞTURAMAZ (çift işlem engeli).
  UNIQUE (sender_user_id, idempotency_key)
);
CREATE INDEX transfers_sender ON transfers (sender_user_id, created_at DESC);
CREATE INDEX transfers_receiver ON transfers (receiver_user_id, created_at DESC);
CREATE INDEX transfers_active ON transfers (status, updated_at) WHERE status IN ('PENDING','DEBITED','CREDITED','COMPENSATING');

CREATE TABLE saga_steps (
  id            BIGSERIAL PRIMARY KEY,
  transfer_id   UUID NOT NULL REFERENCES transfers(id),
  step          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('STARTED','SUCCEEDED','FAILED')),
  attempt       INT NOT NULL,
  compensation  BOOLEAN NOT NULL DEFAULT false,
  detail        TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);
CREATE INDEX saga_steps_transfer ON saga_steps (transfer_id, id);

-- Demo amaçlı hata enjeksiyonu ayarı (tek satır)
CREATE TABLE fault_injection (
  id          INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  step        TEXT NOT NULL DEFAULT 'NONE',
  mode        TEXT NOT NULL DEFAULT 'ONCE',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO fault_injection (id) VALUES (1);
