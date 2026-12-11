import { Module } from "@nestjs/common";
import { AccountsModule } from "../accounts/accounts.module";
import { AdminMultisigController, ChainReadsController } from "./chain-reads.controller";
import { ChainReadsService } from "./chain-reads.service";

@Module({
  imports: [AccountsModule],
  controllers: [ChainReadsController, AdminMultisigController],
  providers: [ChainReadsService]
})
export class ChainReadsModule {}
