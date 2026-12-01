import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Logger } from "@nestjs/common";
import { AppModule } from "./app.module";

type RequestLike = {
  ip?: string;
  socket: { remoteAddress?: string };
  method: string;
  originalUrl: string;
};
type ResponseLike = {
  statusCode: number;
  status: (code: number) => { json: (body: unknown) => void };
  on: (event: "finish", callback: () => void) => void;
};
type NextFunction = () => void;

function parseCorsOrigins(): boolean | string[] {
  const raw = process.env.CORS_ORIGINS || process.env.CORS_ORIGIN || "";
  const origins = raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length > 0) return origins;
  // No explicit list: allow only the app's own origin (the one wallet sign-in is bound to), never "any origin".
  try {
    return [new URL(process.env.AUTH_ORIGIN || "").origin];
  } catch {
    return false;
  }
}

function createRateLimitMiddleware() {
  const maxRequests = Number(process.env.RATE_LIMIT_MAX || 0);
  if (!Number.isFinite(maxRequests) || maxRequests <= 0) return null;

  const windowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000);
  const hits = new Map<string, { count: number; resetAt: number }>();

  // Drop expired windows periodically so many distinct clients cannot grow this map without bound.
  setInterval(() => {
    const now = Date.now();
    for (const [key, value] of hits) if (value.resetAt <= now) hits.delete(key);
  }, Math.max(windowMs, 10_000)).unref();

  return (req: RequestLike, res: ResponseLike, next: NextFunction) => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const current = hits.get(key);
    const bucket = current && current.resetAt > now
      ? current
      : { count: 0, resetAt: now + windowMs };

    bucket.count += 1;
    hits.set(key, bucket);

    if (bucket.count > maxRequests) {
      res.status(429).json({ statusCode: 429, message: "Too many requests", error: "Too Many Requests" });
      return;
    }

    next();
  };
}

async function bootstrap() {
  // rawBody keeps the exact bytes of each request: webhook signatures are computed over them, not over parsed JSON.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  app.useBodyParser("json", { limit: process.env.HTTP_JSON_BODY_LIMIT || "1mb" });
  const logger = new Logger("HTTP");

  // Run OnModuleDestroy hooks on SIGTERM/SIGINT: workers stop, leases are released, Prisma/Redis disconnect cleanly.
  app.enableShutdownHooks();
  // Behind a load balancer req.ip is the balancer unless Express is told how many proxy hops to trust.
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy) app.set("trust proxy", /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === "true");
  app.disable("x-powered-by");
  app.use((_req: RequestLike, res: ResponseLike & { setHeader: (name: string, value: string) => void }, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    res.setHeader("Cache-Control", "no-store");
    if (process.env.NODE_ENV === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  });

  const rateLimitMiddleware = createRateLimitMiddleware();
  if (rateLimitMiddleware) app.use(rateLimitMiddleware);
  app.use((req: RequestLike, res: ResponseLike, next: NextFunction) => {
    const started = Date.now();
    res.on("finish", () => {
      logger.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - started}ms`);
    });
    next();
  });

  app.enableCors({
    origin: parseCorsOrigins(),
    credentials: true
  });

  const port = Number(process.env.PORT || 3001);
  const host = process.env.HOST || "127.0.0.1";
  await app.listen(port, host);
  // keep-alive longer than typical load-balancer idle timeouts (60s) avoids 502s on reused connections; a request
  // must still arrive completely within 2 minutes (slow-client protection; long SSE responses are unaffected).
  const server = app.getHttpServer() as { headersTimeout: number; requestTimeout: number; keepAliveTimeout: number };
  server.keepAliveTimeout = 61_000;
  server.headersTimeout = 62_000;
  server.requestTimeout = 120_000;
}

void bootstrap();
