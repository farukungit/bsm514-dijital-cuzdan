-- auth-db: yalnızca kimlik verisi. Bakiye/transfer bilgisi bu veritabanında YOKTUR.
CREATE TABLE users (
  id            UUID PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('USER', 'ADMIN')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- JWT imzalama anahtarları (RS256). Açık kısım JWKS ile yayınlanır.
-- Not: üretimde özel anahtar KMS/Vault gibi bir sır yöneticisinde tutulur.
CREATE TABLE signing_keys (
  kid          TEXT PRIMARY KEY,
  private_jwk  JSONB NOT NULL,
  public_jwk   JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
