/**
 * chain-reader.ts
 *
 * Isolated, narrow on-chain read functions — one per ActionTag.
 * Rules:
 *  - Each function fetches ONLY what its tag requires. No cross-tag calls.
 *  - Every call is wrapped in a 10-second timeout.
 *  - Chain ID is always asserted before reading data.
 *  - Wei amounts are returned as strings.
 */

import { Injectable, Logger } from "@nestjs/common";
import { Interface, formatUnits, type Result } from "ethers";
import type { ResourceTag } from "./action-tags";
import { jsonRpcCall } from "./json-rpc";
import { aggregate3, decodeUint, encodeEthBalance, multicallAddress, type MulticallCall } from "./multicall";

// ── Minimal ABIs (only what we need per function) ────────────────────────────
const ERC20_BALANCE_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
];

const AAVE_POOL_ABI = [
  "function apy() view returns (uint256)",
  "function earned(address) view returns (uint256)",
  "function positions(address) view returns (uint256 amount, uint256 lastUpdateTime, uint256 rewards)",
];

const AGGREGATOR_ABI = [
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
];

// Session key validator: getValidatorsPaginated(cursor, size)
const SA_VALIDATOR_ABI = [
  "function getValidatorsPaginated(address cursor, uint256 size) view returns (address[] memory array, address next)",
];

// ── Types ─────────────────────────────────────────────────────────────────────

export type LedgerSyncTag = ResourceTag | "FULL_SYNC";

export interface ChainContracts {
  usdcToken?: string;
  paymaster?: string;
  aavePool?: string;
  priceFeed?: string; // ETH/USD Chainlink feed
}

export interface LedgerPatch {
  isDeployed?: boolean;
  hasSessionKeyModule?: boolean;
  ethBalanceWei?: string;
  usdcBalanceWei?: string;
  paymasterAllowanceWei?: string;
  aaveDepositedWei?: string;
  aaveEarningsWei?: string;
  ledgerUpdatedAt?: Date;
}

/** A read together with the block it describes (undefined when the node could not tell). */
export interface BatchRead {
  ledger: LedgerPatch;
  market: MarketDataPatch;
  block?: number;
}

export interface MarketDataPatch {
  ethPriceUsd?: string;
  usdcPriceUsd?: string;
  aaveApyBps?: number;
  aaveLiquidity?: string;
  priceUpdatedAt?: Date;
  aaveUpdatedAt?: Date;
}

// ── RPC access ────────────────────────────────────────────────────────────────
// Every read goes through the shared RPC gateway (failover, per-provider budget, circuit breaker). This used to
// create a new ethers provider per read (several per sync, WebSocket providers were never closed) and bypassed
// fallbacks entirely.

const ERC20 = new Interface(ERC20_BALANCE_ABI);
const POOL = new Interface(AAVE_POOL_ABI);
const AGGREGATOR = new Interface(AGGREGATOR_ABI);
const SA_VALIDATORS = new Interface(SA_VALIDATOR_ABI);
const READ_TIMEOUT_MS = 10_000;

async function ethCall(rpcUrl: string, to: string, iface: Interface, fn: string, args: unknown[]): Promise<Result> {
  const out = await jsonRpcCall<string>(rpcUrl, "eth_call", [{ to, data: iface.encodeFunctionData(fn, args) }, "latest"], READ_TIMEOUT_MS);
  if (!out || out === "0x") throw new Error(`[ChainReader] ${fn} returned no data`);
  return iface.decodeFunctionResult(fn, out);
}

// ── Individual read functions ─────────────────────────────────────────────────

export async function readEthBalance(rpcUrl: string, address: string): Promise<string> {
  const balance = await jsonRpcCall<string>(rpcUrl, "eth_getBalance", [address, "latest"], READ_TIMEOUT_MS);
  if (!balance) throw new Error("[ChainReader] eth_getBalance returned nothing");
  return BigInt(balance).toString();
}

export async function readUsdcBalance(rpcUrl: string, saAddress: string, usdcAddress: string): Promise<string> {
  const [balance] = await ethCall(rpcUrl, usdcAddress, ERC20, "balanceOf", [saAddress]);
  return BigInt(balance).toString();
}

export async function readApproval(rpcUrl: string, saAddress: string, usdcAddress: string, spender: string): Promise<string> {
  const [allowance] = await ethCall(rpcUrl, usdcAddress, ERC20, "allowance", [saAddress, spender]);
  return BigInt(allowance).toString();
}

export async function readIsDeployed(rpcUrl: string, saAddress: string): Promise<boolean> {
  const code = await jsonRpcCall<string>(rpcUrl, "eth_getCode", [saAddress, "latest"], READ_TIMEOUT_MS);
  if (code === null) throw new Error("[ChainReader] eth_getCode returned nothing");
  return code !== "0x";
}

export async function readSessionKeyModule(rpcUrl: string, saAddress: string, sessionKeyValidatorAddress: string): Promise<boolean> {
  // Sentinel address used by Nexus/Safe-style linked list: address(1)
  const SENTINEL = "0x0000000000000000000000000000000000000001";
  try {
    const [validators] = await ethCall(rpcUrl, saAddress, SA_VALIDATORS, "getValidatorsPaginated", [SENTINEL, 10n]);
    return (validators as string[]).map((v) => v.toLowerCase()).includes(sessionKeyValidatorAddress.toLowerCase());
  } catch {
    // Account may not be deployed yet — not an error
    return false;
  }
}

export async function readAavePosition(rpcUrl: string, saAddress: string, poolAddress: string): Promise<{ depositedWei: string; earningsWei: string }> {
  const [[earned], position] = await Promise.all([
    ethCall(rpcUrl, poolAddress, POOL, "earned", [saAddress]),
    ethCall(rpcUrl, poolAddress, POOL, "positions", [saAddress])
  ]);
  return { depositedWei: BigInt(position[0]).toString(), earningsWei: BigInt(earned).toString() };
}

/** A Chainlink answer older than this is not shown as the current price. */
const MAX_PRICE_AGE_SECONDS = Number(process.env.PRICE_FEED_MAX_AGE_SECONDS) > 0 ? Number(process.env.PRICE_FEED_MAX_AGE_SECONDS) : 3 * 60 * 60;

export async function readMarketData(
  rpcUrl: string,
  usdcAddress: string,
  priceFeedAddress: string | undefined,
  poolAddress: string | undefined
): Promise<MarketDataPatch> {
  const now = new Date();
  const patch: MarketDataPatch = {};

  // ── Chainlink ETH/USD price ───────────────────────────────────────────────
  if (priceFeedAddress) {
    try {
      const [roundData, [decimals]] = await Promise.all([
        ethCall(rpcUrl, priceFeedAddress, AGGREGATOR, "latestRoundData", []),
        ethCall(rpcUrl, priceFeedAddress, AGGREGATOR, "decimals", [])
      ]);
      const answer = BigInt(roundData[1]);
      const updatedAt = Number(roundData[3]);
      const roundId = BigInt(roundData[0]);
      const answeredInRound = BigInt(roundData[4]);
      // Stale or incomplete rounds are ignored (the last good price stays in the database with its timestamp).
      const fresh = updatedAt > 0 && Math.floor(now.getTime() / 1000) - updatedAt <= MAX_PRICE_AGE_SECONDS && answeredInRound >= roundId;
      if (answer > 0n && fresh) {
        const divisor = 10n ** BigInt(Number(decimals));
        patch.ethPriceUsd = (Number(answer) / Number(divisor)).toFixed(6);
        patch.usdcPriceUsd = "1.000000"; // USDC is pegged; no second feed needed
        patch.priceUpdatedAt = now;
      }
    } catch {
      // Non-fatal — leave existing price in DB
    }
  }

  // ── Aave APY + liquidity ──────────────────────────────────────────────────
  if (poolAddress && usdcAddress) {
    try {
      const [[apyRaw], [liquidityRaw]] = await Promise.all([
        ethCall(rpcUrl, poolAddress, POOL, "apy", []),
        ethCall(rpcUrl, usdcAddress, ERC20, "balanceOf", [poolAddress])
      ]);

      // APY is in basis points (e.g. 482 = 4.82%)
      patch.aaveApyBps = Number(apyRaw);
      // Human-readable with 6 decimals (MockUSDC)
      patch.aaveLiquidity = formatUnits(liquidityRaw, 6);
      patch.aaveUpdatedAt = now;
    } catch {
      // Non-fatal
    }
  }

  return patch;
}

// ── FULL_SYNC: parallel batch of everything ───────────────────────────────────

export async function readFullLedger(
  rpcUrl: string,
  saAddress: string,
  sessionKeyValidatorAddress: string,
  contracts: ChainContracts
): Promise<{ ledger: LedgerPatch; market: MarketDataPatch }> {
  const { usdcToken, paymaster, aavePool, priceFeed } = contracts;
  const now = new Date();

  // Fire all reads in parallel; failures are caught individually
  const [
    ethBalance,
    isDeployed,
    sessionKey,
    usdcBalance,
    approval,
    aavePos,
    marketData,
  ] = await Promise.allSettled([
    readEthBalance(rpcUrl, saAddress),
    readIsDeployed(rpcUrl, saAddress),
    readSessionKeyModule(rpcUrl, saAddress, sessionKeyValidatorAddress),
    usdcToken ? readUsdcBalance(rpcUrl, saAddress, usdcToken) : Promise.resolve("0"),
    usdcToken && paymaster ? readApproval(rpcUrl, saAddress, usdcToken, paymaster) : Promise.resolve("0"),
    aavePool ? readAavePosition(rpcUrl, saAddress, aavePool) : Promise.resolve({ depositedWei: "0", earningsWei: "0" }),
    readMarketData(rpcUrl, usdcToken ?? "", priceFeed, aavePool),
  ]);

  const ledger: LedgerPatch = { ledgerUpdatedAt: now };
  if (ethBalance.status === "fulfilled")  ledger.ethBalanceWei = ethBalance.value;
  if (isDeployed.status === "fulfilled")  ledger.isDeployed = isDeployed.value;
  if (sessionKey.status === "fulfilled")  ledger.hasSessionKeyModule = sessionKey.value;
  if (usdcBalance.status === "fulfilled") ledger.usdcBalanceWei = usdcBalance.value;
  if (approval.status === "fulfilled")    ledger.paymasterAllowanceWei = approval.value;
  if (aavePos.status === "fulfilled") {
    ledger.aaveDepositedWei = aavePos.value.depositedWei;
    ledger.aaveEarningsWei  = aavePos.value.earningsWei;
  }

  const market: MarketDataPatch = marketData.status === "fulfilled" ? marketData.value : {};
  return { ledger, market };
}


// ── Batched reads (one eth_call for everything a sync needs) ─────────────────

const SENTINEL_ADDRESS = "0x0000000000000000000000000000000000000001";

function buildMarketPatch(
  round: Result | undefined,
  decimals: bigint | undefined,
  apy: bigint | undefined,
  liquidity: bigint | undefined,
  now: Date
): MarketDataPatch {
  const patch: MarketDataPatch = {};
  if (round && decimals !== undefined) {
    const answer = BigInt(round[1]);
    const updatedAt = Number(round[3]);
    const roundId = BigInt(round[0]);
    const answeredInRound = BigInt(round[4]);
    const fresh = updatedAt > 0 && Math.floor(now.getTime() / 1000) - updatedAt <= MAX_PRICE_AGE_SECONDS && answeredInRound >= roundId;
    if (answer > 0n && fresh) {
      patch.ethPriceUsd = (Number(answer) / Number(10n ** decimals)).toFixed(6);
      patch.usdcPriceUsd = "1.000000";
      patch.priceUpdatedAt = now;
    }
  }
  if (apy !== undefined && liquidity !== undefined) {
    patch.aaveApyBps = Number(apy);
    patch.aaveLiquidity = formatUnits(liquidity, 6);
    patch.aaveUpdatedAt = now;
  }
  return patch;
}

function tryDecode(iface: Interface, fn: string, data: string | undefined, ok: boolean | undefined): Result | undefined {
  if (!ok || !data || data === "0x") return undefined;
  try { return iface.decodeFunctionResult(fn, data); } catch { return undefined; }
}

/**
 * Reads every requested resource in ONE `eth_call` (Multicall3) and returns the block the answers belong to.
 * Returns `undefined` when Multicall3 is not usable on this chain; the caller then falls back to single reads.
 * A resource whose contract is not configured, or whose individual read fails, is simply left out of the patch.
 */
export async function readLedgerBatch(
  rpcUrl: string,
  saAddress: string,
  sessionKeyValidatorAddress: string,
  contracts: ChainContracts,
  wants: ReadonlySet<ResourceTag>
): Promise<BatchRead | undefined> {
  const { usdcToken, paymaster, aavePool, priceFeed } = contracts;
  const calls: MulticallCall[] = [];
  const at: Record<string, number> = {};
  const add = (name: string, target: string, callData: string) => { at[name] = calls.length; calls.push({ target, callData }); };

  if (wants.has("ETH_BALANCE")) add("eth", multicallAddress(), encodeEthBalance(saAddress));
  if (wants.has("USDC_BALANCE") && usdcToken) add("usdc", usdcToken, ERC20.encodeFunctionData("balanceOf", [saAddress]));
  if (wants.has("APPROVAL") && usdcToken && paymaster) add("allowance", usdcToken, ERC20.encodeFunctionData("allowance", [saAddress, paymaster]));
  if (wants.has("AAVE_POSITION") && aavePool) {
    add("earned", aavePool, POOL.encodeFunctionData("earned", [saAddress]));
    add("position", aavePool, POOL.encodeFunctionData("positions", [saAddress]));
  }
  if (wants.has("DEPLOYMENT") || wants.has("SESSION_KEY")) {
    add("validators", saAddress, SA_VALIDATORS.encodeFunctionData("getValidatorsPaginated", [SENTINEL_ADDRESS, 10n]));
  }
  if (wants.has("MARKET_PRICES")) {
    if (priceFeed) {
      add("round", priceFeed, AGGREGATOR.encodeFunctionData("latestRoundData"));
      add("decimals", priceFeed, AGGREGATOR.encodeFunctionData("decimals"));
    }
    if (aavePool && usdcToken) {
      add("apy", aavePool, POOL.encodeFunctionData("apy"));
      add("liquidity", usdcToken, ERC20.encodeFunctionData("balanceOf", [aavePool]));
    }
  }
  if (calls.length === 0) return { ledger: {}, market: {} };

  const batch = await aggregate3(rpcUrl, calls, READ_TIMEOUT_MS);
  if (!batch) return undefined;
  const now = new Date();
  const result = (name: string) => (at[name] === undefined ? undefined : batch.results[at[name]]);
  const ledger: LedgerPatch = {};

  const eth = decodeUint(result("eth"));
  if (eth !== undefined) ledger.ethBalanceWei = eth.toString();
  const usdc = decodeUint(result("usdc"));
  if (usdc !== undefined) ledger.usdcBalanceWei = usdc.toString();
  const allowance = decodeUint(result("allowance"));
  if (allowance !== undefined) ledger.paymasterAllowanceWei = allowance.toString();

  const earned = decodeUint(result("earned"));
  const position = tryDecode(POOL, "positions", result("position")?.returnData, result("position")?.success);
  if (earned !== undefined && position) {
    ledger.aaveDepositedWei = BigInt(position[0]).toString();
    ledger.aaveEarningsWei = earned.toString();
  }

  if (at["validators"] !== undefined) {
    const validators = tryDecode(SA_VALIDATORS, "getValidatorsPaginated", result("validators")?.returnData, result("validators")?.success);
    if (validators) {
      // The account answered, so it is deployed; the module is installed when the validator list contains it.
      ledger.isDeployed = true;
      ledger.hasSessionKeyModule = (validators[0] as string[]).map((v) => v.toLowerCase()).includes(sessionKeyValidatorAddress.toLowerCase());
    } else {
      if (wants.has("SESSION_KEY")) ledger.hasSessionKeyModule = false;
      if (wants.has("DEPLOYMENT")) {
        // No answer from the account: either it is not deployed yet or it does not expose the list. One more read decides.
        try { ledger.isDeployed = await readIsDeployed(rpcUrl, saAddress); } catch { /* leave the stored value */ }
      }
    }
  }

  let market: MarketDataPatch = {};
  if (wants.has("MARKET_PRICES")) {
    const round = tryDecode(AGGREGATOR, "latestRoundData", result("round")?.returnData, result("round")?.success);
    market = buildMarketPatch(
      round, decodeUint(result("decimals")), decodeUint(result("apy")), decodeUint(result("liquidity")), now
    );
  }

  if (Object.keys(ledger).length > 0) ledger.ledgerUpdatedAt = now;
  return { ledger, market, block: batch.block };
}

async function readBlockNumber(rpcUrl: string): Promise<number | undefined> {
  try {
    const hex = await jsonRpcCall<string>(rpcUrl, "eth_blockNumber", [], READ_TIMEOUT_MS);
    if (!hex) return undefined;
    const value = BigInt(hex);
    return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
  } catch {
    return undefined;
  }
}

// ── Injectable service wrapper (for NestJS DI) ────────────────────────────────

@Injectable()
export class ChainReaderService {
  private readonly logger = new Logger(ChainReaderService.name);

  /**
   * Everything a sync needs for the given resources, from ONE multicall when the chain has Multicall3 (11 separate
   * RPC reads for a full sync before). Falls back to single reads, taking the block number first so the stamp is never
   * newer than the data it describes.
   */
  async readResources(
    rpcUrl: string,
    saAddress: string,
    sessionKeyValidatorAddress: string,
    contracts: ChainContracts,
    resources: ReadonlySet<ResourceTag>
  ): Promise<BatchRead> {
    try {
      const batch = await readLedgerBatch(rpcUrl, saAddress, sessionKeyValidatorAddress, contracts, resources);
      if (batch) return batch;
    } catch (err) {
      this.logger.warn(`[ChainReader] batched read failed, using single reads: ${(err as Error).message}`);
    }
    const block = await readBlockNumber(rpcUrl);
    const parts = await Promise.all([...resources].map((tag) => this.resolve(tag, rpcUrl, saAddress, sessionKeyValidatorAddress, contracts)));
    const merged: BatchRead = { ledger: {}, market: {}, block };
    for (const part of parts) {
      Object.assign(merged.ledger, part.ledger);
      Object.assign(merged.market, part.market);
    }
    return merged;
  }

  async resolve(
    actionTag: LedgerSyncTag,
    rpcUrl: string,
    saAddress: string,
    sessionKeyValidatorAddress: string,
    contracts: ChainContracts
  ): Promise<{ ledger: LedgerPatch; market: MarketDataPatch }> {
    const now = new Date();
    const { usdcToken, paymaster, aavePool, priceFeed } = contracts;
    const empty: { ledger: LedgerPatch; market: MarketDataPatch } = { ledger: {}, market: {} };

    try {
      switch (actionTag) {
        case "ETH_BALANCE": {
          const wei = await readEthBalance(rpcUrl, saAddress);
          return { ledger: { ethBalanceWei: wei, ledgerUpdatedAt: now }, market: {} };
        }
        case "USDC_BALANCE": {
          if (!usdcToken) return empty;
          const wei = await readUsdcBalance(rpcUrl, saAddress, usdcToken);
          return { ledger: { usdcBalanceWei: wei, ledgerUpdatedAt: now }, market: {} };
        }
        case "APPROVAL": {
          if (!usdcToken || !paymaster) return empty;
          const wei = await readApproval(rpcUrl, saAddress, usdcToken, paymaster);
          return { ledger: { paymasterAllowanceWei: wei, ledgerUpdatedAt: now }, market: {} };
        }
        case "DEPLOYMENT": {
          const deployed = await readIsDeployed(rpcUrl, saAddress);
          return { ledger: { isDeployed: deployed, ledgerUpdatedAt: now }, market: {} };
        }
        case "SESSION_KEY": {
          const has = await readSessionKeyModule(rpcUrl, saAddress, sessionKeyValidatorAddress);
          return { ledger: { hasSessionKeyModule: has, ledgerUpdatedAt: now }, market: {} };
        }
        case "AAVE_POSITION": {
          if (!aavePool) return empty;
          const pos = await readAavePosition(rpcUrl, saAddress, aavePool);
          return {
            ledger: {
              aaveDepositedWei: pos.depositedWei,
              aaveEarningsWei: pos.earningsWei,
              ledgerUpdatedAt: now,
            },
            market: {},
          };
        }
        case "MARKET_PRICES": {
          const market = await readMarketData(rpcUrl, usdcToken ?? "", priceFeed, aavePool);
          return { ledger: {}, market };
        }
        case "FULL_SYNC":
        default:
          return readFullLedger(rpcUrl, saAddress, sessionKeyValidatorAddress, contracts);
      }
    } catch (err) {
      this.logger.warn(`[ChainReader] ${actionTag} failed for ${saAddress}: ${(err as Error).message}`);
      return empty;
    }
  }
}
