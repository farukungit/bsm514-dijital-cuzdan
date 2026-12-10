import type { Logger } from 'pino';
import { AppError } from './errors.js';

export type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface BreakerOptions {
  /** Art arda kaç hata devreyi açar */
  failureThreshold: number;
  /** Açık kaldığı süre; sonra tek bir deneme çağrısına izin verilir (HALF_OPEN) */
  openMs: number;
}

/**
 * Basit devre kesici. Bağımlılık art arda hata verirse bir süre çağrı yapmadan hızlıca
 * hata döner (cascading failure ve gereksiz bekleme önlenir). Süre dolunca tek bir deneme
 * yapılır; başarılıysa devre kapanır.
 */
export class CircuitBreaker {
  private state: BreakerState = 'CLOSED';
  private failures = 0;
  private openedAt = 0;
  private probing = false;

  constructor(
    readonly name: string,
    private readonly log: Logger,
    private readonly opts: BreakerOptions = { failureThreshold: 5, openMs: 10_000 },
  ) {}

  get status(): { name: string; state: BreakerState; failures: number } {
    this.refresh();
    return { name: this.name, state: this.state, failures: this.failures };
  }

  private refresh(): void {
    if (this.state === 'OPEN' && Date.now() - this.openedAt >= this.opts.openMs) this.state = 'HALF_OPEN';
  }

  /** shouldTrip: yalnız altyapı hataları (ulaşılamama, 5xx) devreyi etkiler; iş kuralı reddi (4xx) etkilemez. */
  async exec<T>(fn: () => Promise<T>, shouldTrip: (err: unknown) => boolean = () => true): Promise<T> {
    this.refresh();
    if (this.state === 'OPEN' || (this.state === 'HALF_OPEN' && this.probing)) {
      throw new AppError(503, 'CIRCUIT_OPEN', `${this.name} devre kesici açık; çağrı yapılmadı`);
    }
    const probe = this.state === 'HALF_OPEN';
    if (probe) this.probing = true;
    try {
      const r = await fn();
      if (this.state !== 'CLOSED') this.log.info({ breaker: this.name }, 'devre kesici kapandı');
      this.state = 'CLOSED';
      this.failures = 0;
      return r;
    } catch (err) {
      if (shouldTrip(err)) {
        this.failures++;
        if (probe || this.failures >= this.opts.failureThreshold) {
          if ((this.state as BreakerState) !== 'OPEN') this.log.warn({ breaker: this.name, failures: this.failures }, 'devre kesici AÇILDI');
          this.state = 'OPEN';
          this.openedAt = Date.now();
        }
      }
      throw err;
    } finally {
      if (probe) this.probing = false;
    }
  }
}
