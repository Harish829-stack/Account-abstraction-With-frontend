import { httpRateLimited } from "../metrics/metrics";
import { createHash, timingSafeEqual } from "node:crypto";

/**
 * General per-client HTTP rate limit, shared across replicas through Redis.
 *
 * On by default (RATE_LIMIT_MAX requests per RATE_LIMIT_WINDOW_MS, default 300 per 60 s); RATE_LIMIT_MAX=0 turns it off.
 * Exempt: health probes (the orchestrator polls them), signed provider webhooks (bursty, verified by signature) and
 * calls from the agent service carrying the signing-service token (they arrive from one private address on behalf of
 * many users, which have their own per-wallet limits in that service).
 *
 * If Redis is unavailable the limit falls back to a per-process window instead of failing every request.
 */

export interface RateLimitStore {
  rateLimit(key: string, windowMs: number): Promise<{ count: number; resetMs: number } | null>;
}

interface Req {
  ip?: string;
  socket: { remoteAddress?: string };
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
}
interface Res {
  setHeader(name: string, value: string): void;
  status(code: number): { json(body: unknown): void };
}

const EXEMPT_PATHS = new Set(["/health", "/health/ready", "/webhooks/alchemy"]);

function sameSecret(supplied: unknown, expected: string | undefined): boolean {
  if (typeof supplied !== "string" || !expected || Buffer.byteLength(expected) < 32) return false;
  const a = createHash("sha256").update(supplied).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function createHttpRateLimit(store: RateLimitStore, env: Record<string, string | undefined> = process.env) {
  const max = env.RATE_LIMIT_MAX === undefined || env.RATE_LIMIT_MAX === "" ? 300 : Number(env.RATE_LIMIT_MAX);
  if (!Number.isFinite(max) || max <= 0) return null;
  const windowMs = Number(env.RATE_LIMIT_WINDOW_MS) > 0 ? Number(env.RATE_LIMIT_WINDOW_MS) : 60_000;
  const prefix = env.RATE_LIMIT_PREFIX || "rl:http:";

  const local = new Map<string, { count: number; resetAt: number }>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of local) if (value.resetAt <= now) local.delete(key);
  }, Math.max(windowMs, 10_000));
  sweep.unref();

  const localHit = (key: string) => {
    const now = Date.now();
    const current = local.get(key);
    const bucket = current && current.resetAt > now ? current : { count: 0, resetAt: now + windowMs };
    bucket.count += 1;
    local.set(key, bucket);
    return { count: bucket.count, resetMs: bucket.resetAt - now };
  };

  return async (req: Req, res: Res, next: (error?: unknown) => void) => {
    try {
      const path = req.path.replace(/\/+$/, "").toLowerCase() || "/";
      if (req.method === "OPTIONS" || EXEMPT_PATHS.has(path)) return next();
      if (sameSecret(req.headers["x-signing-service-token"], env.SIGNING_SERVICE_TOKEN)) return next();

      const client = req.ip || req.socket.remoteAddress || "unknown";
      // Hash the address so raw client IPs are not written to Redis keys.
      const id = createHash("sha256").update(client).digest("base64url").slice(0, 22);
      const result = (await store.rateLimit(`${prefix}${id}`, windowMs)) ?? localHit(id);

      res.setHeader("RateLimit-Limit", String(max));
      res.setHeader("RateLimit-Remaining", String(Math.max(0, max - result.count)));
      res.setHeader("RateLimit-Reset", String(Math.ceil(result.resetMs / 1000)));
      if (result.count > max) {
        res.setHeader("Retry-After", String(Math.ceil(result.resetMs / 1000)));
        httpRateLimited.inc();
        res.status(429).json({ statusCode: 429, message: "Too many requests", error: "Too Many Requests" });
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
