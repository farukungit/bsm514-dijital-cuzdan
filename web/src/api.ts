// Tüm çağrılar yalnız API gateway üzerinden gider; arayüz hiçbir servise doğrudan bağlanmaz.
export const API_BASE: string = import.meta.env.VITE_API_URL ?? 'http://localhost:8080/api';

export interface Problem {
  type?: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  correlationId?: string;
  errors?: { path?: string; message?: string }[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly problem: Problem,
    readonly correlationId?: string,
  ) {
    super(problem.detail ?? problem.title);
  }
}

export interface Session {
  token: string;
  role: 'USER' | 'ADMIN';
  email: string;
  name: string;
  userId: string;
  exp: number;
}

const KEY = 'cuzdan.session';

function decode(token: string): Session | null {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0)));
    const p = JSON.parse(json) as { role: 'USER' | 'ADMIN'; email: string; name: string; sub: string; exp: number };
    return { token, role: p.role, email: p.email, name: p.name, userId: p.sub, exp: p.exp };
  } catch {
    return null;
  }
}

let session: Session | null = (() => {
  const raw = sessionStorage.getItem(KEY);
  const s = raw ? decode(raw) : null;
  return s && s.exp * 1000 > Date.now() ? s : null;
})();

const listeners = new Set<(s: Session | null) => void>();

export function getSession(): Session | null {
  return session;
}

export function onSession(fn: (s: Session | null) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setSession(token: string | null): void {
  session = token ? decode(token) : null;
  if (session) sessionStorage.setItem(KEY, session.token);
  else sessionStorage.removeItem(KEY);
  listeners.forEach((fn) => fn(session));
}

export interface CallOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ApiResult<T> {
  data: T;
  status: number;
  headers: Headers;
  correlationId?: string;
}

export async function call<T>(path: string, opts: CallOptions = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: 'application/json', ...opts.headers };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (session) headers.authorization = `Bearer ${session.token}`;
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new ApiError(0, { title: 'Gateway erişilemiyor', status: 0, code: 'NETWORK', detail: `${API_BASE} yanıt vermiyor` });
  }
  const correlationId = res.headers.get('x-correlation-id') ?? undefined;
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : undefined;
  if (!res.ok) {
    const problem = (data as Problem | undefined) ?? { title: res.statusText, status: res.status, code: 'HTTP_' + res.status };
    if (res.status === 401 && session && !path.startsWith('/v1/auth/')) setSession(null);
    throw new ApiError(res.status, problem, problem.correlationId ?? correlationId);
  }
  return { data: data as T, status: res.status, headers: res.headers, correlationId };
}

export const get = async <T,>(path: string, signal?: AbortSignal): Promise<T> => (await call<T>(path, { signal })).data;

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const extra = err.problem.errors?.map((e) => e.message).filter(Boolean).join('; ');
    return `${err.problem.detail ?? err.problem.title}${extra ? ` (${extra})` : ''}`;
  }
  return (err as Error)?.message ?? String(err);
}
