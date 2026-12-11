import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Logger } from "@nestjs/common";
import { AppModule } from "./app.module";
import { assertValidEnv } from "./config/env.validation";
import { createHttpRateLimit } from "./common/http-rate-limit";
import { RedisService } from "./redis/redis.service";
import { observeHttp } from "./metrics/metrics";
import { captureError, flushErrorTracking, initErrorTracking } from "./observability/error-tracking";
import { ErrorTrackingFilter } from "./observability/error-tracking.filter";
import { HttpAdapterHost } from "@nestjs/core";

type RequestLike = {
  ip?: string;
  socket: { remoteAddress?: string };
  method: string;
  path: string;
  originalUrl: string;
  route?: { path?: string };
  headers: Record<string, string | string[] | undefined>;
};
type ResponseLike = {
  statusCode: number;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => { json: (body: unknown) => void };
  on: (event: "finish", callback: () => void) => void;
};
type NextFunction = (error?: unknown) => void;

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

const processLogger = new Logger("Process");
// A stray rejected promise is logged instead of silently ignored; an uncaught exception leaves the process in an
// unknown state, so it is logged and the process exits for the platform to restart it.
initErrorTracking();
process.on("unhandledRejection", (reason) => {
  captureError(reason, { source: "unhandledRejection" });
  processLogger.error(`Unhandled promise rejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
});
process.on("uncaughtException", (error) => {
  processLogger.error(`Uncaught exception, exiting: ${error.stack || error.message}`);
  captureError(error, { source: "uncaughtException" });
  void flushErrorTracking().finally(() => process.exit(1));
});

async function bootstrap() {
  // Fail fast on bad configuration (production) before connecting to anything.
  assertValidEnv(process.env, { warn: (m: string) => processLogger.warn(m), error: (m: string) => processLogger.error(m) });

  // rawBody keeps the exact bytes of each request: webhook signatures are computed over them, not over parsed JSON.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  app.useGlobalFilters(new ErrorTrackingFilter(app.get(HttpAdapterHost).httpAdapter));
  app.useBodyParser("json", { limit: process.env.HTTP_JSON_BODY_LIMIT || "1mb" });
  const logger = new Logger("HTTP");

  // Run OnModuleDestroy hooks on SIGTERM/SIGINT: workers stop, leases are released, Prisma/Redis disconnect cleanly.
  app.enableShutdownHooks();
  // Behind a load balancer req.ip is the balancer unless Express is told how many proxy hops to trust.
  const trustProxy = process.env.TRUST_PROXY;
  if (trustProxy) app.set("trust proxy", /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === "true");
  else if (process.env.NODE_ENV === "production") {
    logger.warn("TRUST_PROXY is not set: behind a load balancer every client shares one address for rate limiting.");
  }
  app.disable("x-powered-by");
  app.use((_req: RequestLike, res: ResponseLike, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-site");
    res.setHeader("Cache-Control", "no-store");
    if (process.env.NODE_ENV === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  });

  // Shared across replicas through Redis; on by default (RATE_LIMIT_MAX=0 turns it off).
  const rateLimit = createHttpRateLimit(app.get(RedisService));
  if (rateLimit) app.use(rateLimit);

  app.use((req: RequestLike, res: ResponseLike, next: NextFunction) => {
    const started = Date.now();
    res.on("finish", () => {
      // Path without the query string: query values (addresses, hashes) stay out of the logs.
      const ms = Date.now() - started;
      logger.log(`${req.method} ${req.originalUrl.split("?")[0]} ${res.statusCode} ${ms}ms`);
      observeHttp(req.method, req.route?.path, res.statusCode, ms / 1000);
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

bootstrap().catch((error: Error) => {
  processLogger.error(`Startup failed: ${error.message}`);
  process.exit(1);
});
