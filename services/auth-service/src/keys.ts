import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, importJWK, SignJWT, type JWK, type KeyLike } from 'jose';
import type { Pool } from '@cuzdan/common';
import { JWT_AUDIENCE, JWT_ISSUER } from '@cuzdan/common';

export interface SigningKey {
  kid: string;
  privateKey: KeyLike | Uint8Array;
  publicJwk: JWK;
}

/** Veritabanındaki en yeni anahtarı yükler; yoksa yeni bir RS256 anahtar çifti üretip saklar. */
export async function loadOrCreateKey(pool: Pool): Promise<SigningKey> {
  const { rows } = await pool.query<{ kid: string; private_jwk: JWK; public_jwk: JWK }>(
    'SELECT kid, private_jwk, public_jwk FROM signing_keys ORDER BY created_at DESC LIMIT 1',
  );
  if (rows[0]) {
    return { kid: rows[0].kid, privateKey: await importJWK(rows[0].private_jwk, 'RS256'), publicJwk: rows[0].public_jwk };
  }
  const { privateKey, publicKey } = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
  const kid = randomUUID();
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: 'RS256' };
  await pool.query('INSERT INTO signing_keys (kid, private_jwk, public_jwk) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [kid, privateJwk, publicJwk]);
  return { kid, privateKey, publicJwk };
}

export const TOKEN_TTL_SECONDS = 60 * 60;

export async function issueToken(key: SigningKey, user: { id: string; email: string; fullName: string; role: string }): Promise<string> {
  return new SignJWT({ role: user.role, email: user.email, name: user.fullName })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid, typ: 'JWT' })
    .setSubject(user.id)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setJti(randomUUID())
    .setExpirationTime(`${TOKEN_TTL_SECONDS}s`)
    .sign(key.privateKey);
}
