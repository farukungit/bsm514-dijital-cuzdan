import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import type { Logger } from 'pino';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

// BIGINT (int8) kolonları JS number olarak gelsin. Kuruş cinsinden tutarlar
// Number.MAX_SAFE_INTEGER (9e15) sınırının çok altında kalır, bu dönüşüm güvenlidir.
pg.types.setTypeParser(20, (v) => Number(v));

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });
}

/** Basit, sıralı SQL migration çalıştırıcı (migrations/*.sql). Her dosya bir kez ve transaction içinde çalışır. */
export async function migrate(pool: pg.Pool, dir: string, log: Logger): Promise<void> {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const done = await pool.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
    if (done.rowCount) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    await withTx(pool, async (c) => {
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
    });
    log.info({ migration: file }, 'migration uygulandı');
  }
}

export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Veritabanı hazır olana kadar bekler (container ilk açılışında). */
export async function waitForDb(pool: pg.Pool, log: Logger, attempts = 30): Promise<void> {
  for (let i = 1; i <= attempts; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      log.warn({ attempt: i }, 'veritabanı bekleniyor');
      await new Promise((r) => setTimeout(r, 1000));
      if (i === attempts) throw err;
    }
  }
}
