import { Controller, Get, ServiceUnavailableException } from "@nestjs/common";
import { HealthService } from "./health.service";
import type { HealthResponse } from "./health.types";

@Controller("health")
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get()
  liveness(): HealthResponse {
    return this.healthService.liveness();
  }

  /** 200 when ready, 503 (same body) when a dependency is down, so load balancers and orchestrators can act on it. */
  @Get("ready")
  async readiness(): Promise<HealthResponse> {
    const result = await this.healthService.readiness();
    if (result.status === "error") throw new ServiceUnavailableException(result);
    return result;
  }
}
