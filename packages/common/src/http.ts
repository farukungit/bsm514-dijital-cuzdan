import { CORRELATION_HEADER, getCorrelationId } from './context.js';
import type { Problem } from './errors.js';

/** Servisler arası senkron çağrıda alınan hata. Upstream'in problem gövdesini taşır. */
export class UpstreamError extends Error {
  constructor(
    public readonly service: string,
    public readonly status: number,
    public readonly problem?: Problem,
  ) {
    super(problem?.detail ?? `${service} ${status} döndü`);
    this.name = 'UpstreamError';
  }
  get code(): string {
    return this.problem?.code ?? (this.status === 0 ? 'UPSTREAM_UNREACHABLE' : 'UPSTREAM_ERROR');
  }
}

export interface ServiceCallOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Servisler arası HTTP çağrısı: korelasyon ID'sini ve iç servis anahtarını otomatik ekler,
 * zaman aşımı uygular, hata durumunda UpstreamError fırlatır.
 */
export async function callService<T>(service: string, url: string, opts: ServiceCallOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-internal-key': process.env.INTERNAL_API_KEY ?? '',
    ...opts.headers,
  };
  const cid = getCorrelationId();
  if (cid) headers[CORRELATION_HEADER] = cid;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
  } catch (err) {
    throw new UpstreamError(service, 0, {
      type: 'about:blank',
      title: 'Servise ulaşılamadı',
      status: 503,
      code: 'UPSTREAM_UNREACHABLE',
      detail: `${service} servisine ulaşılamadı: ${(err as Error).message}`,
    });
  }
  const text = await res.text();
  const json = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) throw new UpstreamError(service, res.status, json as Problem);
  return json as T;
}
