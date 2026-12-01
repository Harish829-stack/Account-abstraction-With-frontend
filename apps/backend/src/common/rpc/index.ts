import { RpcGateway } from "./gateway";
import { loadRpcGatewayConfig } from "./config";

export * from "./types";
export { RpcGateway, type LogsFilter, type RpcLogRecord } from "./gateway";
export { loadRpcGatewayConfig, parseUrlList, providerOf } from "./config";
export { classifyRpcFailure, sanitizeRpcMessage, parseMaxRange } from "./classify";

let shared: RpcGateway | undefined;

/** Process-wide gateway. Services that are not Nest-injected (plain helpers) reach it through here. */
export function getRpcGateway(): RpcGateway {
  if (!shared) shared = new RpcGateway(loadRpcGatewayConfig());
  return shared;
}

export function setRpcGatewayForTests(gateway: RpcGateway | undefined): void {
  shared = gateway;
}
