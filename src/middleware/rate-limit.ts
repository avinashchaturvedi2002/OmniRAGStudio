import type { Request, Response, NextFunction } from "express";

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  keyPrefix: string;
  keyGenerator?: (req: Request) => string;
  message?: string;
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const MAX_STORE_ENTRIES = 10_000;

/**
 * Lightweight in-memory fixed-window rate limiter with bounded memory cleanup
 * suitable for single-instance free-tier deployments.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const store = new Map<string, RateLimitEntry>();
  const {
    windowMs,
    max,
    keyPrefix,
    keyGenerator = (req) => req.ip || req.socket.remoteAddress || "unknown",
    message = "Too many requests. Please try again later.",
  } = options;

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of store.entries()) {
      if (entry.resetAt <= now) {
        store.delete(k);
      }
    }
  }, Math.max(windowMs, 60_000));
  cleanupInterval.unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const rawKey = keyGenerator(req);
    const key = `${keyPrefix}:${rawKey}`;

    let entry = store.get(key);
    if (!entry || entry.resetAt <= now) {
      if (store.size >= MAX_STORE_ENTRIES) {
        for (const [k, v] of store.entries()) {
          if (v.resetAt <= now) store.delete(k);
          if (store.size < MAX_STORE_ENTRIES) break;
        }
        if (store.size >= MAX_STORE_ENTRIES) {
          const oldestKey = store.keys().next().value;
          if (oldestKey !== undefined) store.delete(oldestKey);
        }
      }

      entry = { count: 1, resetAt: now + windowMs };
      store.set(key, entry);
      res.setHeader("X-RateLimit-Limit", String(max));
      res.setHeader("X-RateLimit-Remaining", String(Math.max(0, max - 1)));
      return next();
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));

    if (entry.count > max) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((entry.resetAt - now) / 1000)
      );
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        error: message,
        retryAfterSeconds: retryAfterSec,
      });
      return;
    }

    next();
  };
}
