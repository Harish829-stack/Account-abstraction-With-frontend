import { assertValidEnv, validateEnv } from "../src/config/env.validation";
import { createHttpRateLimit, type RateLimitStore } from "../src/common/http-rate-limit";

const KEY32 = Buffer.alloc(32, 7).toString("base64");
const prod = (over: Record<string, string | undefined> = {}) => ({
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://u:p@db:5432/app",
  REDIS_URL: "redis://redis:6379",
  AUTH_ORIGIN: "https://app.example.com",
  AUTH_JWT_SECRET: "j".repeat(40),
  SIGNING_SERVICE_TOKEN: "s".repeat(40),
  AGENT_KEY_PROVIDER: "local",
  AGENT_KEY_ENCRYPTION_KEY: KEY32,
  CORS_ORIGINS: "https://app.example.com",
  ENABLED_CHAIN_IDS: "84532",
  ...over
});
const names = (env: Record<string, string | undefined>) => validateEnv(env).map((p) => p.name);

describe("validateEnv", () => {
  it("accepts a complete production configuration", () => {
    expect(validateEnv(prod())).toEqual([]);
  });

  it("rejects a hex agent key (must be base64 of 32 bytes)", () => {
    expect(names(prod({ AGENT_KEY_ENCRYPTION_KEY: "ab".repeat(32) }))).toContain("AGENT_KEY_ENCRYPTION_KEY");
  });

  it("requires KMS settings for the KMS providers", () => {
    expect(names(prod({ AGENT_KEY_PROVIDER: "aws-kms-envelope", AGENT_KEY_ENCRYPTION_KEY: undefined })))
      .toEqual(expect.arrayContaining(["AWS_REGION", "AGENT_KMS_KEY_ID"]));
    expect(names(prod({ AGENT_KEY_PROVIDER: "aws-kms-sign", AWS_REGION: "eu-west-1", AGENT_KEY_ENCRYPTION_KEY: undefined }))).toEqual([]);
    expect(names(prod({ AGENT_KEY_PROVIDER: "vault" }))).toContain("AGENT_KEY_PROVIDER");
  });

  it("rejects origins with a path, trailing slash, wildcard or plain http in production", () => {
    expect(names(prod({ AUTH_ORIGIN: "https://app.example.com/" }))).toContain("AUTH_ORIGIN");
    expect(names(prod({ AUTH_ORIGIN: "http://app.example.com" }))).toContain("AUTH_ORIGIN");
    expect(names(prod({ CORS_ORIGINS: "*" }))).toContain("CORS_ORIGINS");
    expect(names(prod({ CORS_ORIGINS: "https://a.example.com,https://b.example.com/app" }))).toContain("CORS_ORIGINS");
  });

  it("requires Redis and strong, distinct secrets in production", () => {
    expect(names(prod({ REDIS_URL: undefined }))).toContain("REDIS_URL");
    expect(names(prod({ AUTH_JWT_SECRET: "short" }))).toContain("AUTH_JWT_SECRET");
    expect(names(prod({ SIGNING_SERVICE_TOKEN: "j".repeat(40) }))).toContain("SIGNING_SERVICE_TOKEN");
  });

  it("allows http localhost origins outside production", () => {
    expect(validateEnv(prod({ NODE_ENV: "development", AUTH_ORIGIN: "http://localhost:5173", CORS_ORIGINS: "http://localhost:5173" }))).toEqual([]);
  });

  it("never reports secret values", () => {
    const problems = validateEnv(prod({ AUTH_JWT_SECRET: "leaky-secret" }));
    expect(JSON.stringify(problems)).not.toContain("leaky-secret");
  });

  it("throws in production and only warns elsewhere", () => {
    const log = { warn: jest.fn(), error: jest.fn() };
    expect(() => assertValidEnv(prod({ DATABASE_URL: undefined }), log)).toThrow(/DATABASE_URL/);
    expect(log.error).toHaveBeenCalled();
    expect(assertValidEnv(prod({ NODE_ENV: "development", DATABASE_URL: undefined }), log)).toHaveLength(1);
    expect(log.warn).toHaveBeenCalled();
  });
});

function harness(env: Record<string, string | undefined>, store?: RateLimitStore) {
  const counts = new Map<string, number>();
  const shared: RateLimitStore = store ?? {
    rateLimit: async (key) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { count: counts.get(key)!, resetMs: 30_000 };
    }
  };
  const middleware = createHttpRateLimit(shared, env);
  const call = async (path = "/accounts", headers: Record<string, string> = {}, ip = "10.0.0.1") => {
    const out = { status: 200, headers: {} as Record<string, string>, nextCalled: false };
    await middleware!(
      { ip, socket: {}, method: "GET", path, headers },
      {
        setHeader: (n, v) => { out.headers[n] = v; },
        status: (code) => ({ json: () => { out.status = code; } })
      },
      () => { out.nextCalled = true; }
    );
    return out;
  };
  return { middleware, call, counts };
}

describe("createHttpRateLimit", () => {
  it("is on by default and off only with RATE_LIMIT_MAX=0", () => {
    expect(harness({}).middleware).not.toBeNull();
    expect(harness({ RATE_LIMIT_MAX: "0" }).middleware).toBeNull();
  });

  it("returns 429 with Retry-After once the shared window is exceeded", async () => {
    const { call } = harness({ RATE_LIMIT_MAX: "2" });
    expect((await call()).nextCalled).toBe(true);
    expect((await call()).headers["RateLimit-Remaining"]).toBe("0");
    const third = await call();
    expect(third.status).toBe(429);
    expect(third.nextCalled).toBe(false);
    expect(third.headers["Retry-After"]).toBe("30");
  });

  it("counts clients separately and does not put raw IPs in keys", async () => {
    const { call, counts } = harness({ RATE_LIMIT_MAX: "1" });
    expect((await call("/x", {}, "10.0.0.1")).status).toBe(200);
    expect((await call("/x", {}, "10.0.0.2")).status).toBe(200);
    expect([...counts.keys()].join()).not.toContain("10.0.0");
  });

  it("exempts health probes, webhooks and the agent service token", async () => {
    const token = "t".repeat(40);
    const { call, counts } = harness({ RATE_LIMIT_MAX: "1", SIGNING_SERVICE_TOKEN: token });
    for (let i = 0; i < 3; i += 1) {
      expect((await call("/health/ready")).nextCalled).toBe(true);
      expect((await call("/webhooks/alchemy")).nextCalled).toBe(true);
      expect((await call("/internal/rpc/84532", { "x-signing-service-token": token })).nextCalled).toBe(true);
    }
    expect(counts.size).toBe(0);
    expect((await call("/internal/rpc/84532", { "x-signing-service-token": "wrong" })).status).toBe(200);
    expect((await call("/internal/rpc/84532", { "x-signing-service-token": "wrong" })).status).toBe(429);
  });

  it("falls back to a per-process window when Redis is unavailable", async () => {
    const { call } = harness({ RATE_LIMIT_MAX: "1" }, { rateLimit: async () => null });
    expect((await call()).status).toBe(200);
    expect((await call()).status).toBe(429);
  });
});
