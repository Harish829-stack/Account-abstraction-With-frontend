/**
 * Startup configuration check. Settings that otherwise fail late (on the first sign-in, the first agent signature or
 * the first cross-origin request) are checked once, before the app starts.
 *
 * NODE_ENV=production: any problem stops the process (exit code 1) so the platform keeps the previous release running.
 * Otherwise: problems are logged as warnings and the app starts (local development with partial config).
 *
 * Only variable names and the rule they broke are reported, never their values.
 */

export interface EnvProblem {
  name: string;
  problem: string;
}

type Env = Record<string, string | undefined>;

const AGENT_KEY_PROVIDERS = ["local", "aws-kms-envelope", "aws-kms-sign"] as const;

function bareHttpsOrigin(value: string, allowHttp: boolean): boolean {
  try {
    const url = new URL(value);
    const schemeOk = url.protocol === "https:" || (allowHttp && url.protocol === "http:");
    // A bare origin: no credentials, no path, query or fragment (a trailing "/" is tolerated by URL()).
    return schemeOk && !url.username && !url.password && (url.pathname === "/" || url.pathname === "")
      && !url.search && !url.hash && !value.trim().endsWith("/");
  } catch {
    return false;
  }
}

function isBase64Key32(value: string): boolean {
  const key = Buffer.from(value, "base64");
  return key.length === 32 && key.toString("base64") === value;
}

export function validateEnv(env: Env = process.env): EnvProblem[] {
  const production = env.NODE_ENV === "production";
  const problems: EnvProblem[] = [];
  const add = (name: string, problem: string) => problems.push({ name, problem });
  const required = (name: string): string | null => {
    const value = env[name]?.trim();
    if (!value) {
      add(name, "is required");
      return null;
    }
    return value;
  };

  const databaseUrl = required("DATABASE_URL");
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) add("DATABASE_URL", "must be a postgresql:// URL");

  // Sessions, sign-in challenges, leases, the event stream and rate limits live in Redis.
  if (production) {
    const redisUrl = required("REDIS_URL");
    if (redisUrl && !/^rediss?:\/\//.test(redisUrl)) add("REDIS_URL", "must be a redis:// or rediss:// URL");
  }

  const origin = required("AUTH_ORIGIN");
  if (origin && !bareHttpsOrigin(origin, !production)) {
    add("AUTH_ORIGIN", production ? "must be a bare https origin (no path or trailing slash)" : "must be a bare origin");
  }

  const jwtSecret = required("AUTH_JWT_SECRET");
  if (jwtSecret && Buffer.byteLength(jwtSecret) < 32) add("AUTH_JWT_SECRET", "must be at least 32 bytes");

  const serviceToken = required("SIGNING_SERVICE_TOKEN");
  if (serviceToken && Buffer.byteLength(serviceToken) < 32) add("SIGNING_SERVICE_TOKEN", "must be at least 32 bytes");
  if (serviceToken && jwtSecret && serviceToken === jwtSecret) add("SIGNING_SERVICE_TOKEN", "must differ from AUTH_JWT_SECRET");

  const provider = (env.AGENT_KEY_PROVIDER || "local").trim();
  if (!(AGENT_KEY_PROVIDERS as readonly string[]).includes(provider)) {
    add("AGENT_KEY_PROVIDER", `must be one of ${AGENT_KEY_PROVIDERS.join(", ")}`);
  } else if (provider === "local") {
    const key = required("AGENT_KEY_ENCRYPTION_KEY");
    if (key && !isBase64Key32(key)) add("AGENT_KEY_ENCRYPTION_KEY", "must be base64 of exactly 32 bytes (openssl rand -base64 32)");
  } else {
    required("AWS_REGION");
    if (provider === "aws-kms-envelope") required("AGENT_KMS_KEY_ID");
  }

  const cors = (env.CORS_ORIGINS || env.CORS_ORIGIN || "").split(",").map((v) => v.trim()).filter(Boolean);
  for (const entry of cors) {
    if (entry === "*" || !bareHttpsOrigin(entry, !production)) {
      add("CORS_ORIGINS", production ? "every entry must be a bare https origin (no * , path or trailing slash)" : "every entry must be a bare origin");
      break;
    }
  }

  const chains = (env.ENABLED_CHAIN_IDS || "").split(",").map((v) => v.trim()).filter(Boolean);
  if (chains.some((id) => !/^[1-9]\d*$/.test(id))) add("ENABLED_CHAIN_IDS", "must be a comma-separated list of chain ids");

  for (const name of ["RATE_LIMIT_MAX", "RATE_LIMIT_WINDOW_MS"]) {
    const raw = env[name];
    if (raw !== undefined && raw !== "" && !(Number.isInteger(Number(raw)) && Number(raw) >= 0)) add(name, "must be a non-negative integer");
  }

  const role = env.PROCESS_ROLE?.trim();
  if (role && !["all", "api", "worker"].includes(role.toLowerCase())) add("PROCESS_ROLE", "must be all, api or worker");
  // Not a wallet-session secret, but anyone holding it can read internal metrics: same strength bar as the other tokens.
  const metricsToken = env.METRICS_TOKEN;
  if (metricsToken !== undefined && metricsToken !== "" && metricsToken.trim().length < 32) add("METRICS_TOKEN", "must be at least 32 characters when set");

  const dsn = env.SENTRY_DSN?.trim();
  if (dsn) {
    try {
      if (new URL(dsn).protocol !== "https:") add("SENTRY_DSN", "must be an https URL");
    } catch {
      add("SENTRY_DSN", "must be a valid URL");
    }
  }
  const traces = env.SENTRY_TRACES_SAMPLE_RATE;
  if (traces !== undefined && traces !== "" && !(Number(traces) >= 0 && Number(traces) <= 1)) add("SENTRY_TRACES_SAMPLE_RATE", "must be a number between 0 and 1");

  return problems;
}

/** Throws in production when the configuration is invalid; warns otherwise. Returns the problems found. */
export function assertValidEnv(env: Env = process.env, log: Pick<Console, "warn" | "error"> = console): EnvProblem[] {
  const problems = validateEnv(env);
  if (problems.length === 0) return problems;
  const lines = problems.map((p) => `  - ${p.name} ${p.problem}`).join("\n");
  if (env.NODE_ENV === "production") {
    log.error(`Invalid configuration, refusing to start:\n${lines}`);
    throw new Error(`Invalid configuration: ${problems.map((p) => p.name).join(", ")}`);
  }
  log.warn(`Configuration problems (ignored outside production):\n${lines}`);
  return problems;
}
