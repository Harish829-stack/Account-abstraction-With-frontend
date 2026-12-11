import { NotFoundException, UnauthorizedException } from "@nestjs/common";
import { processRole, runsBackgroundWork } from "../src/common/process-role";
import { validateEnv } from "../src/config/env.validation";
import { MetricsController } from "../src/metrics/metrics.controller";
import { observeHttp, registry, startDefaultMetrics } from "../src/metrics/metrics";
import { createHttpRateLimit, type RateLimitStore } from "../src/common/http-rate-limit";
import { DependencyGate, setDependencyGateForTests } from "../src/common/dependency-gate";
import { IndexerCatchUpService } from "../src/indexer/indexer-catchup.service";
import { AgentUsageService } from "../src/agents/agent-usage.service";

const ENV_KEYS = ["PROCESS_ROLE", "METRICS_TOKEN", "USEROP_INDEXER_ENABLED", "USEROP_INDEXER_CATCHUP_ENABLED"] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of ENV_KEYS) saved[k] = process.env[k]; });
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  setDependencyGateForTests(undefined);
  jest.restoreAllMocks();
});

describe("processRole", () => {
  it("defaults to all and only recognises api and worker (case and whitespace tolerant)", () => {
    expect(processRole({})).toBe("all");
    expect(processRole({ PROCESS_ROLE: "" })).toBe("all");
    expect(processRole({ PROCESS_ROLE: "api" })).toBe("api");
    expect(processRole({ PROCESS_ROLE: " Worker " })).toBe("worker");
    expect(processRole({ PROCESS_ROLE: "banana" })).toBe("all");
  });

  it("only the api role skips background work", () => {
    expect(runsBackgroundWork({})).toBe(true);
    expect(runsBackgroundWork({ PROCESS_ROLE: "worker" })).toBe(true);
    expect(runsBackgroundWork({ PROCESS_ROLE: "api" })).toBe(false);
  });
});

describe("env validation for the new settings", () => {
  const base = { DATABASE_URL: "postgresql://u:p@db:5432/app", AUTH_ORIGIN: "http://localhost:3000" };
  const names = (env: Record<string, string | undefined>) => validateEnv({ ...base, ...env }).map((p) => p.name);

  it("rejects an unknown PROCESS_ROLE and accepts the three roles", () => {
    expect(names({ PROCESS_ROLE: "banana" })).toContain("PROCESS_ROLE");
    for (const role of ["all", "api", "worker", "WORKER"]) expect(names({ PROCESS_ROLE: role })).not.toContain("PROCESS_ROLE");
  });

  it("requires METRICS_TOKEN to be at least 32 characters when set", () => {
    expect(names({ METRICS_TOKEN: "short" })).toContain("METRICS_TOKEN");
    expect(names({ METRICS_TOKEN: "m".repeat(32) })).not.toContain("METRICS_TOKEN");
    expect(names({})).not.toContain("METRICS_TOKEN");
  });
});

describe("process role gating of background work", () => {
  it("api role: the catch-up timer and the settlement consumer are not started", () => {
    process.env.PROCESS_ROLE = "api";
    const setIntervalSpy = jest.spyOn(global, "setInterval");
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    new IndexerCatchUpService({} as never).onModuleInit();
    const consume = jest.fn(() => async () => undefined);
    new AgentUsageService({} as never, { consume } as never).onModuleInit();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });

  it.each(["all", "worker"])("%s role: the same workers start", async (role) => {
    process.env.PROCESS_ROLE = role;
    const service = new IndexerCatchUpService({} as never);
    const setIntervalSpy = jest.spyOn(global, "setInterval");
    service.onModuleInit();
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    service.onModuleDestroy();
    const consume = jest.fn(() => async () => undefined);
    new AgentUsageService({} as never, { consume } as never).onModuleInit();
    expect(consume).toHaveBeenCalledTimes(1);
  });
});

describe("metrics endpoint", () => {
  const res = () => { const headers: Record<string, string> = {}; return { headers, setHeader: (n: string, v: string) => { headers[n] = v; } }; };

  it("is off (404) without METRICS_TOKEN", async () => {
    delete process.env.METRICS_TOKEN;
    await expect(new MetricsController().scrape("Bearer anything", res())).rejects.toBeInstanceOf(NotFoundException);
  });

  it("rejects a missing, malformed or wrong token (401)", async () => {
    process.env.METRICS_TOKEN = "t".repeat(40);
    for (const header of [undefined, "", "Bearer", "Bearer wrong", `Basic ${"t".repeat(40)}`, `bearer ${"t".repeat(40)}`]) {
      await expect(new MetricsController().scrape(header, res())).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it("serves Prometheus text with the right token: HTTP histogram, rate-limit counter, dependency gauges, role", async () => {
    process.env.METRICS_TOKEN = "t".repeat(40);
    process.env.PROCESS_ROLE = "worker";
    startDefaultMetrics();
    const gate = new DependencyGate({ threshold: 1, now: () => 1_000 });
    gate.failure("redis", new Error("ECONNREFUSED"));
    setDependencyGateForTests(gate);
    observeHttp("GET", "/accounts/:address", 200, 0.012);
    observeHttp("GET", undefined, 404, 0.001);

    const out = res();
    const body = await new MetricsController().scrape(`Bearer ${"t".repeat(40)}`, out);
    expect(out.headers["Content-Type"]).toContain("text/plain");
    expect(body).toMatch(/http_request_duration_seconds_count\{method="GET",route="\/accounts\/:address",status_class="2xx"\} \d+/);
    expect(body).toMatch(/http_request_duration_seconds_count\{method="GET",route="unmatched",status_class="4xx"\} \d+/);
    expect(body).toContain('dependency_up{dependency="redis"} 0');
    expect(body).toContain('dependency_up{dependency="db"} 1');
    expect(body).toContain('dependency_consecutive_failures{dependency="redis"} 1');
    expect(body).toContain('process_role_info{role="worker"} 1');
    expect(body).toContain("# TYPE http_rate_limited_total counter");
    expect(body).toContain("nodejs_eventloop_lag_seconds");
  });

  it("never puts raw paths, addresses or hashes in labels", () => {
    observeHttp("GET", `/accounts/${"0x".padEnd(42, "a")}${"/x".repeat(80)}`, 200, 0.001);
    return registry.metrics().then((text) => expect(text).not.toContain("0xaaaa"));
  });
});

describe("rate-limit metric", () => {
  it("counts every 429", async () => {
    const store: RateLimitStore = { rateLimit: async () => ({ count: 99, resetMs: 1000 }) } as never;
    const middleware = createHttpRateLimit(store, { RATE_LIMIT_MAX: "1" })!;
    const before = Number(/http_rate_limited_total (\d+)/.exec(await registry.metrics())?.[1] ?? 0);
    await middleware({ ip: "1.1.1.1", socket: {}, method: "GET", path: "/accounts", headers: {} },
      { setHeader: () => undefined, status: () => ({ json: () => undefined }) }, () => undefined);
    const after = Number(/http_rate_limited_total (\d+)/.exec(await registry.metrics())?.[1] ?? 0);
    expect(after).toBe(before + 1);
  });
});
