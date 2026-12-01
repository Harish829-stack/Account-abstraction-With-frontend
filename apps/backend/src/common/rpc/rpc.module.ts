import { Global, Module } from "@nestjs/common";
import { RpcAdminController } from "./rpc-admin.controller";
import { RpcRegistrar } from "./rpc.registrar";

@Global()
@Module({
  controllers: [RpcAdminController],
  providers: [RpcRegistrar]
})
export class RpcModule {}
