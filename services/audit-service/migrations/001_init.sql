-- audit-db: değişmez olay defteri (event journal), kullanıcı bildirimleri ve merkezi loglar.
CREATE TABLE events (
  event_id        UUID PRIMARY KEY,           -- aynı olay iki kez gelirse ikinci yazım reddedilir
  type            TEXT NOT NULL,
  source          TEXT NOT NULL,
  correlation_id  TEXT,
  transfer_id     UUID,
  occurred_at     TIMESTAMPTZ NOT NULL,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  data            JSONB NOT NULL
);
CREATE INDEX events_transfer ON events (transfer_id, occurred_at);
CREATE INDEX events_correlation ON events (correlation_id);
CREATE INDEX events_type ON events (type);

-- Defter yalnız eklemeye açıktır: güncelleme/silme veritabanı seviyesinde engellenir.
CREATE FUNCTION events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'events tablosu append-only: % yasak', TG_OP;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER events_no_update BEFORE UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION events_append_only();

CREATE TABLE notifications (
  id           UUID PRIMARY KEY,
  user_id      UUID NOT NULL,
  kind         TEXT NOT NULL,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  transfer_id  UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user ON notifications (user_id, created_at DESC);

CREATE TABLE log_entries (
  id              BIGSERIAL PRIMARY KEY,
  time            TIMESTAMPTZ NOT NULL,
  level           TEXT NOT NULL,
  service         TEXT NOT NULL,
  correlation_id  TEXT,
  msg             TEXT NOT NULL,
  data            JSONB
);
CREATE INDEX log_entries_correlation ON log_entries (correlation_id, time);
CREATE INDEX log_entries_time ON log_entries (time DESC);
