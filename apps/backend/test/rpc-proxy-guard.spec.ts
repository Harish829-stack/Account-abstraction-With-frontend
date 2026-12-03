import { ForbiddenException } from "@nestjs/common";
import { AuthGuard } from "../src/auth/auth.guard";
import { AuthService } from "../src/auth/auth.service";

const ctx = (path: string, headers: Record<string, string> = {}) => ({
  switchToHttp: () => ({ getRequest: () => ({ method: "POST", path, headers, params: {}, query: {}, body: {} }) })
}) as never;

describe("guard for /internal/rpc", () => {
  const TOKEN = "t".repeat(40);
  beforeEach(() => { process.env.SIGNING_SERVICE_TOKEN = TOKEN; process.env.AUTH_JWT_SECRET = "j".repeat(40); });

  it("accepts the service token without a wallet session", async () => {
    const authenticate = jest.fn();
    const auth = Object.create(AuthService.prototype) as AuthService;
    (auth as unknown as { authenticate: unknown }).authenticate = authenticate;
    const guard = new AuthGuard(auth, {} as never, {} as never);
    await expect(guard.canActivate(ctx("/internal/rpc/84532", { "x-signing-service-token": TOKEN }))).resolves.toBe(true);
    expect(authenticate).not.toHaveBeenCalled();
  });
  it("rejects a missing or wrong token, and a wallet session is not enough", async () => {
    const auth = Object.create(AuthService.prototype) as AuthService;
    const guard = new AuthGuard(auth, {} as never, {} as never);
    await expect(guard.canActivate(ctx("/internal/rpc/84532"))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(ctx("/internal/rpc/84532", { "x-signing-service-token": "x".repeat(40), authorization: "Bearer abc" }))).rejects.toBeInstanceOf(ForbiddenException);
  });
});
