// simulateExecution against a real Nexus 1.3.3 account on a local Hardhat chain (see packages/smart-sessions/test).
// Uses eth_simulateV1 when the node has it, otherwise the eth_call fallback (revert detection only).
const path = require('path');
const { ethers, ss, provider, funder, setup, expect, newAccount, summary, load, ART, deploy } = require('../../packages/smart-sessions/test/harness.cjs');
const { describeIntent, simulateExecution } = require('../agentPipeline');
const { encodeERC7579Single, encodeERC20Transfer } = require('../userOpBuilder');

(async () => {
  const { factory } = await setup();
  const usdcArt = load(path.join(ART, 'defi/uniswap/MockUSDC.sol/MockUSDC.json'));
  const usdcAddr = await deploy(usdcArt);
  const usdc = new ethers.Contract(usdcAddr, usdcArt.abi, funder);
  const owner = ethers.Wallet.createRandom();
  const account = await newAccount(factory, owner, '1');
  await (await usdc.mint(account, 100_000000n)).wait();
  const alice = '0x000000000000000000000000000000000000A11C';
  const EP = ss.ADDRESSES.ENTRY_POINT_V07;
  const run = async (amount) => {
    const callData = encodeERC7579Single(usdcAddr, 0n, encodeERC20Transfer(alice, amount));
    const intent = describeIntent('erc20_transfer', callData, { account });
    return simulateExecution({ provider, account, callData, entryPoint: EP, expected: intent.expected });
  };
  const ok = await run(10_000000n);
  console.log(`  simulation mode: ${ok.mode}`);
  expect('simulate: 10 USDC transfer does not revert', { ok: !ok.reverted, why: ok.mode }, true);
  if (ok.mode === 'simulateV1') expect('simulate: balance changes verified', { ok: ok.verified, why: JSON.stringify(ok.mismatches) }, true);
  const tooMuch = await run(1_000_000000n);
  expect('simulate: more than the balance is refused before signing', { ok: tooMuch.reverted, why: tooMuch.reason }, true);
  // Bypass the precheck: a transfer the token itself rejects (to the zero address) must surface as a revert.
  const zero = encodeERC7579Single(usdcAddr, 0n, encodeERC20Transfer(ethers.ZeroAddress, 1n));
  const z = await simulateExecution({ provider, account, callData: zero, entryPoint: EP, expected: [] });
  expect('simulate: token revert detected', { ok: z.reverted, why: z.reason ?? z.mode }, true);
  expect('simulate: nothing moved on-chain', { ok: (await usdc.balanceOf(alice)) === 0n, why: 'state unchanged' }, true);
  summary();
})().catch((e) => { console.error(e); process.exit(2); });
