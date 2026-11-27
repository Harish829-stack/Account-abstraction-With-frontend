import type { Interface } from 'ethers';

export type Hex = `0x${string}` | string;
export interface PolicyData { policy: string; initData: Hex }
export interface Call { to: string; value?: bigint; data?: Hex }
export interface SessionAction { actionTargetSelector: Hex; actionTarget: string; actionPolicies: PolicyData[] }
export interface Session {
  sessionValidator: string;
  sessionValidatorInitData: Hex;
  salt: Hex;
  userOpPolicies: PolicyData[];
  erc7739Policies: { allowedERC7739Content: { appDomainSeparator: Hex; contentNames: string[] }[]; erc1271Policies: PolicyData[] };
  actions: SessionAction[];
  permitERC4337Paymaster: boolean;
}
export interface ParamRuleInput { condition: number; offset: bigint; ref: bigint | Hex; limit?: bigint }

export declare const ADDRESSES: Readonly<{
  ENTRY_POINT_V07: string; SMART_SESSIONS: string; OWNABLE_VALIDATOR: string; SUDO_POLICY: string;
  UNI_ACTION_POLICY: string; SPENDING_LIMITS_POLICY: string; TIME_FRAME_POLICY: string;
  USAGE_LIMIT_POLICY: string; VALUE_LIMIT_POLICY: string;
}>;
export declare const DEPLOYED_ON: Readonly<Record<number, string>>;
export declare const MODULE_TYPE_VALIDATOR: bigint;
export declare const NATIVE_TRANSFER_SELECTOR: '0xffffffff';
export declare const SmartSessionMode: Readonly<{ USE: '0x00'; ENABLE: '0x01'; UNSAFE_ENABLE: '0x02' }>;
export declare const ParamCondition: Readonly<{ EQUAL: 0; GREATER_THAN: 1; LESS_THAN: 2; GREATER_THAN_OR_EQUAL: 3; LESS_THAN_OR_EQUAL: 4; NOT_EQUAL: 5; IN_RANGE: 6 }>;

export declare const policies: {
  sudo(): PolicyData;
  valueLimit(limit: bigint): PolicyData;
  usageLimit(limit: bigint): PolicyData;
  timeFrame(p: { validUntil: number; validAfter?: number }): PolicyData;
  spendingLimits(limits: { token: string; limit: bigint }[]): PolicyData;
  uniAction(cfg: { valueLimitPerUse?: bigint; rules: ParamRuleInput[] }): PolicyData;
};
export declare function arg(n: number): bigint;
export declare function randomSalt(): Hex;
export declare function buildSession(p: {
  agent: string | string[]; threshold?: number; salt: Hex;
  actions: { target: string; selector: Hex; policies: PolicyData[] }[];
  account?: string; userOpPolicies?: PolicyData[]; permitPaymaster?: boolean; allowSudo?: boolean;
}): Session;
export declare function getPermissionId(session: Session): Hex;
export declare function installSmartSessionsCall(account: string): Call;
export declare function enableSessionsCall(sessions: Session[]): Call;
export declare function removeSessionCall(permissionId: Hex): Call;
export declare function encodeExecute(calls: Call[]): Hex;
export declare function smartSessionsNonceKey(batchId?: bigint): bigint;
export declare function encodeUseSignature(permissionId: Hex, sessionKeySignature: Hex): Hex;
export declare function signUserOpHashForSession(
  userOpHash: Hex,
  signer: { signingKey: { sign(h: string): { serialized: string } } } | { signDigest(h: string): Promise<Hex> }
): Promise<Hex>;
export declare function checkCallsAgainstSession(session: Session, calls: Call[], account?: string): string[];
export declare const smartSessionsIface: Interface;
export declare const nexusIface: Interface;

export type AgentScope = 'native' | 'erc20' | 'uniswap';
export interface CompiledScopeSession {
  session: Session;
  permissionId: Hex;
  summary: { scope: AgentScope; perTx: string; budget: string; nativeBudget: string; maxUses: number; validAfter: number; validUntil: number };
}
export declare function compileScopeSession(p: {
  scope: AgentScope; account: string; agent: string; salt: Hex; maxAmount: string;
  budget?: string; maxUses?: number; validUntil: number; validAfter?: number; recipients?: string[];
  usdcDecimals?: number;
  contracts?: { usdcToken?: string; aavePool?: string; uniswapRouter?: string; wethToken?: string };
}): CompiledScopeSession;
export declare const SCOPE_SELECTORS: Readonly<{ transfer: Hex; approve: Hex; deposit: Hex; swapExactETHForTokens: Hex }>;
export declare const SCOPE_DEFAULTS: Readonly<{ budgetMultiplier: bigint; maxUses: number; maxNativeRecipients: number; usdcDecimals: number }>;
