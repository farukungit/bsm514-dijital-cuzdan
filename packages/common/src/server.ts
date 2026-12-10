import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { Logger } from 'pino';
import { CORRELATION_HEADER, newCorrelationId, runWithContext } from './context.js';
import { createLogger, LogShipper } from './logger.js';
import { problemErrorHandler, sendProblem, toProblem } from './errors.js';
import { ajvOptions } from './openapi.js';
import { createPool, migrate, waitForDb } from './db.js';
import { LOGS_EXCHANGE, Rabbit } from './rabbit.js';
import { OUTBOX_DDL } from './outbox.js';

export interface ServiceRuntime {
  name: string;
  log: Logger;
  app: FastifyInstance;
  pool?: pg.Pool;
  rabbit?: Rabbit;
  /** Hazır olma kontrolüne eklenecek ek kontroller */
  readinessChecks: Record<string, () => Promise<void>>;
  onShutdown: (() => Promise<void> | void)[];
}

export interface RuntimeOptions {
  name: string;
  databaseUrl?: string;
  migrationsDir?: string;
  rabbitUrl?: string;
  /** Rabbit varsa loglar cuzdan.logs exchange'ine de gönderilir (merkezi loglama). */
  shipLogs?: boolean;
}

const VALID_CID = /^[A-Za-z0-9._:-]{8,100}$/;

/** Fastify uygulamasını standart parçalarla kurar: korelasyon ID, JSON log, problem+json, sağlık uçları. */
export function buildApp(name: string, log: Logger): FastifyInstance {
  const app = Fastify({
    loggerInstance: log,
    disableRequestLogging: true,
    ajv: ajvOptions,
    bodyLimit: 64 * 1024,
    genReqId: (req) => {
      const h = req.headers[CORRELATION_HEADER];
      return typeof h === 'string' && VALID_CID.test(h) ? h : newCorrelationId();
    },
  });

  // Her isteği kendi bağlamında çalıştır: loglar ve giden çağrılar korelasyon ID'sini otomatik taşır.
  app.addHook('onRequest', (request, reply, done) => {
    const correlationId = String(request.id);
    reply.header(CORRELATION_HEADER, correlationId);
    runWithContext({ correlationId }, () => done());
  });

  app.addHook('onResponse', (request, reply, done) => {
    if (!request.url.startsWith('/health')) {
      request.log.info(
        { method: request.method, url: request.url, statusCode: reply.statusCode, durationMs: Math.round(reply.elapsedTime) },
        'istek tamamlandı',
      );
    }
    done();
  });

  app.setErrorHandler(problemErrorHandler);
  app.setNotFoundHandler((request, reply) => sendProblem(reply, toProblem(404, 'ROUTE_NOT_FOUND', `${request.method} ${request.url} bulunamadı`, request.url)));
  app.get('/health/live', async () => ({ status: 'ok', service: name }));
  return app as unknown as FastifyInstance;
}

export async function createRuntime(opts: RuntimeOptions): Promise<ServiceRuntime> {
  const shipper = opts.shipLogs !== false && opts.rabbitUrl ? new LogShipper() : undefined;
  const log = createLogger(opts.name, shipper);
  const app = buildApp(opts.name, log);
  const rt: ServiceRuntime = { name: opts.name, log, app, readinessChecks: {}, onShutdown: [] };

  if (opts.databaseUrl) {
    const pool = createPool(opts.databaseUrl);
    await waitForDb(pool, log);
    await pool.query(OUTBOX_DDL);
    if (opts.migrationsDir) await migrate(pool, opts.migrationsDir, log);
    rt.pool = pool;
    rt.readinessChecks.database = async () => void (await pool.query('SELECT 1'));
    rt.onShutdown.push(() => pool.end());
  }
  if (opts.rabbitUrl) {
    const rabbit = new Rabbit(opts.rabbitUrl, opts.name, log);
    rt.rabbit = rabbit;
    rt.readinessChecks.rabbitmq = async () => {
      if (!rabbit.ready) throw new Error('bağlı değil');
    };
    rt.onShutdown.push(() => rabbit.close());
    if (shipper) shipper.attach((entries) => rabbit.publishFireAndForget(LOGS_EXCHANGE, '', { service: opts.name, entries }));
    await rabbit.connect();
  }

  app.get('/health/ready', async (_req, reply) => {
    const checks: Record<string, string> = {};
    let ok = true;
    for (const [k, fn] of Object.entries(rt.readinessChecks)) {
      try {
        await fn();
        checks[k] = 'up';
      } catch (err) {
        ok = false;
        checks[k] = `down: ${(err as Error).message}`;
      }
    }
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', service: opts.name, checks });
  });
  return rt;
}

export async function listen(rt: ServiceRuntime, port = Number(process.env.PORT ?? 3000)): Promise<void> {
  await rt.app.listen({ host: '0.0.0.0', port });
  const shutdown = async (signal: string) => {
    rt.log.info({ signal }, 'kapanıyor');
    await rt.app.close().catch(() => undefined);
    for (const fn of rt.onShutdown) await Promise.resolve(fn()).catch(() => undefined);
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

export function requiredEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Ortam değişkeni eksik: ${name}`);
  return v;
}
