import { Controller, Get } from "@nestjs/common";
import { getRpcGateway, type PoolStatus } from "./index";

/** Admin-only (the global guard protects everything under /admin). Shows endpoint health, never URLs. */
@Controller("admin/rpc")
export class RpcAdminController {
  @Get("status")
  status(): { pools: PoolStatus[] } {
    return { pools: getRpcGateway().status() };
  }
}
