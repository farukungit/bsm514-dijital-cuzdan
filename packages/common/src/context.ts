import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * İstek bağlamı. AsyncLocalStorage sayesinde korelasyon ID'si fonksiyonlara parametre
 * olarak taşınmadan; loglara, giden HTTP çağrılarına ve RabbitMQ mesajlarına otomatik eklenir.
 */
export interface RequestContext {
  correlationId: string;
  userId?: string;
  role?: string;
}

const als = new AsyncLocalStorage<RequestContext>();

export const CORRELATION_HEADER = 'x-correlation-id';

export function getContext(): RequestContext | undefined {
  return als.getStore();
}

export function getCorrelationId(): string | undefined {
  return als.getStore()?.correlationId;
}

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return als.run(ctx, fn);
}

export function newCorrelationId(): string {
  return randomUUID();
}
