import { timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Errors } from './errors.js';
import { getContext } from './context.js';

export type Role = 'USER' | 'ADMIN';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export const JWT_ISSUER = 'cuzdan-auth';
export const JWT_AUDIENCE = 'cuzdan-api';

/**
 * RS256 JWT doğrulayıcı. Açık anahtar auth-service'in JWKS uç noktasından çekilir ve önbelleğe alınır;
 * bilinmeyen bir anahtar kimliği (kid) gelirse otomatik tekrar çekilir (anahtar rotasyonu desteği).
 */
export class JwtVerifier {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(jwksUrl: string) {
    this.jwks = createRemoteJWKSet(new URL(jwksUrl), { cooldownDuration: 5_000, cacheMaxAge: 10 * 60_000 });
  }

  async verify(token: string): Promise<AuthUser> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.jwks, { issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithms: ['RS256'] }));
    } catch {
      throw Errors.unauthorized('Token geçersiz veya süresi dolmuş');
    }
    const role = payload.role as Role;
    if (!payload.sub || (role !== 'USER' && role !== 'ADMIN')) throw Errors.unauthorized('Token içeriği geçersiz');
    return { id: payload.sub, email: String(payload.email ?? ''), name: String(payload.name ?? ''), role };
  }

  /** Fastify preHandler: Authorization: Bearer <token> başlığını doğrular. */
  authenticate = async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw Errors.unauthorized();
    const user = await this.verify(header.slice(7));
    request.authUser = user;
    const ctx = getContext();
    if (ctx) {
      ctx.userId = user.id;
      ctx.role = user.role;
    }
  };
}

export function requireRole(...roles: Role[]) {
  return async (request: FastifyRequest): Promise<void> => {
    if (!request.authUser) throw Errors.unauthorized();
    if (!roles.includes(request.authUser.role)) throw Errors.forbidden(`Bu işlem yalnız ${roles.join('/')} rolüne açıktır`);
  };
}

/** /internal/* uçları için: servisler arası paylaşılan anahtar (ağ izolasyonuna ek savunma). */
export async function requireInternalKey(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const expected = process.env.INTERNAL_API_KEY ?? '';
  const got = String(request.headers['x-internal-key'] ?? '');
  const ok = expected.length > 0 && got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  if (!ok) throw Errors.forbidden('İç servis anahtarı geçersiz');
}

export function currentUser(request: FastifyRequest): AuthUser {
  if (!request.authUser) throw Errors.unauthorized();
  return request.authUser;
}
