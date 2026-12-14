import { Module, type OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { MetricsController } from "./metrics.controller";
import { DomainMetricsService } from "./domain-metrics.service";
import { PaymasterMetricsService } from "./paymaster-metrics.service";
import { startDefaultMetrics } from "./metrics";

@Module({
  controllers: [MetricsController],
  // Factory: the service takes plain constructor options (cache ttl, registry) that Nest cannot inject.
  providers: [{ provide: DomainMetricsService, useFactory: (prisma: PrismaService) => new DomainMetricsService(prisma), inject: [PrismaService] },
    { provide: PaymasterMetricsService, useFactory: (prisma: PrismaService) => new PaymasterMetricsService(prisma), inject: [PrismaService] }
  ]
})
export class MetricsModule implements OnModuleInit {
  onModuleInit(): void {
    startDefaultMetrics();
  }
}
