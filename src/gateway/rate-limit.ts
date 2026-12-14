// src/gateway/rate-limit.ts
// Tiny in-memory per-key failed-authentication limiter (sliding window). Keyed by client IP.

export class AuthFailureLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly lastAuditedAt = new Map<string, number>();

  constructor(
    private readonly maxFailures = 20,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now
  ) {}

  private prune(key: string): number[] {
    const cutoff = this.now() - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (list.length) {
      // Refresh insertion order so active keys are retained longest.
      this.hits.delete(key);
      this.hits.set(key, list);
    } else {
      this.hits.delete(key);
    }
    // Bound memory without wiping active blocked keys: prune expired entries first, then oldest.
    if (this.hits.size > 10_000) {
      for (const [k, ts] of this.hits) {
        const active = ts.filter((t) => t > cutoff);
        if (active.length) this.hits.set(k, active);
        else this.hits.delete(k);
        if (this.hits.size <= 8_000) break;
      }
      while (this.hits.size > 10_000) {
        const oldest = this.hits.keys().next().value;
        if (oldest === undefined) break;
        this.hits.delete(oldest);
      }
    }
    return list;
  }

  /** Seconds the caller must wait, or 0 when allowed. */
  retryAfterSec(key: string): number {
    const list = this.prune(key);
    if (list.length < this.maxFailures) return 0;
    return Math.max(1, Math.ceil((list[0] + this.windowMs - this.now()) / 1000));
  }

  /** True at most once per block window per key, preventing audit disk floods during 429 storms. */
  shouldAuditRateLimit(key: string): boolean {
    const now = this.now();
    const prev = this.lastAuditedAt.get(key);
    if (prev !== undefined && now - prev < this.windowMs) return false;
    this.lastAuditedAt.set(key, now);
    if (this.lastAuditedAt.size > 10_000) {
      for (const [k, t] of this.lastAuditedAt) {
        if (now - t >= this.windowMs) this.lastAuditedAt.delete(k);
      }
    }
    return true;
  }

  fail(key: string): void {
    const list = this.prune(key);
    list.push(this.now());
    this.hits.set(key, list);
  }
}

export function clientKey(
  req: { socket?: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> },
  trustedProxies?: ReadonlySet<string>
): string {
  const remote = req.socket?.remoteAddress ?? "unknown";
  if (trustedProxies && trustedProxies.has(remote) && req.headers) {
    const xff = req.headers["x-forwarded-for"];
    const raw = Array.isArray(xff) ? xff.join(",") : xff;
    if (raw) {
      const hops = raw.split(",").map((s) => s.trim()).filter(Boolean);
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!trustedProxies.has(hops[i]!)) return hops[i]!;
      }
    }
  }
  return remote;
}
