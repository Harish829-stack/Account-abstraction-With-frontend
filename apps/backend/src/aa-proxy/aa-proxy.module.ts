import { Module } from "@nestjs/common";
import { AaProxyController, PaymasterAdminController } from "./aa-proxy.controller";
import { AaProxyRepository } from "./aa-proxy.repository";
import { BundlerProxyService } from "./bundler-proxy.service";
import { PaymasterService } from "./paymaster.service";
import { OwnershipCache, PerUserRateLimiter } from "./proxy-guards";
import { SponsorshipRepository } from "./sponsorship.repository";

@Module({
  controllers: [AaProxyController, PaymasterAdminController],
  providers: [AaProxyRepository, SponsorshipRepository, OwnershipCache, PerUserRateLimiter, BundlerProxyService, PaymasterService]
})
export class AaProxyModule {}
