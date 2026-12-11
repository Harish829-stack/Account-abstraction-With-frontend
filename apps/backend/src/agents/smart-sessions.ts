import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { Interface, keccak256 } from "ethers";
import * as ss from "@aa/smart-sessions";
import { contracts as SMART_SESSIONS_CANONICAL } from "@aa/smart-sessions/canonical-deployments.json";
import { contracts as PROJECT_POLICIES } from "@aa/smart-sessions/project-deployments.json";

/** Canonical SmartSessions contracts plus the project's own policies (same CREATE2 factory, verified the same way). */
const CANONICAL = [...SMART_SESSIONS_CANONICAL, ...PROJECT_POLICIES];
import { jsonRpcCall } from "../common/json-rpc";

export const SMART_SESSIONS_VALIDATOR = "smart-sessions";

/** Shape stored in SessionKey.rawPermissions for Smart Sessions agents (no schema migration needed). */
export interface SmartSessionRecord {
  validatorType: typeof SMART_SESSIONS_VALIDATOR;
  permissionId: string;
  session: ss.Session;
  summary: {
    scope: string; perTx: string; budget: string; nativeBudget: string;
    maxUses: number; validAfter: number; validUntil: number;
    /** Granted recipients (native ETH or ERC-20 transfers). Older rows may lack it. */
    recipients?: string[]; requiresProjectPolicy?: boolean;
  };
  recipients?: string[];
}

/** True when the row claims to be a Smart Sessions agent (whether or not it passes the integrity check). */
export function claimsSmartSession(raw: unknown): boolean {
  return Boolean(raw && typeof raw === "object" && (raw as { validatorType?: unknown }).validatorType === SMART_SESSIONS_VALIDATOR);
}

export function readSmartSessionRecord(raw: unknown): SmartSessionRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<SmartSessionRecord>;
  if (r.validatorType !== SMART_SESSIONS_VALIDATOR || typeof r.permissionId !== "string" || !r.session || !r.summary) return null;
  if (ss.getPermissionId(r.session) !== r.permissionId) return null; // tampered or corrupted row
  return r as SmartSessionRecord;
}

const SMART = new Interface(["function isPermissionEnabled(bytes32 permissionId, address account) view returns (bool)"]);
const ACCOUNT = new Interface(["function isModuleInstalled(uint256 moduleTypeId, address module, bytes additionalContext) view returns (bool)"]);

export async function isPermissionEnabled(rpcUrl: string, permissionId: string, account: string): Promise<boolean> {
  const out = await jsonRpcCall<string>(rpcUrl, "eth_call", [{
    to: ss.ADDRESSES.SMART_SESSIONS, data: SMART.encodeFunctionData("isPermissionEnabled", [permissionId, account])
  }, "latest"]);
  return Boolean(out && SMART.decodeFunctionResult("isPermissionEnabled", out)[0]);
}

export async function isSmartSessionsInstalled(rpcUrl: string, account: string): Promise<boolean> {
  const code = await jsonRpcCall<string>(rpcUrl, "eth_getCode", [account, "latest"]);
  if (!code || code === "0x") return false;
  const out = await jsonRpcCall<string>(rpcUrl, "eth_call", [{
    to: account, data: ACCOUNT.encodeFunctionData("isModuleInstalled", [ss.MODULE_TYPE_VALIDATOR, ss.ADDRESSES.SMART_SESSIONS, "0x"])
  }, "latest"]);
  return Boolean(out && ACCOUNT.decodeFunctionResult("isModuleInstalled", out)[0]);
}

/** Every contract a compiled session references must be the canonical bytecode on this chain. */
export async function assertCanonicalContracts(rpcUrl: string, session: ss.Session): Promise<void> {
  const needed = new Set<string>([ss.ADDRESSES.SMART_SESSIONS, session.sessionValidator,
    ...session.userOpPolicies.map((p) => p.policy),
    ...session.actions.flatMap((a) => a.actionPolicies.map((p) => p.policy))].map((a) => a.toLowerCase()));
  for (const address of needed) {
    const canonical = CANONICAL.find((c) => c.address.toLowerCase() === address);
    const code = await jsonRpcCall<string>(rpcUrl, "eth_getCode", [address, "latest"]);
    if (!canonical || !code || code === "0x" || keccak256(code) !== canonical.runtimeCodeHash) {
      throw new ServiceUnavailableException(
        `Smart Sessions contract ${canonical?.name ?? address} is not deployed on this chain; run packages/smart-sessions/scripts/deploy-canonical.cjs`
      );
    }
  }
}

export function requireEnabled(enabled: boolean): void {
  if (!enabled) throw new ConflictException("The session is not enabled on-chain for this account yet");
}

export { ss };
