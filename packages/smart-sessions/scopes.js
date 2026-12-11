'use strict';
// Compiles the app's agent scopes (native / erc20 / uniswap) into SmartSessions sessions.
// Mirrors apps/backend assertAgentExecution(), but enforced ON-CHAIN by the module.
//
// Session-wide (userOp policies):  TimeFrame window, UsageLimit (max user ops),
//                                   ValueLimit (cumulative native ETH budget; native/uniswap only)
// Per action:                       target + selector allowlist, arg rules, ERC-20 spend budget
//
// Per-transaction native caps for plain ETH transfers cannot be expressed on-chain
// (UniAction needs calldata); the backend keeps checking them off-chain.

const { getAddress, parseEther, parseUnits, Interface, ZeroAddress: ZERO_ADDRESS } = require('ethers');
const core = require('./index.js');
const { policies, ParamCondition: C, arg, NATIVE_TRANSFER_SELECTOR, buildSession, getPermissionId } = core;

const SEL = (() => {
  const i = new Interface([
    'function transfer(address,uint256)', 'function approve(address,uint256)',
    'function deposit(uint256)', 'function swapExactETHForTokens(uint256,address[],address,uint256)',
    'function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))',
  ]);
  return {
    transfer: i.getFunction('transfer').selector,
    approve: i.getFunction('approve').selector,
    deposit: i.getFunction('deposit').selector,
    swapExactETHForTokens: i.getFunction('swapExactETHForTokens').selector,
    exactInputSingle: i.getFunction('exactInputSingle').selector,
  };
})();

const DEFAULTS = Object.freeze({ budgetMultiplier: 10n, maxUses: 50, maxNativeRecipients: 10, maxErc20Recipients: 10, usdcDecimals: 6 });

/** Distinct checksummed recipients; never the account itself or the zero address. */
function normaliseRecipients(scope, list, account, max, required) {
  const raw = (list || []).map((r) => getAddress(r));
  const recipients = [...new Set(raw)];
  if (recipients.length !== raw.length) throw new Error(`${scope}: duplicate recipient`);
  if (required && recipients.length === 0) throw new Error(`${scope}: at least one allowed recipient is required`);
  if (recipients.length > max) throw new Error(`${scope}: at most ${max} recipients`);
  if (recipients.some((r) => r === account)) throw new Error(`${scope}: the account cannot be a recipient`);
  if (recipients.some((r) => r === ZERO_ADDRESS)) throw new Error(`${scope}: the zero address cannot be a recipient`);
  return recipients;
}

function amountToUnits(scope, value, usdcDecimals) {
  if (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value)) throw new Error(`${scope}: amount must be a decimal string`);
  return scope === 'erc20' ? parseUnits(value, usdcDecimals) : parseEther(value);
}

/**
 * @param {object} p
 * @param {'native'|'erc20'|'uniswap'} p.scope
 * @param {string} p.account          smart account
 * @param {string} p.agent            session key address
 * @param {string} p.salt             fresh 32-byte salt
 * @param {string} p.maxAmount        per-transaction cap, decimal (ETH for native/uniswap, USDC for erc20)
 * @param {string} [p.budget]         cumulative cap over the session, same units (default 10 × maxAmount)
 * @param {number} [p.maxUses=50]     max user ops for the whole session
 * @param {number} p.validUntil       unix seconds
 * @param {number} [p.validAfter=0]
 * @param {string[]} [p.recipients]   native: allowed ETH recipients (1..10, required); erc20: allowed USDC
 *                                    recipients (0..10; none = no transfers, only Aave supply)
 * @param {'v2-mock'|'v3'} [p.routerKind='v2-mock'] uniswap: the project's MockUniswapRouter, or Uniswap V3 SwapRouter02
 * @param {{usdcToken?:string,aavePool?:string,uniswapRouter?:string,wethToken?:string}} [p.contracts]
 */
function compileScopeSession(p) {
  const { scope, account, agent, salt, maxAmount, validUntil, validAfter = 0, contracts = {} } = p;
  const usdcDecimals = p.usdcDecimals ?? DEFAULTS.usdcDecimals;
  const maxUses = p.maxUses ?? DEFAULTS.maxUses;
  if (!Number.isInteger(validUntil) || validUntil <= validAfter) throw new Error('validUntil must be an integer after validAfter');
  if (!Number.isInteger(maxUses) || maxUses < 1) throw new Error('maxUses must be a positive integer');
  const perTx = amountToUnits(scope, maxAmount, usdcDecimals);
  if (perTx <= 0n) throw new Error('maxAmount must be > 0');
  const budget = p.budget !== undefined ? amountToUnits(scope, p.budget, usdcDecimals) : perTx * DEFAULTS.budgetMultiplier;
  if (budget < perTx) throw new Error('budget must be >= maxAmount');
  const acct = getAddress(account);
  const window = policies.timeFrame({ validUntil, validAfter });
  const need = (k) => { if (!contracts[k]) throw new Error(`${scope}: chain contract ${k} is not configured`); return getAddress(contracts[k]); };

  let actions;
  let nativeBudget = 0n;
  let erc20Recipients = [];
  if (scope === 'native') {
    const recipients = normaliseRecipients(scope, p.recipients, acct, DEFAULTS.maxNativeRecipients, true);
    nativeBudget = budget;
    actions = recipients.map((r) => ({ target: r, selector: NATIVE_TRANSFER_SELECTOR, policies: [window] }));
  } else if (scope === 'erc20') {
    const usdc = need('usdcToken');
    const pool = need('aavePool');
    // Transfers only go to recipients the owner named when granting the session. No recipients = no transfers
    // (Aave supply only). One recipient is pinned with UniAction alone; several need RecipientAllowlistPolicy
    // because UniAction can only AND its rules.
    const recipients = normaliseRecipients(scope, p.recipients, acct, DEFAULTS.maxErc20Recipients, false);
    const amountRule = { condition: C.LESS_THAN_OR_EQUAL, offset: arg(2), ref: perTx };
    actions = [];
    if (recipients.length === 1) {
      actions.push({ target: usdc, selector: SEL.transfer, policies: [
        policies.uniAction({ rules: [{ condition: C.EQUAL, offset: arg(1), ref: recipients[0] }, amountRule] }),
        policies.spendingLimits([{ token: usdc, limit: budget }]),
        window,
      ] });
    } else if (recipients.length > 1) {
      actions.push({ target: usdc, selector: SEL.transfer, policies: [
        policies.uniAction({ rules: [{ condition: C.NOT_EQUAL, offset: arg(1), ref: acct }, amountRule] }),
        policies.recipientAllowlist(recipients, 'transfer'),
        policies.spendingLimits([{ token: usdc, limit: budget }]),
        window,
      ] });
    }
    erc20Recipients = recipients;
    actions.push(
      { target: usdc, selector: SEL.approve, policies: [
        policies.uniAction({ rules: [
          { condition: C.EQUAL, offset: arg(1), ref: pool },
          { condition: C.LESS_THAN_OR_EQUAL, offset: arg(2), ref: perTx },
        ] }),
        policies.spendingLimits([{ token: usdc, limit: budget }]),
        window,
      ] },
      { target: pool, selector: SEL.deposit, policies: [
        policies.uniAction({ rules: [{ condition: C.LESS_THAN_OR_EQUAL, offset: arg(1), ref: perTx }] }),
        window,
      ] },
    );
  } else if (scope === 'uniswap') {
    const router = need('uniswapRouter');
    const weth = need('wethToken');
    const usdc = need('usdcToken');
    nativeBudget = budget;
    if ((p.routerKind ?? 'v2-mock') === 'v3') {
      // Uniswap V3 SwapRouter02.exactInputSingle(ExactInputSingleParams): a static struct, so every field is a
      // fixed word: tokenIn, tokenOut, fee, recipient, amountIn, amountOutMinimum, sqrtPriceLimitX96.
      actions = [{ target: router, selector: SEL.exactInputSingle, policies: [
        policies.uniAction({ valueLimitPerUse: perTx, rules: [
          { condition: C.EQUAL, offset: arg(1), ref: weth },
          { condition: C.EQUAL, offset: arg(2), ref: usdc },
          { condition: C.EQUAL, offset: arg(4), ref: acct },
          { condition: C.LESS_THAN_OR_EQUAL, offset: arg(5), ref: perTx },
          // A swap must name a minimum output (0 accepts any price); how tight it is, is checked off-chain.
          { condition: C.GREATER_THAN, offset: arg(6), ref: 0n },
          { condition: C.EQUAL, offset: arg(7), ref: 0n },
        ] }),
        window,
      ] }];
    } else if ((p.routerKind ?? 'v2-mock') === 'v2-mock') {
      // swapExactETHForTokens(amountOutMin, address[] path, to, deadline): pin the ABI layout
      // (path offset 0x80, length 2) so the path words checked here are the ones the router reads.
      actions = [{ target: router, selector: SEL.swapExactETHForTokens, policies: [
        policies.uniAction({ valueLimitPerUse: perTx, rules: [
          { condition: C.GREATER_THAN, offset: arg(1), ref: 0n },
          { condition: C.EQUAL, offset: arg(2), ref: 0x80n },
          { condition: C.EQUAL, offset: arg(3), ref: acct },
          { condition: C.EQUAL, offset: 0x80n, ref: 2n },
          { condition: C.EQUAL, offset: 0xa0n, ref: weth },
          { condition: C.EQUAL, offset: 0xc0n, ref: usdc },
        ] }),
        window,
      ] }];
    } else {
      throw new Error(`uniswap: unknown routerKind ${p.routerKind}`);
    }
  } else {
    throw new Error(`unsupported scope: ${scope}`);
  }

  const session = buildSession({
    agent, salt, account: acct, actions,
    // ValueLimit rejects 0, so erc20 sessions rely on UniAction's valueLimitPerUse = 0 on every action instead.
    userOpPolicies: [window, policies.usageLimit(BigInt(maxUses)), ...(nativeBudget > 0n ? [policies.valueLimit(nativeBudget)] : [])],
    // Lets this agent's ops carry a paymaster (the user chooses ETH or the USDC paymaster per action). Which paymaster is
    // accepted is pinned off-chain by the signing service (assertAgentGas); no policy here inspects paymasterAndData.
    permitPaymaster: true,
  });
  return {
    session,
    permissionId: getPermissionId(session),
    summary: { scope, routerKind: scope === 'uniswap' ? (p.routerKind ?? 'v2-mock') : undefined, perTx: perTx.toString(), budget: budget.toString(), nativeBudget: nativeBudget.toString(), maxUses, validAfter, validUntil,
      recipients: scope === 'native' ? actions.map((a) => a.target) : erc20Recipients,
      requiresProjectPolicy: erc20Recipients.length > 1 },
  };
}

/**
 * Which swap router this is: the project's MockUniswapRouter (has priceFeed()) or a Uniswap V3 SwapRouter02
 * (has WETH9()). `call` is any eth_call function ({ to, data }) => hex result (reverts must throw or return '0x').
 */
async function detectRouterKind(call, router) {
  const tryCall = async (sig) => {
    try {
      const out = await call({ to: router, data: new Interface([`function ${sig} view returns (address)`]).getFunction(sig.split('(')[0]).selector });
      return typeof out === 'string' && out.length >= 66 && BigInt(out.slice(0, 66)) !== 0n;
    } catch { return false; }
  };
  if (await tryCall('priceFeed()')) return 'v2-mock';
  if (await tryCall('WETH9()')) return 'v3';
  throw new Error('uniswapRouter is neither the project MockUniswapRouter nor a Uniswap V3 SwapRouter02');
}

module.exports = { compileScopeSession, detectRouterKind, SCOPE_SELECTORS: SEL, SCOPE_DEFAULTS: DEFAULTS };
