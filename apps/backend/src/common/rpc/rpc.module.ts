import { Global, Module } from "@nestjs/common";
import { RpcAdminController } from "./rpc-admin.controller";
import { RpcProxyController } from "./rpc-proxy.controller";
import { RpcRegistrar } from "./rpc.registrar";

@Global()
@Module({
  controllers: [RpcAdminController, RpcProxyController],
  providers: [RpcRegistrar]
})
export class RpcModule {}
