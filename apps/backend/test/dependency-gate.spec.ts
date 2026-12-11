import { DependencyGate, isInfraError } from "../src/common/dependency-gate";

describe("DependencyGate", () => {
  let t = 0;
  const make = () => new DependencyGate({ baseMs: 1000, maxMs: 8000, threshold: 2, now: () => t });
  const down = () => Object.assign(new Error("Can't reach database server at localhost:5432"), { code: "P1001" });
  beforeEach(() => { t = 0; });

  it("tolerates one blip, then closes and backs off exponentially", async () => {
    const gate = make();
    const fn = jest.fn().mockRejectedValue(down());
    await gate.guard("db", fn);
    expect(gate.isUp("db")).toBe(true);
    await gate.guard("db", fn);
    expect(gate.isUp("db")).toBe(false);
    expect(fn).toHaveBeenCalledTimes(2);
    // closed: skipped without calling
    await gate.guard("db", fn);
    expect(fn).toHaveBeenCalledTimes(2);
    t = 1000; // base * 2^0
    await gate.guard("db", fn);
    expect(fn).toHaveBeenCalledTimes(3);
    t = 1500; // next window is 2000 after t=1000
    await gate.guard("db", fn);
    expect(fn).toHaveBeenCalledTimes(3);
    t = 3000;
    await gate.guard("db", fn);
    expect(fn).toHaveBeenCalledTimes(4);
    expect(gate.snapshot().db.retryInMs).toBe(4000);
  });

  it("lets only one probe through and reopens on success, notifying listeners", async () => {
    const gate = make();
    const events: string[] = [];
    gate.onChange((dep, up) => events.push(`${dep}:${up}`));
    await gate.guard("db", () => Promise.reject(down()));
    await gate.guard("db", () => Promise.reject(down()));
    t = 5000;
    expect(gate.allow("db")).toBe(true);
    expect(gate.allow("db")).toBe(false); // probe in flight
    gate.success("db");
    expect(gate.isUp("db")).toBe(true);
    expect(events).toEqual(["db:false", "db:true"]);
  });

  it("does not trip on application errors and rethrows them", async () => {
    const gate = make();
    for (let i = 0; i < 5; i += 1) await expect(gate.guard("db", () => Promise.reject(new Error("bad input")))).rejects.toThrow("bad input");
    expect(gate.isUp("db")).toBe(true);
  });

  it("attributes redis failures separately", async () => {
    const gate = make();
    const err = Object.assign(new Error("redis: Connection is closed."), {});
    await gate.guard(["db", "redis"], () => Promise.reject(err));
    await gate.guard(["db", "redis"], () => Promise.reject(err));
    expect(gate.isUp("redis")).toBe(false);
    expect(gate.isUp("db")).toBe(true);
  });

  it("classifies infra errors", () => {
    expect(isInfraError(Object.assign(new Error("x"), { code: "P2024" }))).toBe(true);
    expect(isInfraError(new Error("connect ECONNREFUSED 127.0.0.1:6379"))).toBe(true);
    expect(isInfraError(Object.assign(new Error("Unique constraint"), { code: "P2002" }))).toBe(false);
    expect(isInfraError("nope")).toBe(false);
  });
});
