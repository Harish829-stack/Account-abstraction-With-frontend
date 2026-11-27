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

const { getAddress, parseEther, parseUnits, Interface } = require('ethers');
const core = require('./index.js');
const { policies, ParamCondition: C, arg, NATIVE_TRANSFER_SELECTOR, buildSession, getPermissionId } = core;

const SEL = (() => {
  const i = new Interface([
    'function transfer(address,uint256)', 'function approve(address,uint256)',
    'function deposit(uint256)', 'function swapExactETHForTokens(uint256,address[],address,uint256)',
  ]);
  return {
    transfer: i.getFunction('transfer').selector,
    approve: i.getFunction('approve').selector,
    deposit: i.getFunction('deposit').selector,
    swapExactETHForTokens: i.getFunction('swapExactETHForTokens').selector,
  };
})();

const DEFAULTS = Object.freeze({ budgetMultiplier: 10n, maxUses: 50, maxNativeRecipients: 10, usdcDecimals: 6 });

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
 * @param {string[]} [p.recipients]   native scope: allowed ETH recipients (1..10, required)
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
  if (scope === 'native') {
    const recipients = [...new Set((p.recipients || []).map((r) => getAddress(r)))];
    if (recipients.length === 0) throw new Error('native: at least one allowed recipient is required');
    if (recipients.length > DEFAULTS.maxNativeRecipients) throw new Error(`native: at most ${DEFAULTS.maxNativeRecipients} recipients`);
    if (recipients.some((r) => r === acct)) throw new Error('native: the account cannot be a recipient');
    nativeBudget = budget;
    actions = recipients.map((r) => ({ target: r, selector: NATIVE_TRANSFER_SELECTOR, policies: [window] }));
  } else if (scope === 'erc20') {
    const usdc = need('usdcToken');
    const pool = need('aavePool');
    actions = [
      { target: usdc, selector: SEL.transfer, policies: [
        policies.uniAction({ rules: [
          { condition: C.NOT_EQUAL, offset: arg(1), ref: acct },
          { condition: C.LESS_THAN_OR_EQUAL, offset: arg(2), ref: perTx },
        ] }),
        policies.spendingLimits([{ token: usdc, limit: budget }]),
        window,
      ] },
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
    ];
  } else if (scope === 'uniswap') {
    const router = need('uniswapRouter');
    const weth = need('wethToken');
    const usdc = need('usdcToken');
    nativeBudget = budget;
    // swapExactETHForTokens(amountOutMin, address[] path, to, deadline): pin the ABI layout
    // (path offset 0x80, length 2) so the path words checked here are the ones the router reads.
    actions = [{ target: router, selector: SEL.swapExactETHForTokens, policies: [
      policies.uniAction({ valueLimitPerUse: perTx, rules: [
        { condition: C.EQUAL, offset: arg(2), ref: 0x80n },
        { condition: C.EQUAL, offset: arg(3), ref: acct },
        { condition: C.EQUAL, offset: 0x80n, ref: 2n },
        { condition: C.EQUAL, offset: 0xa0n, ref: weth },
        { condition: C.EQUAL, offset: 0xc0n, ref: usdc },
      ] }),
      window,
    ] }];
  } else {
    throw new Error(`unsupported scope: ${scope}`);
  }

  const session = buildSession({
    agent, salt, account: acct, actions,
    // ValueLimit rejects 0, so erc20 sessions rely on UniAction's valueLimitPerUse = 0 on every action instead.
    userOpPolicies: [window, policies.usageLimit(BigInt(maxUses)), ...(nativeBudget > 0n ? [policies.valueLimit(nativeBudget)] : [])],
  });
  return {
    session,
    permissionId: getPermissionId(session),
    summary: { scope, perTx: perTx.toString(), budget: budget.toString(), nativeBudget: nativeBudget.toString(), maxUses, validAfter, validUntil },
  };
}

module.exports = { compileScopeSession, SCOPE_SELECTORS: SEL, SCOPE_DEFAULTS: DEFAULTS };
