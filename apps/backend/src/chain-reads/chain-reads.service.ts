import { BadRequestException, Inject, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit, Optional, ServiceUnavailableException } from "@nestjs/common";
import { AbiCoder, Interface, getAddress, toBeHex, zeroPadValue } from "ethers";
import * as ss from "@aa/smart-sessions";
import { AccountsRepository } from "../accounts/accounts.repository";
import { jsonRpcCall } from "../common/json-rpc";
import { aggregate3, decodeUint, encodeEthBalance, multicallAddress, type MulticallCall } from "../common/multicall";
import { TtlCache } from "../common/ttl-cache";
import { EventBus } from "../events/event-bus";
import { CANONICAL_SHARED_CONTRACTS } from "../config/nexus-contracts";
import { SHARED_CONTRACT_SEED } from "../config/static-config";

const SENTINEL = "0x0000000000000000000000000000000000000001";
/** The user's Nexus account is the one at this factory salt index (mirrors the frontend's DEFAULT_ACCOUNT_INDEX). */
const DEFAULT_ACCOUNT_INDEX = 1n;
const MAX_UINT192 = (1n << 192n) - 1n;

const EP = new Interface([
  "function balanceOf(address account) view returns (uint256)",
  "function getDepositInfo(address account) view returns (tuple(uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime))",
  "function getNonce(address sender, uint192 key) view returns (uint256)"
]);
const ERC20 = new Interface(["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const ACCOUNT = new Interface(["function getValidatorsPaginated(address cursor, uint256 size) view returns (address[] array, address next)"]);
const MULTISIG = new Interface([
  "function nonce() view returns (uint256)",
  "function threshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function approvedHashes(address owner, bytes32 hash) view returns (bool)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 _nonce) view returns (bytes32)"
]);
const QUOTER = new Interface([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"
]);

/**
 * Read-only views of the project's own validator modules (social recovery, passkey) that the browser may ask for.
 * Anything else, including any other contract or function, is refused.
 */
const MODULE_READS = new Interface([
  "function recoveryConfigs(address) view returns (uint48 delay, uint16 threshold, uint16 guardianCount)",
  "function getGuardians(address account) view returns (address[])",
  "function canRecover(address smartAccount, address newOwner) view returns (bool)",
  "function recoveryCallData(address newOwner) view returns (bytes)",
  "function getRecoveryRequest(address account, address newOwner) view returns (uint48 executeAfter, uint16 approvalCount)",
  "function hasApproved(address smartAccount, address newOwner, address guardian) view returns (bool)",
  "function MIN_DELAY() view returns (uint48)",
  "function pubKeyX(address) view returns (bytes32)",
  "function pubKeyY(address) view returns (bytes32)"
]);
const ALLOWED_MODULE_SELECTORS = new Set<string>();
MODULE_READS.forEachFunction((fn) => { ALLOWED_MODULE_SELECTORS.add(fn.selector); });

/** How long each kind of answer is reused. Nonce is never reused (it must be fresh at send time). */
const TTL = {
  accountState: Number(process.env.CHAIN_READ_ACCOUNT_TTL_MS) >= 0 && process.env.CHAIN_READ_ACCOUNT_TTL_MS !== undefined ? Number(process.env.CHAIN_READ_ACCOUNT_TTL_MS) : 8_000,
  paymaster: Number(process.env.CHAIN_READ_PAYMASTER_TTL_MS) >= 0 && process.env.CHAIN_READ_PAYMASTER_TTL_MS !== undefined ? Number(process.env.CHAIN_READ_PAYMASTER_TTL_MS) : 30_000,
  fees: Number(process.env.CHAIN_READ_FEES_TTL_MS) >= 0 && process.env.CHAIN_READ_FEES_TTL_MS !== undefined ? Number(process.env.CHAIN_READ_FEES_TTL_MS) : 6_000,
  quote: 10_000,
  chain: 30_000
};

type Read = { kind: "call"; target: string; data: string } | { kind: "balance"; address: string };

interface ChainInfo {
  chainId: number;
  rpcUrl: string;
  contracts: Record<string, string>;
}

const asWord = (value: bigint): string => `0x${value.toString(16).padStart(64, "0")}`;
const hasData = (hex: string | null | undefined): hex is string => typeof hex === "string" && hex.length > 2;

@Injectable()
export class ChainReadsService implements OnModuleInit, OnModuleDestroy {
  private readonly cache = new TtlCache();
  private unsubscribe?: () => void;
  /** An address derived from (owner, chain) never changes. */
  private readonly predicted = new Map<string, string>();

  constructor(
    private readonly repo: AccountsRepository,
    @Optional() @Inject(EventBus) private readonly bus?: EventBus
  ) {}

  /**
   * When something happens to an account (a UserOperation settles, the ledger changes, modules change) its cached
   * state is dropped at once, so the read a client makes after the push sees the new chain state instead of waiting
   * out the cache. Paymaster numbers are chain-wide and also change when an operation is sponsored.
   */
  onModuleInit(): void {
    this.unsubscribe = this.bus?.subscribe((event) => {
      if (!event.account || event.account === "market") return;
      if (event.type === "market.changed") return;
      this.cache.invalidate(`state|${event.chainId}|${event.account.toLowerCase()}`);
      if (event.owner) this.cache.invalidate(`owner|${event.chainId}|${event.owner.toLowerCase()}`);
      if (event.type.startsWith("userop.")) this.cache.invalidate(`paymaster|${event.chainId}`);
    });
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  private chain(chainId: number): Promise<ChainInfo> {
    return this.cache.get(`chain|${chainId}`, TTL.chain, async () => {
      const row = await this.repo.findChainWithContracts(chainId);
      if (!row?.isActive || !row.rpcUrl) throw new NotFoundException(`Chain ${chainId} is not available`);
      const contracts = Object.fromEntries(row.contracts.map((c) => [c.key.toLowerCase(), c.address]));
      return { chainId, rpcUrl: row.rpcUrl, contracts };
    });
  }

  private static contract(chain: ChainInfo, ...keys: string[]): string | undefined {
    for (const key of keys) if (chain.contracts[key]) return chain.contracts[key];
    return undefined;
  }

  /** One Multicall3 `eth_call` for all reads (same block, one RPC request); single reads when Multicall3 is missing. */
  private async batch(rpcUrl: string, reads: readonly Read[]): Promise<{ block?: number; results: (string | null)[] }> {
    const calls: MulticallCall[] = reads.map((r) => (r.kind === "call"
      ? { target: r.target, callData: r.data, allowFailure: true }
      : { target: multicallAddress(), callData: encodeEthBalance(r.address), allowFailure: true }));
    const batched = await aggregate3(rpcUrl, calls);
    if (batched) return { block: batched.block, results: batched.results.map((r) => (r.success && hasData(r.returnData) ? r.returnData : null)) };

    const results = await Promise.all(reads.map(async (r) => {
      try {
        if (r.kind === "balance") {
          const wei = await jsonRpcCall<string>(rpcUrl, "eth_getBalance", [r.address, "latest"]);
          return wei ? asWord(BigInt(wei)) : null;
        }
        const out = await jsonRpcCall<string>(rpcUrl, "eth_call", [{ to: r.target, data: r.data }, "latest"]);
        return hasData(out) ? out : null;
      } catch {
        return null;
      }
    }));
    return { results };
  }

  private async ethCall(rpcUrl: string, to: string, data: string): Promise<string | null> {
    try {
      const out = await jsonRpcCall<string>(rpcUrl, "eth_call", [{ to, data }, "latest"]);
      return hasData(out) ? out : null;
    } catch {
      return null;
    }
  }

  // ── Account state: modules, EntryPoint deposit, the owner's own balances ─────────────────────────────────────────

  accountState(address: string, chainId: number, ownerEoa: string) {
    return this.cache.get(`state|${chainId}|${address.toLowerCase()}`, TTL.accountState, async () => {
      const chain = await this.chain(chainId);
      const usdc = ChainReadsService.contract(chain, "usdctoken", "usdc_token");
      const multisig = ChainReadsService.contract(chain, "multisigproxy", "multisig_proxy");
      const entryPoint = CANONICAL_SHARED_CONTRACTS.ENTRY_POINT;

      const reads: Read[] = [
        { kind: "call", target: entryPoint, data: EP.encodeFunctionData("balanceOf", [address]) },
        { kind: "call", target: address, data: ACCOUNT.encodeFunctionData("getValidatorsPaginated", [SENTINEL, 100n]) },
        { kind: "balance", address: ownerEoa },
        ...(usdc ? [{ kind: "call", target: usdc, data: ERC20.encodeFunctionData("balanceOf", [ownerEoa]) } as Read] : []),
        ...(multisig ? [{ kind: "call", target: multisig, data: MULTISIG.encodeFunctionData("getOwners") } as Read] : [])
      ];
      const { block, results } = await this.batch(chain.rpcUrl, reads);
      let index = 0;
      const deposit = results[index++];
      const validatorsRaw = results[index++];
      const ethBalance = results[index++];
      const usdcBalance = usdc ? results[index++] : null;
      const ownersRaw = multisig ? results[index++] : null;

      let validators: string[] | null = null;
      if (validatorsRaw) {
        try {
          const [page, next] = ACCOUNT.decodeFunctionResult("getValidatorsPaginated", validatorsRaw);
          validators = (page as string[]).map((v) => getAddress(v));
          let cursor = String(next);
          for (let i = 0; i < 5 && cursor.toLowerCase() !== SENTINEL; i++) {
            const more = await this.ethCall(chain.rpcUrl, address, ACCOUNT.encodeFunctionData("getValidatorsPaginated", [cursor, 100n]));
            if (!more) break;
            const [nextPage, nextCursor] = ACCOUNT.decodeFunctionResult("getValidatorsPaginated", more);
            validators.push(...(nextPage as string[]).map((v) => getAddress(v)));
            cursor = String(nextCursor);
          }
        } catch {
          validators = null;
        }
      }
      let multisigOwners: string[] | null = null;
      if (ownersRaw) {
        try { multisigOwners = (MULTISIG.decodeFunctionResult("getOwners", ownersRaw)[0] as string[]).map((o) => getAddress(o)); } catch { multisigOwners = null; }
      }
      const smartSessions = CANONICAL_SHARED_CONTRACTS.SMART_SESSIONS.toLowerCase();
      return {
        asOfBlock: block ?? null,
        entryPointDepositWei: (decodeUint({ success: Boolean(deposit), returnData: deposit ?? "0x" }) ?? 0n).toString(),
        // ok=false means the account has no code (not deployed yet) or the read failed; callers keep what they had.
        modules: { ok: validators !== null, rawValidators: validators ?? [], hasSessionKey: (validators ?? []).some((v) => v.toLowerCase() === smartSessions) },
        owner: { address: ownerEoa, ethWei: (decodeUint({ success: Boolean(ethBalance), returnData: ethBalance ?? "0x" }) ?? 0n).toString(), usdcWei: (decodeUint({ success: Boolean(usdcBalance), returnData: usdcBalance ?? "0x" }) ?? 0n).toString(), isMultisigOwner: multisigOwners ? multisigOwners.some((o) => o.toLowerCase() === ownerEoa.toLowerCase()) : false }
      };
    });
  }

  /** The signed-in wallet's own ETH and USDC balance, and whether it is a multisig owner. Works before an account exists. */
  ownerState(owner: string, chainId: number) {
    return this.cache.get(`owner|${chainId}|${owner.toLowerCase()}`, TTL.accountState, async () => {
      const chain = await this.chain(chainId);
      const usdc = ChainReadsService.contract(chain, "usdctoken", "usdc_token");
      const multisig = ChainReadsService.contract(chain, "multisigproxy", "multisig_proxy");
      const reads: Read[] = [
        { kind: "balance", address: owner },
        ...(usdc ? [{ kind: "call", target: usdc, data: ERC20.encodeFunctionData("balanceOf", [owner]) } as Read] : []),
        ...(multisig ? [{ kind: "call", target: multisig, data: MULTISIG.encodeFunctionData("getOwners") } as Read] : [])
      ];
      const { block, results } = await this.batch(chain.rpcUrl, reads);
      let index = 0;
      const eth = results[index++];
      const usdcRaw = usdc ? results[index++] : null;
      const ownersRaw = multisig ? results[index++] : null;
      let isMultisigOwner = false;
      if (ownersRaw) {
        try { isMultisigOwner = (MULTISIG.decodeFunctionResult("getOwners", ownersRaw)[0] as string[]).some((o) => o.toLowerCase() === owner.toLowerCase()); } catch { isMultisigOwner = false; }
      }
      return {
        asOfBlock: block ?? null,
        address: owner,
        ethWei: (eth ? BigInt(eth.slice(0, 66)) : 0n).toString(),
        usdcWei: (usdcRaw ? BigInt(usdcRaw.slice(0, 66)) : 0n).toString(),
        isMultisigOwner
      };
    });
  }

  // ── Paymaster (one set of numbers for the whole chain) ──────────────────────────────────────────────────────────

  paymasterState(chainId: number) {
    return this.cache.get(`paymaster|${chainId}`, TTL.paymaster, async () => {
      const chain = await this.chain(chainId);
      const paymaster = ChainReadsService.contract(chain, "paymaster");
      const usdc = ChainReadsService.contract(chain, "usdctoken", "usdc_token");
      if (!paymaster) return { configured: false as const };
      const entryPoint = CANONICAL_SHARED_CONTRACTS.ENTRY_POINT;
      const reads: Read[] = [
        { kind: "call", target: entryPoint, data: EP.encodeFunctionData("getDepositInfo", [paymaster]) },
        { kind: "call", target: entryPoint, data: EP.encodeFunctionData("balanceOf", [paymaster]) },
        { kind: "balance", address: paymaster },
        ...(usdc ? [
          { kind: "call", target: usdc, data: ERC20.encodeFunctionData("balanceOf", [paymaster]) } as Read,
          { kind: "call", target: usdc, data: ERC20.encodeFunctionData("symbol") } as Read,
          { kind: "call", target: usdc, data: ERC20.encodeFunctionData("decimals") } as Read
        ] : [])
      ];
      const { block, results } = await this.batch(chain.rpcUrl, reads);
      let deposit = 0n; let stake = 0n; let unstakeDelaySec = 0n;
      if (results[0]) {
        const info = EP.decodeFunctionResult("getDepositInfo", results[0])[0] as { deposit: bigint; stake: bigint; unstakeDelaySec: bigint };
        deposit = info.deposit; stake = info.stake; unstakeDelaySec = info.unstakeDelaySec;
      } else if (results[1]) {
        deposit = BigInt(results[1].slice(0, 66));
      }
      let tokenSymbol = "USDC"; let tokenDecimals = 6;
      if (usdc && results[4]) { try { tokenSymbol = String(ERC20.decodeFunctionResult("symbol", results[4])[0]); } catch { /* keep default */ } }
      if (usdc && results[5]) { try { tokenDecimals = Number(ERC20.decodeFunctionResult("decimals", results[5])[0]); } catch { /* keep default */ } }
      return {
        configured: true as const,
        asOfBlock: block ?? null,
        address: paymaster,
        depositWei: deposit.toString(),
        stakeWei: stake.toString(),
        unstakeDelaySec: unstakeDelaySec.toString(),
        ethBalanceWei: (results[2] ? BigInt(results[2].slice(0, 66)) : 0n).toString(),
        tokenBalanceRaw: (usdc && results[3] ? BigInt(results[3].slice(0, 66)) : 0n).toString(),
        tokenSymbol,
        tokenDecimals
      };
    });
  }

  // ── Send-time reads ─────────────────────────────────────────────────────────────────────────────────────────────

  /** EntryPoint nonce. Never reused from a cache; concurrent requests for the same key share one read. */
  async nonce(address: string, chainId: number, key: string): Promise<{ nonce: string }> {
    let parsed: bigint;
    try { parsed = BigInt(key); } catch { throw new BadRequestException("key must be a number or hex string"); }
    if (parsed < 0n || parsed > MAX_UINT192) throw new BadRequestException("key must fit in 192 bits");
    return this.cache.get(`nonce|${chainId}|${address.toLowerCase()}|${parsed}`, 0, async () => {
      const chain = await this.chain(chainId);
      const out = await this.ethCall(chain.rpcUrl, CANONICAL_SHARED_CONTRACTS.ENTRY_POINT, EP.encodeFunctionData("getNonce", [address, parsed]));
      if (!out) throw new ServiceUnavailableException("Could not read the account nonce");
      return { nonce: BigInt(out.slice(0, 66)).toString() };
    });
  }

  /** Raw fee data (decimal strings, null when the node does not answer). The browser applies the chain floors and buffer. */
  fees(chainId: number) {
    return this.cache.get(`fees|${chainId}`, TTL.fees, async () => {
      const chain = await this.chain(chainId);
      const [gasPrice, priority, block] = await Promise.all([
        jsonRpcCall<string>(chain.rpcUrl, "eth_gasPrice", []).catch(() => null),
        jsonRpcCall<string>(chain.rpcUrl, "eth_maxPriorityFeePerGas", []).catch(() => null),
        jsonRpcCall<{ baseFeePerGas?: string }>(chain.rpcUrl, "eth_getBlockByNumber", ["latest", false]).catch(() => null)
      ]);
      const toDec = (hex: string | null | undefined) => (hex ? BigInt(hex).toString() : null);
      const baseFee = block?.baseFeePerGas ? BigInt(block.baseFeePerGas) : null;
      // Same formula ethers uses for fee data: 2 x base fee + priority fee.
      const maxFee = baseFee !== null ? baseFee * 2n + BigInt(priority ?? "0x0") : null;
      return { gasPrice: toDec(gasPrice), maxPriorityFeePerGas: toDec(priority), maxFeePerGas: maxFee !== null ? maxFee.toString() : null };
    });
  }

  // ── Address prediction ──────────────────────────────────────────────────────────────────────────────────────────

  async predict(owner: string, chainId: number): Promise<{ address: string }> {
    const key = `${chainId}|${owner.toLowerCase()}`;
    const known = this.predicted.get(key);
    if (known) return { address: known };
    const chain = await this.chain(chainId);
    const initData = ss.nexus.getAccountInitData(owner);
    const salt = zeroPadValue(toBeHex(DEFAULT_ACCOUNT_INDEX), 32);
    const out = await this.ethCall(chain.rpcUrl, ss.NEXUS.FACTORY, ss.nexus.factoryIface.encodeFunctionData("computeAccountAddress", [initData, salt]));
    if (!out) throw new ServiceUnavailableException("Could not compute the account address");
    const [address] = AbiCoder.defaultAbiCoder().decode(["address"], out);
    const checksummed = getAddress(String(address));
    if (this.predicted.size > 10_000) this.predicted.clear();
    this.predicted.set(key, checksummed);
    return { address: checksummed };
  }

  // ── Swap quote ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** WETH to USDC on the chain's configured Uniswap quoter. `amountOut` is null when there is no pool or no quoter. */
  quote(chainId: number, amountInWei: string, fee: number) {
    if (!/^\d{1,40}$/.test(amountInWei) || BigInt(amountInWei) === 0n) throw new BadRequestException("amountIn must be a positive integer (wei)");
    if (!Number.isInteger(fee) || fee <= 0 || fee > 1_000_000) throw new BadRequestException("fee must be a positive integer");
    return this.cache.get(`quote|${chainId}|${amountInWei}|${fee}`, TTL.quote, async () => {
      const chain = await this.chain(chainId);
      const quoter = ChainReadsService.contract(chain, "uniswapquoter", "uniswap_quoter");
      const weth = ChainReadsService.contract(chain, "wethtoken", "weth_token");
      const usdc = ChainReadsService.contract(chain, "usdctoken", "usdc_token");
      if (!quoter || !weth || !usdc) return { amountOut: null as string | null };
      const out = await this.ethCall(chain.rpcUrl, quoter, QUOTER.encodeFunctionData("quoteExactInputSingle", [[weth, usdc, BigInt(amountInWei), fee, 0n]]));
      if (!out) return { amountOut: null as string | null };
      return { amountOut: BigInt(QUOTER.decodeFunctionResult("quoteExactInputSingle", out)[0]).toString() as string | null };
    });
  }

  // ── Admin multisig ──────────────────────────────────────────────────────────────────────────────────────────────

  /** Owners, threshold and nonce; with `txHash`, which owners approved it. */
  multisig(chainId: number, txHash?: string) {
    return this.cache.get(`multisig|${chainId}|${txHash ?? ""}`, 3_000, async () => {
      const chain = await this.chain(chainId);
      const multisig = ChainReadsService.contract(chain, "multisigproxy", "multisig_proxy");
      if (!multisig) return { configured: false as const };
      const base = await this.batch(chain.rpcUrl, [
        { kind: "call", target: multisig, data: MULTISIG.encodeFunctionData("getOwners") },
        { kind: "call", target: multisig, data: MULTISIG.encodeFunctionData("threshold") },
        { kind: "call", target: multisig, data: MULTISIG.encodeFunctionData("nonce") }
      ]);
      if (!base.results[0]) throw new ServiceUnavailableException("Could not read the multisig");
      const owners = (MULTISIG.decodeFunctionResult("getOwners", base.results[0])[0] as string[]).map((o) => getAddress(o));
      let approvedOwners: string[] | undefined;
      if (txHash) {
        const approvals = await this.batch(chain.rpcUrl, owners.map((o) => ({ kind: "call", target: multisig, data: MULTISIG.encodeFunctionData("approvedHashes", [o, txHash]) }) as Read));
        approvedOwners = owners.filter((_, i) => approvals.results[i] && BigInt(approvals.results[i]!.slice(0, 66)) !== 0n);
      }
      return {
        configured: true as const,
        address: multisig,
        owners,
        threshold: base.results[1] ? BigInt(base.results[1].slice(0, 66)).toString() : "0",
        nonce: base.results[2] ? BigInt(base.results[2].slice(0, 66)).toString() : "0",
        ...(approvedOwners ? { approvedOwners } : {})
      };
    });
  }

  /** The multisig's transaction hash for the given call (a view function). */
  async multisigTransactionHash(chainId: number, input: { to: string; value: bigint; data: string; operation: number; nonce: bigint }): Promise<{ hash: string }> {
    const chain = await this.chain(chainId);
    const multisig = ChainReadsService.contract(chain, "multisigproxy", "multisig_proxy");
    if (!multisig) throw new NotFoundException("No multisig is configured for this chain");
    const out = await this.ethCall(chain.rpcUrl, multisig, MULTISIG.encodeFunctionData("getTransactionHash", [input.to, input.value, input.data, input.operation, input.nonce]));
    if (!out) throw new ServiceUnavailableException("Could not compute the transaction hash");
    return { hash: String(MULTISIG.decodeFunctionResult("getTransactionHash", out)[0]) };
  }

  // ── Allow-listed module reads (recovery validator, passkey validator) ───────────────────────────────────────────

  /** Raw return data of an allow-listed view call on one of the project's validator modules. */
  moduleRead(chainId: number, to: string, data: string) {
    const modules = [SHARED_CONTRACT_SEED.SOCIAL_RECOVERY_VALIDATOR, SHARED_CONTRACT_SEED.WEBAUTHN_VALIDATOR].filter(Boolean).map((a) => a.toLowerCase());
    if (!modules.includes(to.toLowerCase())) throw new BadRequestException("This contract cannot be read through the API");
    if (!ALLOWED_MODULE_SELECTORS.has(data.slice(0, 10).toLowerCase())) throw new BadRequestException("This function cannot be read through the API");
    if (data.length > 2 + 8 + 64 * 4) throw new BadRequestException("Call data is too long");
    return this.cache.get(`module|${chainId}|${to.toLowerCase()}|${data.toLowerCase()}`, 5_000, async () => {
      const chain = await this.chain(chainId);
      const out = await this.ethCall(chain.rpcUrl, to, data);
      return { data: out ?? "0x" };
    });
  }
}
