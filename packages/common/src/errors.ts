import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { getCorrelationId } from './context.js';

/** Uygulama hatası: RFC 7807 problem+json gövdesine dönüştürülür. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

const titles: Record<number, string> = {
  400: 'Geçersiz istek',
  401: 'Kimlik doğrulanamadı',
  403: 'Yetkisiz işlem',
  404: 'Bulunamadı',
  409: 'Çakışma',
  422: 'İşlenemeyen istek',
  429: 'Çok fazla istek',
  500: 'Sunucu hatası',
  502: 'Bağımlı servis hatası',
  503: 'Servis kullanılamıyor',
};

export const Errors = {
  badRequest: (code: string, msg: string, extra?: Record<string, unknown>) => new AppError(400, code, msg, extra),
  unauthorized: (msg = 'Geçerli bir erişim token’ı gerekli') => new AppError(401, 'UNAUTHORIZED', msg),
  forbidden: (msg = 'Bu işlem için yetkiniz yok') => new AppError(403, 'FORBIDDEN', msg),
  notFound: (code: string, msg: string) => new AppError(404, code, msg),
  conflict: (code: string, msg: string, extra?: Record<string, unknown>) => new AppError(409, code, msg, extra),
  unprocessable: (code: string, msg: string, extra?: Record<string, unknown>) => new AppError(422, code, msg, extra),
  unavailable: (code: string, msg: string) => new AppError(503, code, msg),
};

export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  instance?: string;
  correlationId?: string;
  errors?: { field: string; message: string }[];
  [k: string]: unknown;
}

export function toProblem(status: number, code: string, detail: string, instance?: string, extra: Record<string, unknown> = {}): Problem {
  return {
    type: `https://cuzdan.dev/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    title: titles[status] ?? 'Hata',
    status,
    code,
    detail,
    instance,
    correlationId: getCorrelationId(),
    ...extra,
  };
}

export function sendProblem(reply: FastifyReply, p: Problem): FastifyReply {
  return reply.status(p.status).type('application/problem+json').send(p);
}

/** Fastify için merkezi hata işleyici: her hata tek tip problem+json'a çevrilir. */
export function problemErrorHandler(error: FastifyError | AppError | Error, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof AppError) {
    if (error.status >= 500) request.log.error({ err: error }, error.message);
    else request.log.info({ code: error.code, status: error.status }, error.message);
    return sendProblem(reply, toProblem(error.status, error.code, error.message, request.url, error.extra));
  }
  const fe = error as FastifyError & { validation?: { instancePath?: string; params?: Record<string, unknown>; message?: string }[] };
  if (fe.validation) {
    const errors = fe.validation.map((v) => ({
      field:
        (v.instancePath ?? '').replace(/^\//, '').replace(/\//g, '.') ||
        String(v.params?.missingProperty ?? v.params?.additionalProperty ?? fe.validationContext ?? ''),
      message: v.message ?? 'geçersiz değer',
    }));
    return sendProblem(reply, toProblem(400, 'VALIDATION_ERROR', 'İstek gövdesi/parametreleri sözleşmeye uymuyor', request.url, { errors }));
  }
  const status = fe.statusCode && fe.statusCode >= 400 ? fe.statusCode : 500;
  if (status === 429) return sendProblem(reply, toProblem(429, 'RATE_LIMITED', 'İstek sınırı aşıldı, biraz sonra tekrar deneyin', request.url));
  if (status >= 500) request.log.error({ err: error }, 'beklenmeyen hata');
  const code = status >= 500 ? 'INTERNAL_ERROR' : (fe.code ?? 'BAD_REQUEST');
  const detail = status >= 500 ? 'Beklenmeyen bir hata oluştu' : error.message;
  return sendProblem(reply, toProblem(status, code, detail, request.url));
}
