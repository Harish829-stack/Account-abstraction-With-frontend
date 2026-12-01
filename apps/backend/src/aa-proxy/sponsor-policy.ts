import * as ss from "@aa/smart-sessions";
import { getAddress } from "ethers";
import type { SponsorPolicy } from "./proxy.config";
import { decodeErc7579Execute, hasGasLimits, maxCostWei, type UserOperationV07 } from "./userop";

export type PolicyVerdict = { ok: true; maxCostWei: bigint | null } | { ok: false; reason: string };

export interface UsageSnapshot {
  accountOps: number;
  accountWei: bigint;
  chainWei: bigint;
}

/**
 * Static checks: what the operation does. Runs for both stub and final requests, so a wallet learns early (at stub
 * time, as ERC-7677 recommends) that we will not sponsor it.
 */
export function checkOperation(op: UserOperationV07, policy: SponsorPolicy, phase: "stub" | "final"): PolicyVerdict {
  if (op.factory) {
    if (!policy.allowDeployment) return { ok: false, reason: "account deployment is not sponsored" };
    if (getAddress(op.factory) !== getAddress(ss.NEXUS.FACTORY)) return { ok: false, reason: "only the Nexus account factory is sponsored" };
  }

  const calls = decodeErc7579Execute(op.callData);
  if (policy.allowedTargets) {
    if (!calls) return { ok: false, reason: "only ERC-7579 execute calls to approved contracts are sponsored" };
    const outside = calls.find((call) => !policy.allowedTargets!.has(call.target));
    if (outside) return { ok: false, reason: `calls to ${outside.target} are not sponsored` };
  }
  if (!policy.allowValueTransfer && calls?.some((call) => call.value > 0n)) {
    return { ok: false, reason: "operations that move native value are not sponsored" };
  }

  if (phase === "final") {
    if (!hasGasLimits(op)) return { ok: false, reason: "gas limits and maxFeePerGas must be set before requesting paymaster data" };
    const cost = maxCostWei(op);
    if (cost > policy.maxCostWeiPerOp) return { ok: false, reason: "operation exceeds the per-operation sponsorship limit" };
    return { ok: true, maxCostWei: cost };
  }
  // Stub requests usually carry placeholder gas; check the cap only when real numbers are already there.
  if (hasGasLimits(op) && maxCostWei(op) > policy.maxCostWeiPerOp) return { ok: false, reason: "operation exceeds the per-operation sponsorship limit" };
  return { ok: true, maxCostWei: null };
}

/** Budget checks against what was already sponsored in the last 24h. `cost` is this operation's worst case. */
export function checkBudget(usage: UsageSnapshot, cost: bigint, policy: SponsorPolicy): PolicyVerdict {
  if (usage.accountOps + 1 > policy.maxOpsPerAccountPerDay) return { ok: false, reason: "daily sponsored operation limit reached for this account" };
  if (usage.accountWei + cost > policy.maxWeiPerAccountPerDay) return { ok: false, reason: "daily sponsorship budget reached for this account" };
  if (usage.chainWei + cost > policy.maxWeiPerChainPerDay) return { ok: false, reason: "sponsorship budget for this network is exhausted for today" };
  return { ok: true, maxCostWei: cost };
}
