-- Bütünlük testi: sentetik transferler gerçek tabloda, gerçek saga ile koşar; yalnız işaretlidir.
ALTER TABLE transfers
  ADD COLUMN test_run_id UUID,
  ADD COLUMN chaos_probability DOUBLE PRECISION CHECK (chaos_probability >= 0 AND chaos_probability <= 1);
CREATE INDEX transfers_test_run ON transfers (test_run_id) WHERE test_run_id IS NOT NULL;

CREATE TABLE integrity_runs (
  id          UUID PRIMARY KEY,
  status      TEXT NOT NULL CHECK (status IN ('RUNNING', 'PASSED', 'FAILED', 'ERROR')),
  report      JSONB NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX integrity_runs_started ON integrity_runs (started_at DESC);
