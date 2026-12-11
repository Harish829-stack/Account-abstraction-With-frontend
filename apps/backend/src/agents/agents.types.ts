export type AgentStatus = "pending" | "active" | "revoked" | "expired";

export interface CreateAgentInput {
  smartAccountAddress: string;
  ownerEoa?: string;
  chainId: number;
  agentAddress: string;
  privateKey?: string;
  name?: string;
  /** Optional: links agents created together so they are presented as one assistant. */
  groupId?: string;
  scope: string;
  maxAmount?: string;
  maxValueWei?: string;
  target?: string;
  selector?: string;
  validAfter?: number;
  validUntil?: number;
  txHashInstall?: string;
  /** Smart Sessions: cumulative budget (same units as maxAmount), max user ops, native recipients. */
  budget?: string;
  maxUses?: number;
  recipients?: string[];
}

export interface AuthorizeAgentInput {
  smartAccountAddress: string;
  chainId: number;
  agentAddress: string;
  target?: string;
  selector?: string;
  maxValueWei?: string;
  validAfter?: number;
  validUntil?: number;
  txHashInstall?: string;
}

export interface RevokeAgentInput {
  smartAccountAddress: string;
  chainId: number;
  agentAddress: string;
  txHashRevoke?: string;
}

export interface SyncAgentsInput {
  smartAccountAddress: string;
  chainId: number;
  moduleInstalled: boolean;
  activeAgentAddresses: string[];
}

export interface AgentCall {
  to: string;
  value: string;
  data: string;
}

export interface AgentResponse {
  agentAddress: string;
  /** Always "smart-sessions" (Nexus 1.3.3). Retired SessionKeyValidator rows are reported as revoked. */
  validatorType: "smart-sessions";
  permissionId?: string;
  /** Smart Sessions: whether this session lets its user ops carry a paymaster (sessions created before gas sponsorship do not). */
  permitsPaymaster?: boolean;
  /** Smart Sessions: the call the OWNER must execute (via the account) to enable this session. */
  enableCall?: AgentCall;
  /** Smart Sessions: the call the OWNER executes to revoke this session. */
  revokeCall?: AgentCall;
  budget?: string;
  maxUses?: number;
  /** Cumulative amount used, same smallest unit as `budget` (wei for native/uniswap, 6-decimal USDC for erc20). */
  spentUnits?: string;
  /** Operations this agent has had included on-chain (counts against maxUses). */
  usesCount?: number;
  recipients?: string[];
  name?: string;
  groupId?: string;
  scope: string;
  maxAmount?: string;
  maxValueWei: string;
  target: string;
  selector: string;
  validAfter: number;
  validUntil: number;
  authorized: boolean;
  status: AgentStatus;
  revoked: boolean;
  txHashInstall?: string;
  txHashRevoke?: string;
  createdAt: string;
  authorizedAt?: string;
  revokedAt?: string;
  updatedAt: string;
}

export type InternalAgentResponse = AgentResponse;
