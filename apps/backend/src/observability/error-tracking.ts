import * as Sentry from "@sentry/node";

/**
 * Opt-in error tracking. Nothing is sent and nothing is initialised unless SENTRY_DSN is set, so existing deployments
 * behave exactly as before. This is a wallet backend: events are scrubbed so that request data, auth headers, cookies
 * and anything that looks like a private key or session secret never leave the process.
 */
const HEX_SECRET = /0x[0-9a-fA-F]{64}\b/g; // private keys, session keys and tx hashes alike (hashes are low value in an error report)
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

export function scrubString(value: string): string {
  return value.replace(HEX_SECRET, "0x[redacted]").replace(BEARER, "$1 [redacted]");
}

/** Removes request payloads and redacts secrets in messages and exception text. Exported for tests. */
export function scrubEvent<T extends Sentry.ErrorEvent>(event: T): T {
  delete event.request; // headers (cookies, Authorization), query string and body
  delete event.user;
  delete event.server_name;
  if (event.message) event.message = scrubString(event.message);
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrubString(ex.value);
  event.breadcrumbs = (event.breadcrumbs ?? [])
    .filter((b) => b.category !== "http" && b.category !== "fetch" && b.category !== "console")
    .map((b) => (b.message ? { ...b, message: scrubString(b.message), data: undefined } : { ...b, data: undefined }));
  return event;
}

function sampleRate(raw: string | undefined): number {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0;
}

let enabled = false;

/** Returns true when error tracking was switched on. Safe to call more than once. */
export function initErrorTracking(env: NodeJS.ProcessEnv = process.env): boolean {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn || enabled) return enabled;
  Sentry.init({
    dsn,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV || "development",
    release: env.SENTRY_RELEASE || env.RAILWAY_GIT_COMMIT_SHA || undefined,
    // SDK v11 collects headers, cookies, query strings and HTTP bodies by default: switch every one of them off.
    // scrubEvent below is a second layer for anything that still slips through (messages, breadcrumbs).
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    // Tracing is off unless explicitly sampled (it also adds request overhead); errors are always reported.
    tracesSampleRate: sampleRate(env.SENTRY_TRACES_SAMPLE_RATE),
    beforeSend: (event) => scrubEvent(event)
  });
  enabled = true;
  return true;
}

export function errorTrackingEnabled(): boolean {
  return enabled;
}

/** No-op when tracking is off. Never throws. */
export function captureError(error: unknown, tags?: Record<string, string>): void {
  if (!enabled) return;
  try {
    Sentry.captureException(error, tags ? { tags } : undefined);
  } catch {
    /* error reporting must never take the process down */
  }
}

/** Flush pending events before a deliberate exit (uncaught exception). */
export async function flushErrorTracking(timeoutMs = 2000): Promise<void> {
  if (!enabled) return;
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    /* ignore */
  }
}

export function resetErrorTrackingForTests(): void {
  enabled = false;
}
