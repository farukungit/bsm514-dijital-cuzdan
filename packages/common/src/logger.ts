import pino, { type Logger } from 'pino';
import { getContext } from './context.js';

/**
 * Log satırlarını tamponlayıp RabbitMQ'ya (cuzdan.logs exchange) gönderen hedef.
 * Kanal henüz hazır değilse satırlar sınırlı bir tamponda bekler; tampon dolarsa en eski atılır.
 * Böylece log gönderimi hiçbir zaman iş mantığını bloklamaz.
 */
export class LogShipper {
  private buffer: Record<string, unknown>[] = [];
  private sink: ((batch: Record<string, unknown>[]) => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly max = 2000;

  write(line: string): void {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (this.buffer.length >= this.max) this.buffer.shift();
      this.buffer.push(obj);
    } catch {
      /* JSON olmayan satır: yoksay */
    }
  }

  attach(sink: (batch: Record<string, unknown>[]) => void): void {
    this.sink = sink;
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), 300);
      this.timer.unref();
    }
  }

  flush(): void {
    if (!this.sink || this.buffer.length === 0) return;
    const batch = this.buffer.splice(0, 200);
    try {
      this.sink(batch);
    } catch {
      /* kuyruk erişilemezse log kaybı kabul edilir; stdout kopyası zaten var */
    }
  }
}

export function createLogger(service: string, shipper?: LogShipper): Logger {
  const level = process.env.LOG_LEVEL ?? 'info';
  const streams: pino.StreamEntry[] = [{ level: level as pino.Level, stream: process.stdout }];
  if (shipper) streams.push({ level: 'info', stream: shipper });
  return pino(
    {
      level,
      base: { service },
      timestamp: pino.stdTimeFunctions.isoTime,
      messageKey: 'msg',
      formatters: { level: (label) => ({ level: label }) },
      mixin() {
        const ctx = getContext();
        return ctx ? { correlationId: ctx.correlationId, ...(ctx.userId ? { userId: ctx.userId } : {}) } : {};
      },
      redact: { paths: ['password', '*.password', 'req.headers.authorization', 'authorization'], censor: '[gizli]' },
    },
    pino.multistream(streams),
  );
}

export type { Logger };
