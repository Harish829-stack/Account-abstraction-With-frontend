import { Module, type OnModuleInit } from "@nestjs/common";
import { MetricsController } from "./metrics.controller";
import { startDefaultMetrics } from "./metrics";

@Module({ controllers: [MetricsController] })
export class MetricsModule implements OnModuleInit {
  onModuleInit(): void {
    startDefaultMetrics();
  }
}
