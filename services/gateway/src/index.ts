import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import { createRuntime, listen, requiredEnv, JwtVerifier, Errors, AppError, CORRELATION_HEADER, sendProblem, toProblem } from '@cuzdan/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { matchRoute, type Upstream } from './routing.js';
import { FixedWindowLimiter } from './rate-limit.js';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** Hop-by-hop ve gateway'in yeniden ürettiği başlıklar iletilmez. */
const DROP_REQ = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'x-internal-key', 'expect']);
const DROP_RES = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive', 'content-encoding', 'access-control-allow-origin', 'access-control-allow-credentials']);

async function main() {
  const rt = await createRuntime({ name: 'gateway', rabbitUrl: process.env.RABBITMQ_URL });
  const { app, log } = rt;

  const upstreams: Record<Upstream, string> = {
    auth: requiredEnv('AUTH_URL'),
    wallet: requiredEnv('WALLET_URL'),
    transfer: requiredEnv('TRANSFER_URL'),
    audit: requiredEnv('AUDIT_URL'),
  };
  const jwt = new JwtVerifier(requiredEnv('JWKS_URL'));
  const general = new FixedWindowLimiter(Number(process.env.RATE_LIMIT_PER_MIN ?? 300), 60_000);
  const sensitive = new FixedWindowLimiter(Number(process.env.AUTH_RATE_LIMIT_PER_MIN ?? 20), 60_000);

  await app.register(helmet, { crossOriginResourcePolicy: { policy: 'cross-origin' } });
  await app.register(cors, {
    origin: (process.env.CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:5173').split(','),
    exposedHeaders: [CORRELATION_HEADER, 'location', 'idempotent-replayed', 'deprecation', 'sunset', 'link', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'retry-after'],
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key', 'prefer', CORRELATION_HEADER],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });

  // ---------- Swagger UI: tüm servis sözleşmeleri tek yerde ----------
  const openapiDir = process.env.OPENAPI_DIR ?? join(here, '..', '..', '..', 'openapi');
  await app.register(fastifyStatic, { root: openapiDir, prefix: '/docs/specs/', decorateReply: false });
  await app.register(fastifyStatic, { root: require('swagger-ui-dist').getAbsoluteFSPath(), prefix: '/docs/ui/', decorateReply: false, index: false });
  await app.register(fastifyStatic, { root: join(here, '..', 'public'), prefix: '/docs/', decorateReply: false });

  app.get('/health', async () => ({ status: 'ok', service: 'gateway' }));

  // ---------- Sistem sağlığı (canlı topoloji ekranı için, ADMIN) ----------
  app.get('/api/v1/admin/system/health', async (req) => {
    await jwt.authenticate(req);
    if (req.authUser?.role !== 'ADMIN') throw Errors.forbidden('Bu işlem yalnız ADMIN rolüne açıktır');
    const probe = async (name: string, url: string, init?: RequestInit) => {
      const t0 = performance.now();
      try {
        const r = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) });
        const body = (await r.json().catch(() => ({}))) as { checks?: Record<string, string> };
        return { name, status: r.ok ? 'up' : 'down', latencyMs: Math.round(performance.now() - t0), ...(body.checks ? { checks: body.checks } : {}) };
      } catch (err) {
        return { name, status: 'down', latencyMs: Math.round(performance.now() - t0), checks: { error: (err as Error).message } };
      }
    };
    const services = await Promise.all([
      Promise.resolve({ name: 'gateway', status: 'up', latencyMs: 0 }),
      probe('auth-service', `${upstreams.auth}/health/ready`),
      probe('wallet-service', `${upstreams.wallet}/health/ready`),
      probe('transfer-service', `${upstreams.transfer}/health/ready`),
      probe('audit-service', `${upstreams.audit}/health/ready`),
      probe('fraud-check', `${requiredEnv('FRAUD_URL')}/2015-03-31/functions/function/invocations`, { method: 'POST', body: '{"ping":true}' }),
    ]);
    return { checkedAt: new Date().toISOString(), services };
  });

  // ---------- Ters vekil (reverse proxy) ----------
  const proxy = async (req: FastifyRequest, reply: FastifyReply) => {
    const m = matchRoute(req.url);
    if (!m) return sendProblem(reply, toProblem(404, 'ROUTE_NOT_FOUND', `${req.method} ${req.url} bulunamadı`, req.url));

    // 1) Rate limit (IP başına). Giriş/kayıt daha sıkı: kaba kuvvet ve hesap numarası taramasına karşı.
    const limiter = m.rule.sensitive ? sensitive : general;
    const rl = limiter.hit(`${m.rule.sensitive ? 's' : 'g'}:${req.ip}`);
    reply.header('ratelimit-limit', rl.limit).header('ratelimit-remaining', rl.remaining).header('ratelimit-reset', rl.resetSec);
    if (!rl.allowed) {
      reply.header('retry-after', rl.resetSec);
      throw new AppError(429, 'RATE_LIMITED', `Çok fazla istek. ${rl.resetSec} sn sonra tekrar deneyin.`);
    }

    // 2) JWT doğrulama + ADMIN yetkisi (servisler de ayrıca doğrular: derinlemesine savunma)
    if (!m.rule.public) {
      await jwt.authenticate(req);
      if (m.admin && req.authUser?.role !== 'ADMIN') throw Errors.forbidden('Bu işlem yalnız ADMIN rolüne açıktır');
    }

    // 3) İlet
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!DROP_REQ.has(k) && v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    headers[CORRELATION_HEADER] = String(req.id);
    headers['x-forwarded-for'] = req.ip;
    const hasBody = req.body !== undefined && req.method !== 'GET' && req.method !== 'HEAD';
    const ctrl = new AbortController();
    reply.raw.on('close', () => ctrl.abort());
    const isStream = /\/events\/stream/.test(m.path);
    const timer = isStream ? null : setTimeout(() => ctrl.abort(new Error('upstream zaman aşımı')), 30_000);

    let res: Response;
    try {
      res = await fetch(upstreams[m.rule.upstream] + m.path, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body) : undefined,
        signal: ctrl.signal,
      });
    } catch (err) {
      if (timer) clearTimeout(timer);
      log.error({ upstream: m.rule.upstream, err: (err as Error).message }, 'upstream erişilemedi');
      throw new AppError(503, 'UPSTREAM_UNAVAILABLE', `${m.rule.upstream} servisine şu an ulaşılamıyor`);
    }
    reply.status(res.status);
    res.headers.forEach((v, k) => {
      if (!DROP_RES.has(k)) reply.header(k, v);
    });
    reply.header(CORRELATION_HEADER, String(req.id));
    if (isStream && res.body) {
      return reply.send(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream));
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (timer) clearTimeout(timer);
    return reply.send(buf);
  };

  // /api altındaki her şey vekile gider; /internal ve diğer yollar için rota tanımı yok → 404.
  app.route({ method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], url: '/api/*', handler: proxy });

  await listen(rt, Number(process.env.PORT ?? 8080));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
