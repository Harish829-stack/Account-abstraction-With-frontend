import { Module } from "@nestjs/common";
import { ConfigModule as NestConfigModule } from "@nestjs/config";
import { AccountsModule } from "./accounts/accounts.module";
import { ProfileModule } from "./profile/profile.module";
import { AdminModule } from "./admin/admin.module";
import { AgentsModule } from "./agents/agents.module";
import { AppConfigModule } from "./config/config.module";
import { DashboardModule } from "./dashboard/dashboard.module";
import { HealthModule } from "./health/health.module";
import { IndexerModule } from "./indexer/indexer.module";
import { ObservabilityModule } from "./observability/observability.module";
import { PrismaModule } from "./prisma/prisma.module";
import { ReceiptsModule } from "./receipts/receipts.module";
import { RedisModule } from "./redis/redis.module";
import { SyncModule } from "./sync/sync.module";
import { ActionsModule } from "./actions/actions.module";
import { UserOpsModule } from "./user-ops/user-ops.module";
import { AuthModule } from "./auth/auth.module";
import { WebhooksModule } from "./webhooks/webhooks.module";
import { RpcModule } from "./common/rpc/rpc.module";
import { EventsModule } from "./events/events.module";
import { AaProxyModule } from "./aa-proxy/aa-proxy.module";
import { ChainReadsModule } from "./chain-reads/chain-reads.module";
import { MetricsModule } from "./metrics/metrics.module";

@Module({
  imports: [
    NestConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    RpcModule,
    EventsModule,
    RedisModule,
    AuthModule,
    AppConfigModule,
    AdminModule,
    AccountsModule,
    ProfileModule,
    AgentsModule,
    UserOpsModule,
    DashboardModule,
    ReceiptsModule,
    HealthModule,
    IndexerModule,
    WebhooksModule,
    AaProxyModule,
    ObservabilityModule,
    SyncModule,
    ActionsModule,
    ChainReadsModule,
    MetricsModule,
  ]
})
export class AppModule {}
