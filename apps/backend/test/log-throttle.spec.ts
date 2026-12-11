import { LogThrottle, throttled } from "../src/common/log-throttle";

describe("LogThrottle", () => {
  it("logs the first event, suppresses the rest of the window and reports how many were skipped", () => {
    const t = new LogThrottle(1_000);
    expect(t.check("db", 0)).toEqual({ log: true, suppressed: 0 });
    expect(t.check("db", 100).log).toBe(false);
    expect(t.check("db", 200).log).toBe(false);
    expect(t.check("db", 1_000)).toEqual({ log: true, suppressed: 2 });
  });

  it("keeps keys independent and bounded", () => {
    const t = new LogThrottle(1_000, 2);
    t.check("a", 0); t.check("b", 0); t.check("c", 0);
    expect(t.check("c", 1).log).toBe(false);
    expect(t.check("a", 1).log).toBe(true); // evicted, treated as new
  });

  it("reset lets the next failure through at once", () => {
    const t = new LogThrottle(60_000);
    t.check("redis", 0);
    expect(t.check("redis", 1).log).toBe(false);
    t.reset("redis");
    expect(t.check("redis", 2).log).toBe(true);
  });

  it("throttled() appends the suppressed count", () => {
    const lines: string[] = [];
    const t = new LogThrottle(1_000);
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(0); throttled(t, "k", "down", (l) => lines.push(l));
    now.mockReturnValue(10); throttled(t, "k", "down", (l) => lines.push(l));
    now.mockReturnValue(2_000); throttled(t, "k", "down", (l) => lines.push(l));
    now.mockRestore();
    expect(lines).toEqual(["down", "down (1 similar suppressed)"]);
  });
});
