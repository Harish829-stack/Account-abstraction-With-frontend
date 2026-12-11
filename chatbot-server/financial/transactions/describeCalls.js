'use strict';
/**
 * What a proposal's calls actually do, decoded on the server. The summary a user confirms is built from this, never
 * from text a client or the model supplied, so the screen and the transaction cannot disagree.
 */
const { ethers } = require('ethers');

const ERC20 = new ethers.Interface(['function transfer(address,uint256)', 'function approve(address,uint256)']);
const DEPOSIT = new ethers.Interface(['function deposit(uint256)']);
const SWAP = new ethers.Interface(['function swapExactETHForTokens(uint256,address[],address,uint256)']);
const SWAP_V3 = new ethers.Interface(['function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96))']);

const same = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();
const selectorOf = (data) => String(data || '0x').slice(0, 10).toLowerCase();
const fmt = (v, d) => { const t = ethers.formatUnits(v, d); return t.endsWith('.0') ? t.slice(0, -2) : t; };
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });

/**
 * @param {{ usdcAddress?: string, wethAddress?: string, aavePoolAddress?: string, uniswapRouterAddress?: string, name?: string }} chain
 * @param {{ target: string, value: string|bigint, callData: string }[]} calls
 * @param {string} account smart account the proposal is for
 * @returns {{ action: string, displayedSummary: object }}
 */
function describeCalls(chain, calls, account) {
  const c = calls.map((x) => ({ target: ethers.getAddress(x.target), value: BigInt(x.value ?? 0), data: String(x.callData ?? '0x') }));
  // Aave supply: approve(pool, x) on USDC followed by deposit(x) on the pool.
  if (c.length === 2 && c.every((x) => x.value === 0n) && same(c[0].target, chain.usdcAddress) && same(c[1].target, chain.aavePoolAddress)
    && selectorOf(c[0].data) === ERC20.getFunction('approve').selector && selectorOf(c[1].data) === DEPOSIT.getFunction('deposit').selector) {
    const [spender, approved] = ERC20.decodeFunctionData('approve', c[0].data);
    const [amount] = DEPOSIT.decodeFunctionData('deposit', c[1].data);
    if (!same(spender, chain.aavePoolAddress) || approved !== amount || amount <= 0n) throw invalid('Aave supply calls must approve and deposit the same amount to the pool');
    return { action: 'AAVE_SUPPLY', displayedSummary: { inputAsset: 'USDC', inputAmount: fmt(amount, 6), protocol: 'Aave V3', description: `Supply ${fmt(amount, 6)} USDC to Aave V3${chain.name ? ` on ${chain.name}` : ''}` } };
  }
  if (c.length !== 1) throw invalid('Unrecognised call batch: proposals support Aave supply, one USDC or ETH transfer, or one ETH→USDC swap');
  const [x] = c;
  if (same(x.target, chain.usdcAddress) && x.value === 0n && selectorOf(x.data) === ERC20.getFunction('transfer').selector) {
    const [to, amount] = ERC20.decodeFunctionData('transfer', x.data);
    if (same(to, account) || amount <= 0n) throw invalid('Transfer must move a positive amount to another address');
    return { action: 'ERC20_TRANSFER', displayedSummary: { inputAsset: 'USDC', inputAmount: fmt(amount, 6), recipient: ethers.getAddress(to), description: `Send ${fmt(amount, 6)} USDC to ${ethers.getAddress(to)}` } };
  }
  if (x.data === '0x' && x.value > 0n && !same(x.target, account)) {
    return { action: 'ETH_TRANSFER', displayedSummary: { inputAsset: 'ETH', inputAmount: fmt(x.value, 18), recipient: x.target, description: `Send ${fmt(x.value, 18)} ETH to ${x.target}` } };
  }
  if (chain.uniswapRouterAddress && same(x.target, chain.uniswapRouterAddress) && x.value > 0n) {
    let minOut; let to; let tokenOut;
    if (selectorOf(x.data) === SWAP.getFunction('swapExactETHForTokens').selector) {
      const [m, path, recipient] = SWAP.decodeFunctionData('swapExactETHForTokens', x.data);
      if (path.length !== 2 || !same(path[0], chain.wethAddress)) throw invalid('Swap path must be WETH → USDC');
      [minOut, to, tokenOut] = [m, recipient, path[1]];
    } else if (selectorOf(x.data) === SWAP_V3.getFunction('exactInputSingle').selector) {
      const [p] = SWAP_V3.decodeFunctionData('exactInputSingle', x.data);
      if (!same(p.tokenIn, chain.wethAddress) || p.amountIn !== x.value) throw invalid('Swap must spend exactly the ETH sent');
      [minOut, to, tokenOut] = [p.amountOutMinimum, p.recipient, p.tokenOut];
    } else throw invalid('Unrecognised swap call');
    if (!same(tokenOut, chain.usdcAddress) || !same(to, account) || minOut <= 0n) throw invalid('Swap must send USDC back to the account with a minimum output');
    return { action: 'UNISWAP_SWAP', displayedSummary: { inputAsset: 'ETH', inputAmount: fmt(x.value, 18), minimumOutput: `${fmt(minOut, 6)} USDC`, description: `Swap ${fmt(x.value, 18)} ETH for at least ${fmt(minOut, 6)} USDC` } };
  }
  throw invalid('Unrecognised call: proposals support Aave supply, one USDC or ETH transfer, or one ETH→USDC swap');
}

module.exports = { describeCalls };
