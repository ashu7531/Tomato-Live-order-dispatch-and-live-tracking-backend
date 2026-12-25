import type { NextFunction, Request, Response } from "express";
import type { ApiErrorBody } from "../types/domain.js";

interface Bucket {
  count: number;
  resetAtMs: number;
}

export interface RateLimitOptions {
  enabled: boolean;
  windowSeconds: number;
  maxRequests: number;
}

/**
 * Lightweight fixed-window per-IP rate limiter (Bonus feature).
 * Skips /health and /docs so monitoring and API docs are never blocked.
 * Note: for multi-replica production deployments, move counters to Redis (INCR + EXPIRE).
 */
export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();
  const windowMs = options.windowSeconds * 1000;

  // Periodically prune expired buckets so memory stays bounded
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAtMs <= now) {
        buckets.delete(key);
      }
    }
  }, Math.max(10_000, windowMs));
  cleanupTimer.unref();

  return function rateLimitMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ): void {
    if (!options.enabled) {
      next();
      return;
    }

    // Never throttle health checks or interactive OpenAPI docs
    if (
      req.path === "/health" ||
      req.path === "/docs" ||
      req.path.startsWith("/docs/") ||
      req.path === "/docs.json"
    ) {
      next();
      return;
    }

    const clientKey =
      (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ||
      req.ip ||
      req.socket.remoteAddress ||
      "unknown";

    const now = Date.now();
    let bucket = buckets.get(clientKey);
    if (!bucket || bucket.resetAtMs <= now) {
      bucket = { count: 0, resetAtMs: now + windowMs };
      buckets.set(clientKey, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, options.maxRequests - bucket.count);
    const resetUnixSeconds = Math.ceil(bucket.resetAtMs / 1000);

    res.setHeader("X-RateLimit-Limit", String(options.maxRequests));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(resetUnixSeconds));

    if (bucket.count > options.maxRequests) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((bucket.resetAtMs - now) / 1000)
      );
      res.setHeader("Retry-After", String(retryAfterSeconds));
      const body: ApiErrorBody = {
        error: {
          code: "RATE_LIMIT_EXCEEDED",
          message: `Too many requests. Please retry after ${retryAfterSeconds} second(s).`,
        },
      };
      res.status(429).json(body);
      return;
    }

    next();
  };
}
