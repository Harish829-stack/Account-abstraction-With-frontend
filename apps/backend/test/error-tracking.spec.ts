import * as Sentry from "@sentry/node";
import { BadRequestException } from "@nestjs/common";
import {
  captureError, errorTrackingEnabled, flushErrorTracking, initErrorTracking, resetErrorTrackingForTests, scrubEvent, scrubString
} from "../src/observability/error-tracking";
import { ErrorTrackingFilter } from "../src/observability/error-tracking.filter";
import { validateEnv } from "../src/config/env.validation";

jest.mock("@sentry/node", () => ({ init: jest.fn(), captureException: jest.fn(), flush: jest.fn().mockResolvedValue(true) }));
const S = Sentry as unknown as { init: jest.Mock; captureException: jest.Mock; flush: jest.Mock };

beforeEach(() => { resetErrorTrackingForTests(); jest.clearAllMocks(); });

const KEY = "0x" + "ab".repeat(32);

describe("initErrorTracking", () => {
  it("does nothing without SENTRY_DSN (existing deployments are unchanged)", () => {
    expect(initErrorTracking({})).toBe(false);
    expect(initErrorTracking({ SENTRY_DSN: "  " })).toBe(false);
    expect(S.init).not.toHaveBeenCalled();
    captureError(new Error("x"));
    expect(S.captureException).not.toHaveBeenCalled();
    expect(errorTrackingEnabled()).toBe(false);
  });

  it("initialises once with all request data collection off, tracing off by default, and a scrubbing hook", () => {
    const env = { SENTRY_DSN: "https://k@o1.ingest.sentry.io/1", NODE_ENV: "production", RAILWAY_GIT_COMMIT_SHA: "abc123" };
    expect(initErrorTracking(env)).toBe(true);
    expect(initErrorTracking(env)).toBe(true);
    expect(S.init).toHaveBeenCalledTimes(1);
    const opts = S.init.mock.calls[0][0];
    expect(opts).toMatchObject({ dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false }, tracesSampleRate: 0, environment: "production", release: "abc123" });
    expect(typeof opts.beforeSend).toBe("function");
  });

  it("honours a valid trace sample rate and ignores an invalid one", () => {
    initErrorTracking({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/1", SENTRY_TRACES_SAMPLE_RATE: "0.25" });
    expect(S.init.mock.calls[0][0].tracesSampleRate).toBe(0.25);
    resetErrorTrackingForTests();
    initErrorTracking({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/1", SENTRY_TRACES_SAMPLE_RATE: "7" });
    expect(S.init.mock.calls[1][0].tracesSampleRate).toBe(0);
  });

  it("captureError forwards tags and never throws, even if the SDK does", async () => {
    initErrorTracking({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/1" });
    captureError(new Error("boom"), { source: "http" });
    expect(S.captureException).toHaveBeenCalledWith(expect.any(Error), { tags: { source: "http" } });
    S.captureException.mockImplementation(() => { throw new Error("sdk broke"); });
    expect(() => captureError(new Error("again"))).not.toThrow();
    S.flush.mockRejectedValueOnce(new Error("net"));
    await expect(flushErrorTracking()).resolves.toBeUndefined();
  });
});

describe("scrubbing", () => {
  it("redacts 32-byte hex values and bearer tokens in strings", () => {
    expect(scrubString(`key ${KEY} used`)).toBe("key 0x[redacted] used");
    expect(scrubString("Authorization: Bearer abcdefghijklmnop")).toBe("Authorization: Bearer [redacted]");
    expect(scrubString("address 0x" + "1".repeat(40))).toBe("address 0x" + "1".repeat(40)); // addresses are public and useful
  });

  it("drops request data, user and host, scrubs messages and exceptions, strips breadcrumb payloads", () => {
    const event = scrubEvent({
      type: undefined,
      message: `failed with ${KEY}`,
      request: { headers: { authorization: "Bearer secrettoken123", cookie: "sid=1" }, data: { sessionKey: KEY }, query_string: "a=1" },
      user: { id: "u1", ip_address: "1.2.3.4" },
      server_name: "host-1",
      exception: { values: [{ type: "Error", value: `bad ${KEY}` }] },
      breadcrumbs: [
        { category: "http", message: "GET /x", data: { url: "https://rpc/key" } },
        { category: "console", message: "log" },
        { category: "app", message: `step ${KEY}`, data: { secret: KEY } }
      ]
    } as never) as never as Record<string, any>;
    expect(event.request).toBeUndefined();
    expect(event.user).toBeUndefined();
    expect(event.server_name).toBeUndefined();
    expect(event.message).toBe("failed with 0x[redacted]");
    expect(event.exception.values[0].value).toBe("bad 0x[redacted]");
    expect(event.breadcrumbs).toHaveLength(1);
    expect(event.breadcrumbs[0]).toMatchObject({ category: "app", message: "step 0x[redacted]" });
    expect(event.breadcrumbs[0].data).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain(KEY);
  });

  it("the beforeSend hook installed by init is the scrubber", () => {
    initErrorTracking({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/1" });
    const out = S.init.mock.calls[0][0].beforeSend({ message: KEY, request: { data: 1 } });
    expect(out.message).toBe("0x[redacted]");
    expect(out.request).toBeUndefined();
  });
});

describe("ErrorTrackingFilter", () => {
  const host = (json: jest.Mock) => ({
    switchToHttp: () => ({ getResponse: () => ({ status: () => ({ json }), headersSent: false }), getRequest: () => ({}) }),
    getArgByIndex: (i: number) => (i === 1 ? { status: () => ({ json }), headersSent: false } : {}),
    getType: () => "http"
  }) as never;

  it("reports 5xx and unexpected errors but not client errors, and still delegates to Nest's handler", () => {
    initErrorTracking({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/1" });
    const reply = jest.fn();
    const adapter = { reply, isHeadersSent: () => false, end: jest.fn(), getRequestMethod: () => "GET", getRequestUrl: () => "/" } as never;
    const filter = new ErrorTrackingFilter(adapter);
    filter.catch(new BadRequestException("nope"), host(jest.fn()));
    expect(S.captureException).not.toHaveBeenCalled();
    filter.catch(new Error("database exploded"), host(jest.fn()));
    expect(S.captureException).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(2); // both requests still got a response
  });
});

describe("env validation", () => {
  const base = { DATABASE_URL: "postgresql://u:p@db:5432/app", AUTH_ORIGIN: "http://localhost:3000" };
  const names = (env: Record<string, string | undefined>) => validateEnv({ ...base, ...env }).map((p) => p.name);
  it("accepts an https DSN and a 0-1 rate; rejects http, garbage and out-of-range", () => {
    expect(names({ SENTRY_DSN: "https://k@o1.ingest.sentry.io/1", SENTRY_TRACES_SAMPLE_RATE: "0.1" })).not.toContain("SENTRY_DSN");
    expect(names({ SENTRY_DSN: "http://k@o1.ingest.sentry.io/1" })).toContain("SENTRY_DSN");
    expect(names({ SENTRY_DSN: "not a url" })).toContain("SENTRY_DSN");
    expect(names({ SENTRY_TRACES_SAMPLE_RATE: "2" })).toContain("SENTRY_TRACES_SAMPLE_RATE");
    expect(names({ SENTRY_TRACES_SAMPLE_RATE: "abc" })).toContain("SENTRY_TRACES_SAMPLE_RATE");
    expect(names({})).not.toContain("SENTRY_DSN");
  });
});
