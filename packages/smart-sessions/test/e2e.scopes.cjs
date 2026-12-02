// Local end-to-end test of compileScopeSession() for the app's three agent scopes, against the
// project's Nexus + the project's own DeFi mocks (MockUSDC, MockUniswapRouter, AaveYieldPool).
// Run like e2e.local.cjs (hardhat node on :8545, compiled artifacts).
const path = require('path');
const { ethers, ss, provider, funder, setup, sendOp, expect, ownerSigner, agentSigner, newAccount, summary, load, ART, deploy } = require('./harness.cjs');

(async () => {
  const { factory } = await setup();
  const usdcArt = load(path.join(ART, 'defi/uniswap/MockUSDC.sol/MockUSDC.json'));
  const usdcAddr = await deploy(usdcArt);
  const usdc = new ethers.Contract(usdcAddr, usdcArt.abi, funder);
  const feed = await deploy(load(path.join(ART, 'defi/uniswap/CustomPriceFeed.sol/CustomPriceFeed.json')), [3000n * 10n ** 8n]);
  const router = await deploy(load(path.join(ART, 'defi/uniswap/MockUniswapRouter.sol/MockUniswapRouter.json')), [feed, usdcAddr]);
  const pool = await deploy(load(path.join(ART, 'defi/aave/AaveYieldPool.sol/AaveYieldPool.json')), [usdcAddr, 500n, await funder.getAddress()]);
  const weth = '0x00000000000000000000000000000000000000E7';
  const contracts = { usdcToken: usdcAddr, aavePool: pool, uniswapRouter: router, wethToken: weth };
  const K = ss.smartSessionsNonceKey();
  const now = (await provider.getBlock('latest')).timestamp;
  const iface = new ethers.Interface(['function transfer(address,uint256)', 'function approve(address,uint256)', 'function deposit(uint256)', 'function swapExactETHForTokens(uint256,address[],address,uint256)']);
  const enable = async (owner, account, compiled) => sendOp(account, 0n, [ss.installSmartSessionsCall(account), ss.enableSessionsCall([compiled.session])], ownerSigner(owner));

  // ---------- native ----------
  {
    const owner = ethers.Wallet.createRandom(); const agent = ethers.Wallet.createRandom();
    const account = await newAccount(factory, owner);
    const alice = '0x000000000000000000000000000000000000A11C', bob = '0x0000000000000000000000000000000000000B0B';
    const c = ss.compileScopeSession({ scope: 'native', account, agent: agent.address, salt: ss.randomSalt(), maxAmount: '0.01', budget: '0.025', maxUses: 5, validUntil: now + 3600, recipients: [alice, bob], contracts });
    const s = agentSigner(agent, c.permissionId);
    expect('native: owner enables', await enable(owner, account, c), true);
    expect('native: 0.01 → alice', await sendOp(account, K, [{ to: alice, value: ethers.parseEther('0.01') }], s), true);
    expect('native: batch 0.005 alice + 0.005 bob', await sendOp(account, K, [{ to: alice, value: ethers.parseEther('0.005') }, { to: bob, value: ethers.parseEther('0.005') }], s), true);
    expect('[deny] native: 0.01 more (budget 0.025)', await sendOp(account, K, [{ to: bob, value: ethers.parseEther('0.01') }], s), false);
    expect('[deny] native: to non-listed address', await sendOp(account, K, [{ to: '0x000000000000000000000000000000000000dEaD', value: 1n }], s), false);
    expect('[deny] native: token transfer not in scope', await sendOp(account, K, [{ to: usdcAddr, data: iface.encodeFunctionData('transfer', [alice, 1n]) }], s), false);
  }

  // ---------- erc20 ----------
  {
    const owner = ethers.Wallet.createRandom(); const agent = ethers.Wallet.createRandom();
    const account = await newAccount(factory, owner);
    await (await usdc.mint(account, 1_000_000_000n)).wait();
    const to = '0x000000000000000000000000000000000000A11C';
    const c = ss.compileScopeSession({ scope: 'erc20', account, agent: agent.address, salt: ss.randomSalt(), maxAmount: '50', budget: '120', validUntil: now + 3600, recipients: [to], contracts });
    const s = agentSigner(agent, c.permissionId);
    const xfer = (r, a) => ({ to: usdcAddr, data: iface.encodeFunctionData('transfer', [r, a]) });
    expect('erc20: owner enables', await enable(owner, account, c), true);
    expect('erc20: transfer 50 USDC', await sendOp(account, K, [xfer(to, 50_000000n)], s), true);
    expect('[deny] erc20: transfer 51 (per-tx 50)', await sendOp(account, K, [xfer(to, 51_000000n)], s), false);
    expect('erc20: aave approve+deposit 40', await sendOp(account, K, [{ to: usdcAddr, data: iface.encodeFunctionData('approve', [pool, 40_000000n]) }, { to: pool, data: iface.encodeFunctionData('deposit', [40_000000n]) }], s), true);
    expect('[deny] erc20: approve someone else', await sendOp(account, K, [{ to: usdcAddr, data: iface.encodeFunctionData('approve', [to, 1n]) }], s), false);
    expect('erc20: transfer 50 more (100 of 120)', await sendOp(account, K, [xfer(to, 50_000000n)], s), true);
    expect('[deny] erc20: transfer 30 more (cumulative 130 > 120)', await sendOp(account, K, [xfer(to, 30_000000n)], s), false);
    expect('[deny] erc20: ETH attached to an allowed call', await sendOp(account, K, [{ ...xfer(to, 1n), value: 1n }], s), false);
    expect('[deny] erc20: ETH to any address', await sendOp(account, K, [{ to, value: 1n }], s), false);
    expect('[deny] erc20: transfer to a recipient that was not granted', await sendOp(account, K, [xfer('0x000000000000000000000000000000000000dEaD', 1n)], s), false);
  }

  // ---------- erc20 with several recipients (RecipientAllowlistPolicy) ----------
  {
    const owner = ethers.Wallet.createRandom(); const agent = ethers.Wallet.createRandom();
    const account = await newAccount(factory, owner);
    await (await usdc.mint(account, 1_000_000_000n)).wait();
    const alice = '0x000000000000000000000000000000000000A11C', bob = '0x0000000000000000000000000000000000000B0B', eve = '0x000000000000000000000000000000000000dEaD';
    const c = ss.compileScopeSession({ scope: 'erc20', account, agent: agent.address, salt: ss.randomSalt(), maxAmount: '50', budget: '120', validUntil: now + 3600, recipients: [alice, bob], contracts });
    expect('erc20 multi: compile uses the project policy', { ok: c.summary.requiresProjectPolicy && c.session.actions[0].actionPolicies.some((p) => p.policy === ss.ADDRESSES.RECIPIENT_ALLOWLIST_POLICY), why: 'policy attached' }, true);
    const s = agentSigner(agent, c.permissionId);
    const xfer = (r, a) => ({ to: usdcAddr, data: iface.encodeFunctionData('transfer', [r, a]) });
    expect('erc20 multi: owner enables', await enable(owner, account, c), true);
    expect('erc20 multi: 10 USDC → alice', await sendOp(account, K, [xfer(alice, 10_000000n)], s), true);
    expect('erc20 multi: 10 USDC → bob', await sendOp(account, K, [xfer(bob, 10_000000n)], s), true);
    expect('erc20 multi: batch alice + bob', await sendOp(account, K, [xfer(alice, 1_000000n), xfer(bob, 1_000000n)], s), true);
    expect('[deny] erc20 multi: → eve (not granted)', await sendOp(account, K, [xfer(eve, 1n)], s), false);
    expect('[deny] erc20 multi: batch alice + eve', await sendOp(account, K, [xfer(alice, 1n), xfer(eve, 1n)], s), false);
    expect('[deny] erc20 multi: 51 → alice (per-tx 50)', await sendOp(account, K, [xfer(alice, 51_000000n)], s), false);
    // Same recipient with dirty upper bits in the address word: must not pass as alice.
    const dirty = xfer(alice, 1n).data.replace(/^(0x[0-9a-f]{8})000000000000000000000000/, '$1ff0000000000000000000000');
    expect('[deny] erc20 multi: dirty address word', await sendOp(account, K, [{ to: usdcAddr, data: dirty }], s), false);
    expect(`erc20 multi: balances alice ${await usdc.balanceOf(alice)} bob ${await usdc.balanceOf(bob)} eve ${await usdc.balanceOf(eve)}`,
      { ok: (await usdc.balanceOf(eve)) === 0n, why: 'eve got nothing' }, true);
  }

  // ---------- erc20 with no recipients: Aave only ----------
  {
    const owner = ethers.Wallet.createRandom(); const agent = ethers.Wallet.createRandom();
    const account = await newAccount(factory, owner);
    await (await usdc.mint(account, 1_000_000_000n)).wait();
    const c = ss.compileScopeSession({ scope: 'erc20', account, agent: agent.address, salt: ss.randomSalt(), maxAmount: '50', validUntil: now + 3600, contracts });
    const s = agentSigner(agent, c.permissionId);
    expect('erc20 aave-only: owner enables', await enable(owner, account, c), true);
    expect('[deny] erc20 aave-only: any transfer', await sendOp(account, K, [{ to: usdcAddr, data: iface.encodeFunctionData('transfer', ['0x000000000000000000000000000000000000A11C', 1n]) }], s), false);
    expect('erc20 aave-only: approve+deposit 10', await sendOp(account, K, [{ to: usdcAddr, data: iface.encodeFunctionData('approve', [pool, 10_000000n]) }, { to: pool, data: iface.encodeFunctionData('deposit', [10_000000n]) }], s), true);
  }

  // ---------- uniswap ----------
  {
    const owner = ethers.Wallet.createRandom(); const agent = ethers.Wallet.createRandom();
    const account = await newAccount(factory, owner);
    const c = ss.compileScopeSession({ scope: 'uniswap', account, agent: agent.address, salt: ss.randomSalt(), maxAmount: '0.01', budget: '0.015', validUntil: now + 3600, contracts });
    const s = agentSigner(agent, c.permissionId);
    const deadline = BigInt(now + 3000);
    const swap = (value, pathArr, to) => ({ to: router, value, data: iface.encodeFunctionData('swapExactETHForTokens', [0n, pathArr, to, deadline]) });
    expect('uniswap: owner enables', await enable(owner, account, c), true);
    expect('uniswap: swap 0.01 ETH → USDC to self', await sendOp(account, K, [swap(ethers.parseEther('0.01'), [weth, usdcAddr], account)], s), true);
    expect(`uniswap: account got USDC (${await usdc.balanceOf(account)})`, { ok: (await usdc.balanceOf(account)) > 0n, why: 'balance' }, true);
    expect('[deny] uniswap: output to someone else', await sendOp(account, K, [swap(ethers.parseEther('0.001'), [weth, usdcAddr], '0x000000000000000000000000000000000000dEaD')], s), false);
    expect('[deny] uniswap: 0.02 ETH (per-swap 0.01)', await sendOp(account, K, [swap(ethers.parseEther('0.02'), [weth, usdcAddr], account)], s), false);
    expect('[deny] uniswap: 3-hop path', await sendOp(account, K, [swap(ethers.parseEther('0.001'), [weth, usdcAddr, weth], account)], s), false);
    // non-standard ABI encoding: path offset moved, decoy words at 0xa0/0xc0
    const std = swap(ethers.parseEther('0.001'), [usdcAddr, weth], account).data;
    const words = std.slice(10).match(/.{64}/g);
    const forged = '0x' + std.slice(2, 10) + [words[0], (0xe0).toString(16).padStart(64, '0'), words[2], words[3], words[4],
      weth.slice(2).toLowerCase().padStart(64, '0'), usdcAddr.slice(2).toLowerCase().padStart(64, '0'), words[4], words[5], words[6]].join('');
    expect('[deny] uniswap: forged path offset (layout pin)', await sendOp(account, K, [{ to: router, value: ethers.parseEther('0.001'), data: forged }], s), false);
    expect('uniswap: 0.005 more (0.015 budget)', await sendOp(account, K, [swap(ethers.parseEther('0.005'), [weth, usdcAddr], account)], s), true);
    expect('[deny] uniswap: 0.001 more (cumulative ETH budget)', await sendOp(account, K, [swap(ethers.parseEther('0.001'), [weth, usdcAddr], account)], s), false);
  }

  // ---------- compiler guards ----------
  const base = { account: '0x1111111111111111111111111111111111111111', agent: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', salt: ss.randomSalt(), validUntil: now + 60, contracts };
  for (const [n, p] of [['native without recipients', { ...base, scope: 'native', maxAmount: '1' }], ['native to the account itself', { ...base, scope: 'native', maxAmount: '1', recipients: [base.account] }], ['erc20 to the account itself', { ...base, scope: 'erc20', maxAmount: '1', recipients: [base.account] }], ['erc20 duplicate recipients', { ...base, scope: 'erc20', maxAmount: '1', recipients: ['0x000000000000000000000000000000000000A11C', '0x000000000000000000000000000000000000a11c'] }], ['erc20 zero recipient', { ...base, scope: 'erc20', maxAmount: '1', recipients: ['0x0000000000000000000000000000000000000000'] }], ['budget < maxAmount', { ...base, scope: 'erc20', maxAmount: '10', budget: '5' }], ['unknown scope', { ...base, scope: 'nft', maxAmount: '1' }], ['missing chain contract', { ...base, scope: 'uniswap', maxAmount: '1', contracts: {} }]]) {
    let threw = false; try { ss.compileScopeSession(p); } catch { threw = true; }
    expect(`compile rejects ${n}`, { ok: threw, why: threw ? 'threw' : 'accepted' }, true);
  }
  summary();
})().catch((e) => { console.error(e); process.exit(2); });
