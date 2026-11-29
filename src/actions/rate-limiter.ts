export interface ActionRateLimiterOptions {
  minCooldownMs: number;
  maxPerMinute: number;
  now?: () => number;
}

export type RateLimitCheckResult =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number; reason: string };

/**
 * In-memory outbound WhatsApp action rate limiter.
 * Prevents prompt loops from triggering rapid burst messaging or account bans.
 */
export class ActionRateLimiter {
  private readonly minCooldownMs: number;
  private readonly maxPerMinute: number;
  private readonly now: () => number;
  private timestampsMs: number[] = [];

  constructor(options: ActionRateLimiterOptions) {
    this.minCooldownMs = Math.max(100, options.minCooldownMs);
    this.maxPerMinute = Math.max(1, options.maxPerMinute);
    this.now = options.now ?? Date.now;
  }

  public tryAcquire(): RateLimitCheckResult {
    const currentMs = this.now();
    const windowStart = currentMs - 60_000;
    this.timestampsMs = this.timestampsMs.filter((t) => t > windowStart);

    const lastAt = this.timestampsMs[this.timestampsMs.length - 1];
    if (lastAt !== undefined) {
      const elapsed = currentMs - lastAt;
      if (elapsed < this.minCooldownMs) {
        return {
          allowed: false,
          retryAfterMs: this.minCooldownMs - elapsed,
          reason: `Outbound cooldown active (${this.minCooldownMs}ms minimum spacing)`,
        };
      }
    }

    if (this.timestampsMs.length >= this.maxPerMinute) {
      const oldest = this.timestampsMs[0]!;
      const retryAfterMs = Math.max(1, oldest + 60_000 - currentMs);
      return {
        allowed: false,
        retryAfterMs,
        reason: `Per-minute outbound cap (${this.maxPerMinute}/min) reached`,
      };
    }

    this.timestampsMs.push(currentMs);
    return { allowed: true };
  }
}
