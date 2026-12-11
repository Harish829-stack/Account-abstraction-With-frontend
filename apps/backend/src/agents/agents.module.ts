import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { AgentsController } from "./agents.controller";
import { AgentsRepository } from "./agents.repository";
import { AgentsService } from "./agents.service";
import { AgentKeysService } from "./agent-keys.service";
import { AgentSigningService } from "./agent-signing.service";
import { AgentControlsController } from "./agent-controls.controller";
import { AgentControlsService } from "./agent-controls.service";
import { AgentUsageService } from "./agent-usage.service";

@Module({
  imports: [PrismaModule],
  controllers: [AgentsController, AgentControlsController],
  providers: [AgentsRepository, AgentsService, AgentKeysService, AgentSigningService, AgentControlsService, AgentUsageService],
  exports: [AgentControlsService]
})
export class AgentsModule {}
