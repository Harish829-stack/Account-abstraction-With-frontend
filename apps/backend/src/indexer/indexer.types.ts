export interface IndexerPollSummary {
  scannedChains: number;
  scannedAccounts: number;
  scannedLogs: number;
  indexedOps: number;
  errors: number;
  /** Logs we could not parse. They are skipped (and counted) so one bad log cannot stall a chain. */
  skippedLogs?: number;
}

export interface RpcLog {
  address: string;
  blockNumber: string;
  blockHash?: string;
  transactionHash: string;
  logIndex?: string;
  data: string;
  topics: string[];
  removed?: boolean;
}

export interface ScanRangeResult {
  status: "scanned" | "deferred" | "skipped";
  indexedOps: number;
  /** Why a scan was deferred or skipped. */
  reason?: string;
  /** Latest block that is safe to index (head minus confirmations), when known. */
  safeBlock?: number;
}

export interface CatchUpReport {
  chainId: number;
  /** Checkpoint when the run started. */
  startedAt: number | null;
  indexedTo: number | null;
  /** Safe head (head minus confirmations) at the last round, when known. */
  target: number | null;
  rounds: number;
  /** Range re-read by the verify sweep. */
  verified: { from: number; to: number } | null;
  indexedOps: number;
  status: "ok" | "behind" | "busy" | "error";
  error?: string;
}
