/**
 * Sabit pencereli (fixed window) rate limit. Tek gateway örneği için bellek içi tutulur;
 * yatay ölçeklemede aynı arayüz Redis ile gerçeklenebilir (bkz. docs/KARARLAR.md).
 */
export interface LimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSec: number;
}

export class FixedWindowLimiter {
  private windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): LimitResult {
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || t - w.start >= this.windowMs) {
      w = { start: t, count: 0 };
      this.windows.set(key, w);
      if (this.windows.size > 50_000) this.sweep(t);
    }
    w.count++;
    return {
      allowed: w.count <= this.limit,
      limit: this.limit,
      remaining: Math.max(0, this.limit - w.count),
      resetSec: Math.ceil((w.start + this.windowMs - t) / 1000),
    };
  }

  private sweep(t: number): void {
    for (const [k, w] of this.windows) if (t - w.start >= this.windowMs) this.windows.delete(k);
  }
}
