/**
 * paymasterRouter.js
 *
 * Implements the "Waterfall" gas routing strategy for AI Agent UserOps.
 *
 * Route A — Paymaster path (preferred):
 *   tokenBalance >= requiredTokenCost  AND  tokenAllowance >= requiredTokenCost
 *   → attach paymaster + token address as paymasterData
 *
 * Route B — Native ETH fallback:
 *   Route A check failed, but nativeBalance >= worstCaseEthFee
 *   → send UserOp without paymaster (0x)
 *
 * Route C — Hard failure:
 *   Both routes fail → throw, agent informs user
 */

'use strict';

const { ethers } = require('ethers');

// ── ABI fragments ─────────────────────────────────────────────────────────────
const ERC20_ABI_FRAGMENT = [
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const ENTRY_POINT_ABI_FRAGMENT = [
  'function getDepositInfo(address) view returns (uint112 deposit, bool staked, uint112 stake, uint32 unstakeDelaySec, uint48 withdrawTime)',
];

// ── Constants ─────────────────────────────────────────────────────────────────
const GAS_BUFFER_BPS = 120n; // 20% buffer expressed as a multiplier (120/100)

/**
 * Estimates the worst-case ETH cost from a gas estimate object.
 * Uses callGasLimit + verificationGasLimit + preVerificationGas
 * plus optional paymaster gas limits (set to zero for our pre-flight pass).
 *
 * @param {object} gasEstimate - Result of eth_estimateUserOperationGas
 * @param {bigint} maxFeePerGas - Current network maxFeePerGas
 * @returns {bigint} Worst-case ETH fee in wei
 */
function calcWorstCaseEthFee(gasEstimate, maxFeePerGas) {
  const callGas = BigInt(gasEstimate.callGasLimit || 0);
  const verGas = BigInt(gasEstimate.verificationGasLimit || 0);
  const pvg = BigInt(gasEstimate.preVerificationGas || 0);
  // Include extra headroom for paymaster gas limits (if paymaster is eventually added)
  const pmVerGas = BigInt(gasEstimate.paymasterVerificationGasLimit || 150000);
  const pmPostGas = BigInt(gasEstimate.paymasterPostOpGasLimit || 150000);

  const totalGas = callGas + verGas + pvg + pmVerGas + pmPostGas;
  return totalGas * maxFeePerGas;
}

/**
 * Fetches the Smart Account's EntryPoint deposit balance.
 * This counts towards native gas coverage (Route B).
 *
 * @param {ethers.Provider} provider
 * @param {string} entryPointAddress
 * @param {string} smartAccountAddress
 * @returns {Promise<bigint>} deposit in wei
 */
// ERC-7562 MIN_UNSTAKE_DELAY. This paymaster returns a context, reads its own storage and moves tokens into its own
// balance during validation (EREP-050, STO-031, STO-032): bundlers only allow that for a staked paymaster and re-check
// it just before bundling, so an unstaked one has its operations accepted and then dropped ("rejected").
const MIN_UNSTAKE_DELAY_SEC = 86400;
async function getPaymasterStakeInfo(provider, entryPointAddress, paymasterAddress) {
  try {
    const ep = new ethers.Contract(entryPointAddress, ENTRY_POINT_ABI_FRAGMENT, provider);
    const info = await ep.getDepositInfo(paymasterAddress);
    return { deposit: BigInt(info.deposit), staked: Boolean(info.staked), stake: BigInt(info.stake), unstakeDelaySec: Number(info.unstakeDelaySec) };
  } catch {
    return null;
  }
}

async function getEntryPointDeposit(provider, entryPointAddress, smartAccountAddress) {
  try {
    const ep = new ethers.Contract(entryPointAddress, ENTRY_POINT_ABI_FRAGMENT, provider);
    const info = await ep.getDepositInfo(smartAccountAddress);
    return BigInt(info.deposit || 0n);
  } catch {
    return 0n;
  }
}

/**
 * Core waterfall router.
 *
 * @param {object} opts
 * @param {ethers.Provider}  opts.provider
 * @param {string}           opts.smartAccountAddress
 * @param {string}           opts.paymasterAddress     - Deployed ERC-20 Paymaster contract address
 * @param {string}           opts.gasTokenAddress      - Custom ERC-20 token address used for gas payment
 * @param {bigint}           opts.tokenEthExchangeRate - How many token-wei equal 1 ETH-wei (i.e., token amount per 1e18 wei)
 *                                                       e.g. if 1 ETH = 2000 USDC (6 dec): 2000e6 / 1e18  →  pass (2000n * 10n**6n)
 *                                                       More precisely: worstCaseTokens = worstCaseEthFee * tokenEthExchangeRate / 1e18
 * @param {object}           opts.gasEstimate          - Result of eth_estimateUserOperationGas (without paymaster)
 * @param {bigint}           opts.maxFeePerGas         - Current network maxFeePerGas
 * @param {string}           opts.entryPointAddress
 *
 * @returns {Promise<{
 *   route: 'A' | 'B',
 *   paymaster: string,
 *   paymasterVerificationGasLimit: string,
 *   paymasterPostOpGasLimit: string,
 *   paymasterData: string,
 *   gasNote: string,
 * }>}
 *
 * @throws {Error} on Route C (no native ETH and no token coverage)
 */
async function resolvePaymasterRoute(opts) {
  const {
    provider,
    smartAccountAddress,
    paymasterAddress,
    gasTokenAddress,
    tokenEthExchangeRate, // bigint: token-wei per ETH-wei (scaled to 1e18)
    gasEstimate,
    maxFeePerGas,
    entryPointAddress,
  } = opts;

  // ── Step 1: worst-case ETH fee ─────────────────────────────────────────────
  const worstCaseEthFee = calcWorstCaseEthFee(gasEstimate, maxFeePerGas);

  // ── Step 2: required token cost (with 20% buffer) ─────────────────────────
  // requiredTokenAmount = worstCaseEthFee * tokenEthExchangeRate / 1e18 * 1.2
  const ETH_SCALE = 10n ** 18n;
  const rawTokenCost = (worstCaseEthFee * tokenEthExchangeRate) / ETH_SCALE;
  const requiredTokenAmount = (rawTokenCost * GAS_BUFFER_BPS) / 100n;

  // ── Step 3: query on-chain state ───────────────────────────────────────────
  const gasToken = new ethers.Contract(gasTokenAddress, ERC20_ABI_FRAGMENT, provider);

  const [tokenBalance, tokenAllowance, nativeBalance, epDeposit] = await Promise.all([
    gasToken.balanceOf(smartAccountAddress).then(BigInt).catch(() => 0n),
    gasToken.allowance(smartAccountAddress, paymasterAddress).then(BigInt).catch(() => 0n),
    provider.getBalance(smartAccountAddress).then(BigInt).catch(() => 0n),
    getEntryPointDeposit(provider, entryPointAddress, smartAccountAddress),
  ]);

  const totalNativeAvailable = nativeBalance + epDeposit;

  console.log(
    `[PaymasterRouter] worstCaseEthFee=${ethers.formatEther(worstCaseEthFee)} ETH | ` +
    `requiredToken=${requiredTokenAmount.toString()} raw-units | ` +
    `tokenBal=${tokenBalance} | tokenAllowance=${tokenAllowance} | ` +
    `nativeBal=${ethers.formatEther(totalNativeAvailable)} ETH`
  );

  // ── Route A: Paymaster ─────────────────────────────────────────────────────
  const canUsePaymaster =
    paymasterAddress &&
    gasTokenAddress &&
    tokenBalance >= requiredTokenAmount &&
    tokenAllowance >= requiredTokenAmount;

  if (canUsePaymaster) {
    // Standard ERC-20 paymasters expect the 20-byte token address unpadded.
    const paymasterData = gasTokenAddress;

    console.log('[PaymasterRouter] Route A selected — Custom Token Paymaster');
    return {
      route: 'A',
      paymaster: paymasterAddress,
      paymasterVerificationGasLimit: '0x' + (150000n).toString(16),
      paymasterPostOpGasLimit: '0x' + (150000n).toString(16),
      paymasterData,
      gasNote: `⛽ Gas paid via custom token (${gasTokenAddress.slice(0, 6)}…).`,
    };
  }

  // ── Route B: Native ETH fallback ──────────────────────────────────────────
  const worstCaseEthWithBuffer = (worstCaseEthFee * GAS_BUFFER_BPS) / 100n;
  const canUseNative = totalNativeAvailable >= worstCaseEthWithBuffer;

  if (canUseNative) {
    const reason = tokenBalance < requiredTokenAmount
      ? `token balance (${tokenBalance.toString()} raw) below required (${requiredTokenAmount.toString()} raw)`
      : `token allowance (${tokenAllowance.toString()} raw) below required (${requiredTokenAmount.toString()} raw)`;

    console.log(`[PaymasterRouter] Route B selected — Native ETH fallback. Reason: ${reason}`);
    return {
      route: 'B',
      paymaster: '0x',
      paymasterVerificationGasLimit: '0x',
      paymasterPostOpGasLimit: '0x',
      paymasterData: '0x',
      gasNote: `⛽ Gas paid in native ETH (custom token ${reason}). Visit Gas Sponsorship to top up.`,
    };
  }

  // ── Route C: Hard failure ──────────────────────────────────────────────────
  console.warn('[PaymasterRouter] Route C — insufficient funds on both paths.');
  throw new Error(
    `Insufficient gas funds on all paths.\n` +
    `• Custom token: balance=${tokenBalance.toString()}, allowance=${tokenAllowance.toString()}, required≈${requiredTokenAmount.toString()} raw-units.\n` +
    `• Native ETH: available=${ethers.formatEther(totalNativeAvailable)} ETH, required≈${ethers.formatEther(worstCaseEthWithBuffer)} ETH.\n` +
    `Please deposit native ETH into your Smart Account or approve more tokens in the Gas Sponsorship view.`
  );
}

// ── Gas plan (what the confirmation card shows, and what execution uses) ──────────────────────────────────────────

const PAYMASTER_ABI_FRAGMENT = [
  'function maxNativePriceUsd() view returns (uint256)',
  'function NATIVE_USD_FEED_DECIMALS() view returns (uint8)',
  'function tokenConfigs(address) view returns (bool enabled, uint8 decimals, uint8 feedDecimals, address tokenUsdFeed, uint256 minTokenPriceUsd)',
];

// Same margins buildAndSendAgentOp applies to the bundler's estimate when a paymaster is attached.
// Measured: validatePaymasterUserOp (USDC transferFrom through a proxy) used ~174k gas, so 150k ran out of gas (AA33,
// empty revert data). Leave generous headroom; unused gas is not charged.
const PM_VERIFICATION_GAS_LIMIT = 400000n;
const PM_POSTOP_GAS_LIMIT = 250000n;
const withMargin = (value, floor) => {
  const v = (BigInt(value || 0) * 15n) / 10n;
  return v < floor ? floor : v;
};

/**
 * What MultiTokenPaymaster.validatePaymasterUserOp pulls from the account before the op runs:
 * maxCost (wei) converted with the paymaster's own price ceiling, not the live price. This, not the live-price fee,
 * is the allowance and balance the op needs.
 */
function paymasterPreCharge({ maxCostWei, tokenDecimals, tokenFeedDecimals, minTokenPriceUsd, maxNativePriceUsd, nativeFeedDecimals }) {
  const numerator = BigInt(maxCostWei) * BigInt(maxNativePriceUsd) * 110n * 10n ** BigInt(tokenDecimals) * 10n ** BigInt(tokenFeedDecimals);
  const denominator = 10n ** 18n * BigInt(minTokenPriceUsd) * 100n * 10n ** BigInt(nativeFeedDecimals);
  return denominator === 0n ? 0n : numerator / denominator;
}

const fmtUnits = (amount, decimals) => {
  const text = ethers.formatUnits(amount, decimals);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
};

/**
 * Decides how gas is paid for one action and explains it. Never throws for "cannot use the paymaster"; the caller
 * decides what to do with { mode, status, canPay }.
 *
 * status: 'enabled' | 'needs_allowance' | 'needs_balance' | 'not_permitted' | 'not_configured' | 'price_unavailable'
 *         | 'token_not_accepted' | 'user_declined'
 * mode:   'paymaster' only when status === 'enabled' and the user did not ask for ETH; otherwise 'native'.
 */
async function planGas(opts) {
  const {
    provider, smartAccountAddress, paymasterAddress, gasTokenAddress, tokenSymbol = 'USDC',
    permitsPaymaster, gasMode = 'auto', tokenEthExchangeRate, gasEstimate, maxFeePerGas, entryPointAddress,
  } = opts;

  const worstCaseEthFee = calcWorstCaseEthFee(gasEstimate, maxFeePerGas);
  const nativeNeeded = (worstCaseEthFee * GAS_BUFFER_BPS) / 100n;
  const plan = {
    mode: 'native', status: 'not_configured', canPay: false, route: null,
    token: { address: gasTokenAddress || null, symbol: tokenSymbol, decimals: 6 },
    required: null, estimatedFee: null, balance: null, allowance: null,
    native: { available: 0n, needed: nativeNeeded, ok: false },
  };

  const [nativeBalance, epDeposit] = await Promise.all([
    provider.getBalance(smartAccountAddress).then(BigInt).catch(() => 0n),
    entryPointAddress ? getEntryPointDeposit(provider, entryPointAddress, smartAccountAddress) : 0n,
  ]);
  plan.native.available = nativeBalance + epDeposit;
  plan.native.ok = plan.native.available >= nativeNeeded;

  const finish = (status, mode = 'native') => {
    plan.status = status;
    plan.mode = mode;
    plan.canPay = mode === 'paymaster' ? true : plan.native.ok;
    return plan;
  };

  if (!paymasterAddress || !gasTokenAddress) return finish('not_configured');
  if (permitsPaymaster !== true) return finish('not_permitted');

  const gasToken = new ethers.Contract(gasTokenAddress, ERC20_ABI_FRAGMENT, provider);
  const pm = new ethers.Contract(paymasterAddress, PAYMASTER_ABI_FRAGMENT, provider);
  const [balance, allowance, cfg, maxNativePriceUsd, nativeFeedDecimals] = await Promise.all([
    gasToken.balanceOf(smartAccountAddress).then(BigInt).catch(() => 0n),
    gasToken.allowance(smartAccountAddress, paymasterAddress).then(BigInt).catch(() => 0n),
    pm.tokenConfigs(gasTokenAddress).catch(() => null),
    pm.maxNativePriceUsd().then(BigInt).catch(() => null),
    pm.NATIVE_USD_FEED_DECIMALS().then(Number).catch(() => null),
  ]);
  plan.balance = balance;
  plan.allowance = allowance;
  if (!cfg || !cfg.enabled || maxNativePriceUsd === null || nativeFeedDecimals === null) return finish('token_not_accepted');
  plan.token.decimals = Number(cfg.decimals);

  // Gas limits exactly as they will be set on the op, plus 10% for a fee move between this check and sending.
  const totalGas = withMargin(gasEstimate.callGasLimit, 500000n) + withMargin(gasEstimate.verificationGasLimit, 500000n)
    + withMargin(gasEstimate.preVerificationGas, 0n) + PM_VERIFICATION_GAS_LIMIT + PM_POSTOP_GAS_LIMIT;
  const maxCostWei = (totalGas * BigInt(maxFeePerGas) * 110n) / 100n;
  plan.required = paymasterPreCharge({
    maxCostWei, tokenDecimals: cfg.decimals, tokenFeedDecimals: cfg.feedDecimals,
    minTokenPriceUsd: cfg.minTokenPriceUsd, maxNativePriceUsd, nativeFeedDecimals,
  });
  if (tokenEthExchangeRate) {
    plan.estimatedFee = (((worstCaseEthFee * BigInt(tokenEthExchangeRate)) / 10n ** 18n) * GAS_BUFFER_BPS) / 100n;
  }

  if (gasMode === 'native') return finish('user_declined');
  if (entryPointAddress) {
    const minStake = BigInt(process.env.PAYMASTER_MIN_STAKE_WEI || '1');
    const pmInfo = await getPaymasterStakeInfo(provider, entryPointAddress, paymasterAddress);
    plan.paymasterStake = pmInfo;
    if (!pmInfo) return finish('paymaster_unreadable');
    if (!pmInfo.staked || pmInfo.stake < minStake || pmInfo.unstakeDelaySec < MIN_UNSTAKE_DELAY_SEC) return finish('paymaster_unstaked');
    if (pmInfo.deposit < maxCostWei) return finish('paymaster_underfunded');
  }
  if (!tokenEthExchangeRate) return finish('price_unavailable');
  if (balance < plan.required) return finish('needs_balance');
  if (allowance < plan.required) return finish('needs_allowance');

  plan.route = {
    route: 'A',
    paymaster: paymasterAddress,
    paymasterVerificationGasLimit: '0x' + PM_VERIFICATION_GAS_LIMIT.toString(16),
    paymasterPostOpGasLimit: '0x' + PM_POSTOP_GAS_LIMIT.toString(16),
    paymasterData: gasTokenAddress,
  };
  return finish('enabled', 'paymaster');
}

/** The part of a plan the client may see: strings only, no raw routing fields. */
function publicGasPlan(plan) {
  const d = plan.token.decimals;
  const show = (v) => (v === null || v === undefined ? null : fmtUnits(v, d));
  return {
    mode: plan.mode,
    canPay: plan.canPay,
    paymaster: {
      status: plan.status,
      symbol: plan.token.symbol,
      estimatedFee: show(plan.estimatedFee),
      // The allowance the paymaster needs, and what the account has given it.
      requiredAllowance: show(plan.required),
      allowance: show(plan.allowance),
      balance: show(plan.balance),
    },
    native: { enough: plan.native.ok },
  };
}

const GAS_NOTES = {
  enabled: (p) => `Gas paid in ${p.token.symbol} through the paymaster.`,
  needs_allowance: () => 'Gas paid in ETH. Increase your USDC allowance to use the paymaster.',
  needs_balance: (p) => `Gas paid in ETH. The account does not hold enough ${p.token.symbol} for the paymaster.`,
  not_permitted: () => 'Gas paid in ETH. This assistant was created before paymaster support; create a new assistant to use it.',
  not_configured: () => 'Gas paid in ETH (no paymaster configured).',
  price_unavailable: () => 'Gas paid in ETH (no current ETH/USD price for the paymaster).',
  token_not_accepted: (p) => `Gas paid in ETH (the paymaster does not accept ${p.token.symbol}).`,
  user_declined: () => 'Gas paid in ETH, as you chose.',
  paymaster_unstaked: () => 'Gas paid in ETH. The paymaster is not staked with the EntryPoint, so bundlers drop its operations.',
  paymaster_underfunded: () => 'Gas paid in ETH. The paymaster\'s ETH deposit at the EntryPoint is too low.',
  paymaster_unreadable: () => 'Gas paid in ETH (the paymaster\'s EntryPoint stake could not be read).',
};
const gasNoteFor = (plan) => (GAS_NOTES[plan.status] || (() => ''))(plan);

module.exports = { resolvePaymasterRoute, calcWorstCaseEthFee, planGas, publicGasPlan, gasNoteFor, paymasterPreCharge };
