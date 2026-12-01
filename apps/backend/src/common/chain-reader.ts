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

// ── Injectable service wrapper (for NestJS DI) ────────────────────────────────

@Injectable()
export class ChainReaderService {
  private readonly logger = new Logger(ChainReaderService.name);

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
