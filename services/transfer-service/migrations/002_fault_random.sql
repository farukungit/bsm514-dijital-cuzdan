-- Bütünlük testi için olasılıksal hata enjeksiyonu (mode = RANDOM, step = ANY veya belirli adım)
ALTER TABLE fault_injection ADD COLUMN probability DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (probability >= 0 AND probability <= 1);
