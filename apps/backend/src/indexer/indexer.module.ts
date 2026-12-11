import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { IndexerController } from "./indexer.controller";
import { IndexerRepository } from "./indexer.repository";
import { IndexerService } from "./indexer.service";
import { IndexerCatchUpService } from "./indexer-catchup.service";
import { LeaseLock } from "../common/lease-lock";

@Module({
  imports: [PrismaModule],
  controllers: [IndexerController],
  providers: [IndexerRepository, IndexerService, IndexerCatchUpService, LeaseLock],
  exports: [IndexerService]
})
export class IndexerModule {}
