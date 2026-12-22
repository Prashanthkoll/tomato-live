import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "./errors.js";

interface WindowBucket {
  timestamps: number[];
}

export interface RateLimitRule {
  max: number;
  windowMs: number;
  keyFn?: (request: FastifyRequest) => string;
}

/**
 * In-memory sliding-window rate limiter (Bonus feature).
 * Protects endpoints while allowing high-frequency rider pings and simulator bursts.
 */
export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, WindowBucket>();
  private lastCleanup = Date.now();

  constructor(private readonly enabled: boolean) {}

  check(key: string, rule: RateLimitRule): { allowed: boolean; remaining: number; retryAfterSec: number } {
    if (!this.enabled) {
      return { allowed: true, remaining: rule.max, retryAfterSec: 0 };
    }

    const now = Date.now();
    const cutoff = now - rule.windowMs;

    if (now - this.lastCleanup > 60_000) {
      this.cleanup(now);
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      this.buckets.set(key, bucket);
    }

    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }

    if (bucket.timestamps.length >= rule.max) {
      const oldest = bucket.timestamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + rule.windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    bucket.timestamps.push(now);
    return {
      allowed: true,
      remaining: Math.max(0, rule.max - bucket.timestamps.length),
      retryAfterSec: 0,
    };
  }

  preHandler(name: string, rule: RateLimitRule) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const subject = rule.keyFn ? rule.keyFn(request) : request.auth?.sub ?? request.ip;
      const result = this.check(`${name}:${subject}`, rule);
      reply.header("X-RateLimit-Limit", String(rule.max));
      reply.header("X-RateLimit-Remaining", String(result.remaining));
      if (!result.allowed) {
        reply.header("Retry-After", String(result.retryAfterSec));
        throw new AppError(
          429,
          "RATE_LIMITED",
          `Rate limit exceeded. Retry in ${result.retryAfterSec}s`,
          { retry_after_sec: result.retryAfterSec },
        );
      }
    };
  }

  private cleanup(now: number): void {
    this.lastCleanup = now;
    const staleCutoff = now - 5 * 60_000;
    for (const [key, bucket] of this.buckets.entries()) {
      while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= staleCutoff) {
        bucket.timestamps.shift();
      }
      if (bucket.timestamps.length === 0) {
        this.buckets.delete(key);
      }
    }
  }
}
