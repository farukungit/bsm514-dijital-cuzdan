import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRuntime,
  listen,
  requiredEnv,
  OpenApiSpec,
  JwtVerifier,
  requireRole,
  currentUser,
  Errors,
  withTx,
  enqueueEvent,
  OutboxRelay,
  DEMO_USERS,
  type Pool,
} from '@cuzdan/common';
import { hashPassword, verifyPassword, DUMMY_HASH } from './password.js';
import { issueToken, loadOrCreateKey, TOKEN_TTL_SECONDS } from './keys.js';
import type { components } from './generated/api.js';

type User = components['schemas']['User'];
type RegisterRequest = components['schemas']['RegisterRequest'];
type LoginRequest = components['schemas']['LoginRequest'];

const here = dirname(fileURLToPath(import.meta.url));
const SERVICE = 'auth-service';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  full_name: string;
  role: 'USER' | 'ADMIN';
  created_at: Date;
}

const toUser = (r: UserRow): User => ({ id: r.id, email: r.email, fullName: r.full_name, role: r.role, createdAt: r.created_at.toISOString() });

async function seed(pool: Pool): Promise<void> {
  for (const u of DEMO_USERS) {
    const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [u.id]);
    if (exists.rowCount) continue;
    await pool.query('INSERT INTO users (id, email, password_hash, full_name, role) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [
      u.id,
      u.email,
      await hashPassword(u.password),
      u.fullName,
      u.role,
    ]);
  }
}

async function main() {
  const rt = await createRuntime({
    name: SERVICE,
    databaseUrl: requiredEnv('DATABASE_URL'),
    migrationsDir: join(here, '..', 'migrations'),
    rabbitUrl: requiredEnv('RABBITMQ_URL'),
  });
  const { app, pool, rabbit, log } = rt as Required<typeof rt>;
  if (process.env.SEED_DEMO !== 'false') await seed(pool);

  const key = await loadOrCreateKey(pool);
  const relay = new OutboxRelay(pool, rabbit, log);
  relay.start();
  rt.onShutdown.unshift(() => relay.stop());

  const spec = await OpenApiSpec.load(join(process.env.OPENAPI_DIR ?? join(here, '..', '..', '..', 'openapi'), 'auth.yaml'));
  const jwt = new JwtVerifier(`http://127.0.0.1:${process.env.PORT ?? 3000}/.well-known/jwks.json`);

  spec.route(app, 'getJwks', { handler: async () => ({ keys: [key.publicJwk] }) });

  spec.route(app, 'register', {
    handler: async (request, reply) => {
      const body = request.body as RegisterRequest;
      const email = body.email.trim().toLowerCase();
      const passwordHash = await hashPassword(body.password);
      const id = randomUUID();
      const row = await withTx(pool, async (c) => {
        const dup = await c.query('SELECT 1 FROM users WHERE email = $1', [email]);
        if (dup.rowCount) throw Errors.conflict('EMAIL_TAKEN', 'Bu e-posta adresiyle kayıtlı bir kullanıcı var');
        const { rows } = await c.query<UserRow>(
          'INSERT INTO users (id, email, password_hash, full_name, role) VALUES ($1,$2,$3,$4,$5) RETURNING *',
          [id, email, passwordHash, body.fullName.trim(), 'USER'],
        );
        // Aynı transaction: kullanıcı kaydı ve "user.registered" olayı birlikte ya yazılır ya yazılmaz.
        await enqueueEvent(c, SERVICE, 'user.registered', { userId: id, email, fullName: body.fullName.trim() });
        return rows[0];
      }).catch((err: { code?: string }) => {
        // Eşzamanlı iki kayıt: UNIQUE kısıtı ikinciyi yakalar.
        if (err.code === '23505') throw Errors.conflict('EMAIL_TAKEN', 'Bu e-posta adresiyle kayıtlı bir kullanıcı var');
        throw err;
      });
      relay.kick();
      log.info({ userId: row.id }, 'yeni kullanıcı kaydı');
      const accessToken = await issueToken(key, { id: row.id, email: row.email, fullName: row.full_name, role: row.role });
      return reply.status(201).send({ accessToken, tokenType: 'Bearer', expiresIn: TOKEN_TTL_SECONDS, user: toUser(row) });
    },
  });

  spec.route(app, 'login', {
    handler: async (request) => {
      const body = request.body as LoginRequest;
      const { rows } = await pool.query<UserRow>('SELECT * FROM users WHERE email = $1', [body.email.trim().toLowerCase()]);
      const row = rows[0];
      const ok = await verifyPassword(body.password, row?.password_hash ?? DUMMY_HASH);
      if (!row || !ok) {
        log.warn({ email: body.email }, 'başarısız giriş denemesi');
        throw Errors.unauthorized('E-posta veya parola hatalı');
      }
      const accessToken = await issueToken(key, { id: row.id, email: row.email, fullName: row.full_name, role: row.role });
      log.info({ userId: row.id, role: row.role }, 'giriş başarılı');
      return { accessToken, tokenType: 'Bearer', expiresIn: TOKEN_TTL_SECONDS, user: toUser(row) };
    },
  });

  spec.route(app, 'getMe', {
    preHandler: [jwt.authenticate],
    handler: async (request) => {
      const { rows } = await pool.query<UserRow>('SELECT * FROM users WHERE id = $1', [currentUser(request).id]);
      if (!rows[0]) throw Errors.notFound('USER_NOT_FOUND', 'Kullanıcı bulunamadı');
      return toUser(rows[0]);
    },
  });

  spec.route(app, 'listUsers', {
    preHandler: [jwt.authenticate, requireRole('ADMIN')],
    handler: async (request) => {
      const q = request.query as { limit: number; offset: number };
      const [{ rows }, total] = await Promise.all([
        pool.query<UserRow>('SELECT * FROM users ORDER BY created_at LIMIT $1 OFFSET $2', [q.limit, q.offset]),
        pool.query<{ n: number }>('SELECT count(*)::int AS n FROM users'),
      ]);
      return { items: rows.map(toUser), total: total.rows[0].n };
    },
  });

  const missing = spec.unbound();
  if (missing.length) throw new Error(`Spec'te olup kodda olmayan operasyonlar: ${missing.join(', ')}`);
  await listen(rt);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
