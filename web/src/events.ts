import { API_BASE, getSession } from './api';

// SSE: EventSource Authorization başlığı gönderemediği için akış fetch + ReadableStream ile okunur.
// Bağlantı koparsa sunucunun önerdiği "retry" süresi kadar bekleyip yeniden bağlanır.

export interface DomainEvent {
  eventId: string;
  type: string;
  source: string;
  correlationId?: string;
  transferId?: string;
  occurredAt: string;
  data: Record<string, unknown> & {
    transferId?: string;
    step?: string;
    status?: string;
    compensation?: boolean;
    attempt?: number;
    detail?: string | null;
    transferStatus?: string;
    amountMinor?: number;
    fromAccountNo?: string;
    toAccountNo?: string;
    failureCode?: string | null;
    failureMessage?: string | null;
    testRunId?: string | null;
  };
}

export type StreamState = 'connecting' | 'open' | 'closed';

type Handler = (e: DomainEvent) => void;
const handlers = new Set<Handler>();
const stateHandlers = new Set<(s: StreamState) => void>();
let state: StreamState = 'closed';
let ctrl: AbortController | null = null;

function setState(s: StreamState) {
  state = s;
  stateHandlers.forEach((fn) => fn(s));
}

export function subscribe(fn: Handler): () => void {
  handlers.add(fn);
  return () => handlers.delete(fn);
}

export function onStreamState(fn: (s: StreamState) => void): () => void {
  stateHandlers.add(fn);
  fn(state);
  return () => stateHandlers.delete(fn);
}

export function stopStream(): void {
  ctrl?.abort();
  ctrl = null;
  setState('closed');
}

export function startStream(): void {
  stopStream();
  const c = new AbortController();
  ctrl = c;
  void loop(c.signal);
}

async function loop(signal: AbortSignal) {
  let retry = 3000;
  while (!signal.aborted) {
    const s = getSession();
    if (!s) return setState('closed');
    setState('connecting');
    try {
      const res = await fetch(`${API_BASE}/v1/events/stream`, {
        headers: { authorization: `Bearer ${s.token}`, accept: 'text/event-stream' },
        signal,
      });
      if (!res.ok || !res.body) throw new Error('stream ' + res.status);
      setState('open');
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let type = 'message';
          const data: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) type = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
            else if (line.startsWith('retry:')) retry = Number(line.slice(6)) || retry;
          }
          if (!data.length || type === 'hello') continue;
          try {
            const ev = JSON.parse(data.join('\n')) as DomainEvent;
            handlers.forEach((fn) => fn(ev));
          } catch {
            /* bozuk çerçeve: atla */
          }
        }
      }
    } catch {
      if (signal.aborted) return;
    }
    if (signal.aborted) return;
    setState('connecting');
    await new Promise((r) => setTimeout(r, retry));
  }
}
