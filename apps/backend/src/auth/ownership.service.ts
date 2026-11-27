import { ForbiddenException, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { Interface } from "ethers";
import * as ss from "@aa/smart-sessions";
import { jsonRpcCall } from "../common/json-rpc";
import { AuthRepository } from "./auth.repository";
import type { AuthSession } from "./auth.service";

const VALIDATOR = new Interface(["function getOwner(address) view returns (address)"]);
/** The frontend creates one account per owner with factory salt index 1 (DEFAULT_ACCOUNT_INDEX). */
export const ACCOUNT_INDEX = 1n;

@Injectable()
export class OwnershipService {
  constructor(private readonly repository: AuthRepository) {}

  async requireOwner(session: AuthSession, account: string, chainId: number): Promise<void> {
    if (session.chainId !== chainId) throw new ForbiddenException("Sign in on the requested chain");
    if (!/^0x[0-9a-fA-F]{40}$/.test(account)) throw new ForbiddenException("Valid smart account required");
    const chain = await this.repository.findChain(chainId);
    if (!chain?.isActive || chain.viewOnly || !chain.rpcUrl) throw new ForbiddenException("Chain is not active");
    // Do not trust ownerEoa supplied by the browser or historical database ownership.
    // Nexus 1.3.3 addresses are canonical constants: no database or env lookup that could be stale.
    let owner: string;
    try {
      const actualChain = await jsonRpcCall<string>(chain.rpcUrl, "eth_chainId", []);
      if (!actualChain || BigInt(actualChain) !== BigInt(chainId)) throw new Error("RPC chain mismatch");
      const code = await jsonRpcCall<string>(chain.rpcUrl, "eth_getCode", [account, "latest"]);
      if (code === null) throw new Error("Account bytecode unavailable");
      if (code !== "0x") {
        const result = await jsonRpcCall<string>(chain.rpcUrl, "eth_call", [{
          to: ss.NEXUS.K1_MEE_VALIDATOR, data: VALIDATOR.encodeFunctionData("getOwner", [account])
        }, "latest"]);
        owner = String(VALIDATOR.decodeFunctionResult("getOwner", result || "0x")[0]);
        // K1MeeValidator.getOwner returns the account itself when no owner is set.
        if (owner.toLowerCase() === account.toLowerCase()) owner = "";
      } else {
        const predicted = await ss.nexus.computeAccountAddress({
          call: async (tx) => (await jsonRpcCall<string>(chain.rpcUrl, "eth_call", [tx, "latest"])) || "0x"
        }, session.sub, ACCOUNT_INDEX);
        owner = predicted.toLowerCase() === account.toLowerCase() ? session.sub : "";
      }
    } catch {
      throw new ServiceUnavailableException("Account ownership could not be verified");
    }
    if (owner.toLowerCase() !== session.sub) throw new ForbiddenException("Smart account owner access required");
  }
}
