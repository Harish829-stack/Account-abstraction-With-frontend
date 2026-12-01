import { Controller, Get, Post } from "@nestjs/common";
import { IndexerCatchUpService } from "./indexer-catchup.service";
import { IndexerService } from "./indexer.service";
import type { CatchUpReport, IndexerPollSummary } from "./indexer.types";

/** Admin-only: the global guard requires an admin session for everything under /indexer. */
@Controller("indexer")
export class IndexerController {
  constructor(
    private readonly indexerService: IndexerService,
    private readonly catchUp: IndexerCatchUpService
  ) {}

  @Post("poll")
  pollOnce(): Promise<IndexerPollSummary> {
    return this.indexerService.pollOnce();
  }

  @Post("catch-up")
  runCatchUp(): Promise<CatchUpReport[]> {
    return this.catchUp.run();
  }

  @Get("catch-up")
  lastCatchUp() {
    return this.catchUp.lastRun() ?? { at: null, reports: [] };
  }
}
