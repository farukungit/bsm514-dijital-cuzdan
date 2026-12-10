/**
 * Gateway yönlendirme tablosu. Saf fonksiyon olduğu için birim testle doğrulanır.
 * Yol /api önekinden arındırılmış hâliyle eşleştirilir (ör. /v2/transfers/123).
 */
export type Upstream = 'auth' | 'wallet' | 'transfer' | 'audit';

export interface RouteRule {
  pattern: RegExp;
  upstream: Upstream;
  /** Kimlik doğrulama gerekmez (giriş/kayıt) */
  public?: boolean;
  /** Sıkı rate limit uygulanır (kaba kuvvet koruması) */
  sensitive?: boolean;
}

export const ROUTES: RouteRule[] = [
  { pattern: /^\/v1\/auth\/(login|register)$/, upstream: 'auth', public: true, sensitive: true },
  { pattern: /^\/v1\/auth(\/|$)/, upstream: 'auth' },
  { pattern: /^\/v1\/admin\/users(\/|$)/, upstream: 'auth' },
  { pattern: /^\/v[12]\/wallets(\/|$)/, upstream: 'wallet' },
  { pattern: /^\/v1\/admin\/(wallets|ledger)(\/|$)/, upstream: 'wallet' },
  { pattern: /^\/v[12]\/transfers(\/|$)/, upstream: 'transfer' },
  { pattern: /^\/v1\/admin\/(transfers|fault-injection|integrity-tests)(\/|$)/, upstream: 'transfer' },
  { pattern: /^\/v1\/(events|notifications)(\/|$)/, upstream: 'audit' },
  { pattern: /^\/v1\/admin\/(events|logs|traces|stats)(\/|$)/, upstream: 'audit' },
];

export interface RouteMatch {
  rule: RouteRule;
  path: string;
  admin: boolean;
}

/** /api/... yolunu eşleştirir. /internal, /.well-known gibi yollar asla eşleşmez (dışarı kapalı). */
export function matchRoute(url: string): RouteMatch | null {
  if (!url.startsWith('/api/')) return null;
  const full = url.slice(4);
  const path = full.split('?')[0];
  // Yol normalleştirme saldırılarına karşı: "..", "%2e", çift eğik çizgi reddedilir.
  if (/(\.\.|%2e|%2f|\/\/)/i.test(path)) return null;
  const rule = ROUTES.find((r) => r.pattern.test(path));
  if (!rule) return null;
  return { rule, path: full, admin: /^\/v\d+\/admin\//.test(path) };
}
