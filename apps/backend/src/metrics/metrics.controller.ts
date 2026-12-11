import { Controller, Get, Headers, NotFoundException, Res, UnauthorizedException } from "@nestjs/common";
import { createHash, timingSafeEqual } from "node:crypto";
import { registry } from "./metrics";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Prometheus scrape endpoint. Off (404) unless METRICS_TOKEN is set; then it needs `Authorization: Bearer <token>`.
 * The token is compared in constant time. It is not a wallet-session route: the AuthGuard lets it through and this
 * controller does its own check, so a scraper needs no sign-in.
 */
@Controller("metrics")
export class MetricsController {
  @Get()
  async scrape(
    @Headers("authorization") authorization: string | undefined,
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): void }
  ): Promise<string> {
    const expected = process.env.METRICS_TOKEN?.trim();
    if (!expected) throw new NotFoundException();
    const presented = /^Bearer (.+)$/.exec(authorization ?? "")?.[1]?.trim() ?? "";
    if (!timingSafeEqual(digest(presented), digest(expected))) throw new UnauthorizedException();
    res.setHeader("Content-Type", registry.contentType);
    return registry.metrics();
  }
}
