export type AgentStatus = "pending" | "active" | "revoked" | "expired";

export interface CreateAgentInput {
  smartAccountAddress: string;
  ownerEoa?: string;
  chainId: number;
  agentAddress: string;
  privateKey?: string;
  name?: string;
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
  /** "smart-sessions" for agents created on the SmartSessions module, "legacy" for SessionKeyValidator agents. */
  validatorType: "smart-sessions" | "legacy";
  permissionId?: string;
  /** Smart Sessions: the call the OWNER must execute (via the account) to enable this session. */
  enableCall?: AgentCall;
  /** Smart Sessions: the call the OWNER executes to revoke this session. */
  revokeCall?: AgentCall;
  budget?: string;
  maxUses?: number;
  recipients?: string[];
  name?: string;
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
