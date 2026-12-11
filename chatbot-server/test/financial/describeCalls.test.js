'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { describeCalls } = require('../../financial/transactions/describeCalls');

const chain = {
  name: 'Testnet',
  usdcAddress: '0x0000000000000000000000000000000000005dc0',
  wethAddress: '0x00000000000000000000000000000000000000e7',
  aavePoolAddress: '0x0000000000000000000000000000000000000a4e',
  uniswapRouterAddress: '0x00000000000000000000000000000000000000ab',
};
const ACCOUNT = '0x00000000000000000000000000000000000acc01';
const ALICE = '0x000000000000000000000000000000000000a11c';
const erc20 = new ethers.Interface(['function transfer(address,uint256)', 'function approve(address,uint256)']);
const dep = new ethers.Interface(['function deposit(uint256)']);
const swap = new ethers.Interface(['function swapExactETHForTokens(uint256,address[],address,uint256)']);

test('summaries are decoded from the calls', () => {
  const aave = describeCalls(chain, [
    { target: chain.usdcAddress, value: '0', callData: erc20.encodeFunctionData('approve', [chain.aavePoolAddress, 5_000000n]) },
    { target: chain.aavePoolAddress, value: '0', callData: dep.encodeFunctionData('deposit', [5_000000n]) }], ACCOUNT);
  assert.equal(aave.action, 'AAVE_SUPPLY');
  assert.equal(aave.displayedSummary.description, 'Supply 5 USDC to Aave V3 on Testnet');
  const t = describeCalls(chain, [{ target: chain.usdcAddress, value: '0', callData: erc20.encodeFunctionData('transfer', [ALICE, 1_500000n]) }], ACCOUNT);
  assert.deepEqual([t.action, t.displayedSummary.inputAmount, t.displayedSummary.recipient], ['ERC20_TRANSFER', '1.5', ethers.getAddress(ALICE)]);
  const e = describeCalls(chain, [{ target: ALICE, value: String(10n ** 15n), callData: '0x' }], ACCOUNT);
  assert.equal(e.displayedSummary.description, `Send 0.001 ETH to ${ethers.getAddress(ALICE)}`);
  const s = describeCalls(chain, [{ target: chain.uniswapRouterAddress, value: String(10n ** 15n), callData: swap.encodeFunctionData('swapExactETHForTokens', [2_000000n, [chain.wethAddress, chain.usdcAddress], ACCOUNT, 9_999_999_999n]) }], ACCOUNT);
  assert.equal(s.displayedSummary.minimumOutput, '2 USDC');
});

test('calls that do not match a known safe shape are refused', () => {
  const bad = (calls) => assert.throws(() => describeCalls(chain, calls, ACCOUNT), (e) => e.statusCode === 400);
  bad([{ target: chain.usdcAddress, value: '0', callData: erc20.encodeFunctionData('approve', [ALICE, 1n]) }]);
  bad([{ target: chain.usdcAddress, value: '0', callData: erc20.encodeFunctionData('approve', [chain.aavePoolAddress, 9n]) },
    { target: chain.aavePoolAddress, value: '0', callData: dep.encodeFunctionData('deposit', [5n]) }]);
  bad([{ target: chain.usdcAddress, value: '0', callData: erc20.encodeFunctionData('transfer', [ACCOUNT, 1n]) }]);
  bad([{ target: chain.uniswapRouterAddress, value: '1', callData: swap.encodeFunctionData('swapExactETHForTokens', [0n, [chain.wethAddress, chain.usdcAddress], ACCOUNT, 1n]) }]);
  bad([{ target: chain.uniswapRouterAddress, value: '1', callData: swap.encodeFunctionData('swapExactETHForTokens', [1n, [chain.wethAddress, chain.usdcAddress], ALICE, 1n]) }]);
  bad([{ target: '0x00000000000000000000000000000000000000cc', value: '0', callData: '0xdeadbeef' }]);
});
