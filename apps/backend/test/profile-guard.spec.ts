import { AuthGuard } from "../src/auth/auth.guard";

const SUB = "0x8375c615dedf492b1b2036c786edbcfb0801c3cb";

function guardFor() {
  const auth = {
    authenticate: jest.fn(async () => ({ sub: SUB, chainId: 11155111, exp: 9e9, jti: "j" })),
    requireAdmin: jest.fn(),
    requireSigningService: jest.fn()
  };
  const ownership = { requireOwner: jest.fn() };
  const repo = { findUserOperation: jest.fn() };
  return { guard: new AuthGuard(auth as never, ownership as never, repo as never), auth, ownership };
}
const ctx = (req: Record<string, unknown>) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as never;
const req = (method: string, path: string, extra: Record<string, unknown> = {}) =>
  ({ method, path, headers: { authorization: "Bearer t" }, params: {}, query: {}, body: {}, ...extra }) as Record<string, unknown>;

describe("AuthGuard on /profile routes", () => {
  it.each([
    ["GET", "/profile/me", {}],
    ["GET", "/profile/username-available", { query: { name: "jatin" } }],
    ["PUT", "/profile/username", { body: { username: "jatin" } }]
  ])("%s %s needs a wallet session, sets req.auth and needs no smart-account ownership check", async (method, path, extra) => {
    const { guard, auth, ownership } = guardFor();
    const r = req(method, path, extra);
    await expect(guard.canActivate(ctx(r))).resolves.toBe(true);
    expect(auth.authenticate).toHaveBeenCalledWith("Bearer t");
    expect((r.auth as { sub: string }).sub).toBe(SUB);
    expect(ownership.requireOwner).not.toHaveBeenCalled();
  });

  it("rejects a profile write that claims another wallet in the body", async () => {
    const { guard } = guardFor();
    const r = req("PUT", "/profile/username", { body: { username: "x_name", ownerEoa: "0x00000000000000000000000000000000000000bb" } });
    await expect(guard.canActivate(ctx(r))).rejects.toThrow("Request identity does not match");
  });

  it("refuses an unauthenticated profile read", async () => {
    const { guard, auth } = guardFor();
    auth.authenticate.mockRejectedValueOnce(new Error("Unauthorized"));
    await expect(guard.canActivate(ctx(req("GET", "/profile/me")))).rejects.toThrow("Unauthorized");
  });
});
