// MultiTokenPaymaster (contracts/Erc20Paymaster.sol): pricing maths, validation, postOp fallbacks, admin and funds.
//
// The paymaster is deployed twice: with an EOA standing in for the EntryPoint (so validatePaymasterUserOp and
// postOp can be called directly with arbitrary inputs) and with the real EntryPoint v0.7 (deposit / stake / withdraw).
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, provider, signers, load, deploy, loadEntryPoint, snapshot, revert, increaseTime, now, expectRevert } = require('./helpers.cjs');

const [owner, user, other, fakeEntryPoint, recipient] = signers;
const E18 = 10n ** 18n;
const PRICE_MARKUP = 110n;
const PRICE_DENOMINATOR = 100n;
const pad16 = (v) => ethers.zeroPadValue(ethers.toBeHex(v), 16);

/** Independent re-implementation of the contract's maths (nothing shared with the Solidity). */
function tokenAmount(nativeWei, tokenDecimals, nativePrice, nativeFeedDecimals, tokenPrice, tokenFeedDecimals) {
  return (nativeWei * nativePrice * PRICE_MARKUP * 10n ** BigInt(tokenDecimals) * 10n ** BigInt(tokenFeedDecimals)) /
    (E18 * tokenPrice * PRICE_DENOMINATOR * 10n ** BigInt(nativeFeedDecimals));
}

let art;
let snap;
let env; // { pm, pmAddr, token, nativeFeed, tokenFeed }

test.before(async () => {
  art = {
    pm: load('Erc20Paymaster.sol', 'MultiTokenPaymaster'),
    token: load('mocks/MockToken.sol'),
    decToken: load('mocks/MockDecimalsToken.sol'),
    feed: load('mocks/MockControllableAggregator.sol'),
  };
});
test.beforeEach(async () => {
  snap = await snapshot();
  const nativeFeed = await deploy(art.feed, [2000n * 10n ** 8n, 8]); // ETH = $2000
  const tokenFeed = await deploy(art.feed, [1n * 10n ** 8n, 8]); // token = $1
  const token = await deploy(art.token, ['Mock USD', 'mUSD']);
  const pm = await deploy(art.pm, [owner.address, fakeEntryPoint.address, await nativeFeed.getAddress()]);
  const pmAddr = await pm.getAddress();
  await (await pm.addToken(await token.getAddress(), await tokenFeed.getAddress(), 5n * 10n ** 7n)).wait(); // floor $0.50
  await (await token.transfer(user.address, 1000n * E18)).wait();
  await (await token.connect(user).approve(pmAddr, ethers.MaxUint256)).wait();
  env = { pm, pmAddr, token, nativeFeed, tokenFeed };
});
test.afterEach(async () => { await revert(snap); });

const asEntryPoint = () => env.pm.connect(fakeEntryPoint);
function userOp(sender, tokenAddr) {
  return {
    sender, nonce: 0n, initCode: '0x', callData: '0x', accountGasLimits: ethers.ZeroHash, preVerificationGas: 0n,
    gasFees: ethers.ZeroHash,
    paymasterAndData: ethers.concat([env.pmAddr, pad16(100_000n), pad16(50_000n), tokenAddr]),
    signature: '0x',
  };
}
async function validate(maxCost, sender = user.address, tokenAddr) {
  const t = tokenAddr ?? (await env.token.getAddress());
  const args = [userOp(sender, t), ethers.ZeroHash, maxCost];
  const [context, validationData] = await asEntryPoint().validatePaymasterUserOp.staticCall(...args);
  await (await asEntryPoint().validatePaymasterUserOp(...args)).wait();
  return { context, validationData };
}
const decodeCtx = (ctx) => ethers.AbiCoder.defaultAbiCoder().decode(['address', 'address', 'uint256'], ctx);
async function postOp(mode, context, actualGasCost) {
  const tx = await asEntryPoint().postOp(mode, context, actualGasCost, 0n);
  return tx.wait();
}
const eventsOf = (rc, name) => rc.logs.map((l) => { try { return env.pm.interface.parseLog(l); } catch { return null; } }).filter((e) => e?.name === name);
const MODE_SUCCEEDED = 0;
const MODE_REVERTED = 1; // PostOpMode.opReverted
const MODE_POSTOP_REVERTED = 2;

// ───────────────────────────── construction ─────────────────────────────

test('constructor: rejects zero EntryPoint and zero feed; caches the native feed decimals', async () => {
  await expectRevert(deploy(art.pm, [owner.address, ethers.ZeroAddress, await env.nativeFeed.getAddress()]), 'PM: zero entryPoint');
  await expectRevert(deploy(art.pm, [owner.address, fakeEntryPoint.address, ethers.ZeroAddress]), 'PM: zero feed');
  assert.equal(await env.pm.NATIVE_USD_FEED_DECIMALS(), 8n);
  assert.equal(await env.pm.owner(), owner.address);
  assert.equal(await env.pm.entryPoint(), fakeEntryPoint.address);
});

// ───────────────────────────── validatePaymasterUserOp ─────────────────────────────

test('validate: only the EntryPoint may call it', async () => {
  await expectRevert(env.pm.connect(other).validatePaymasterUserOp(userOp(user.address, await env.token.getAddress()), ethers.ZeroHash, 1n), 'PM: only EntryPoint');
  await expectRevert(env.pm.connect(owner).postOp(MODE_SUCCEEDED, '0x', 0n, 0n), 'PM: only EntryPoint');
});

test('validate: rejects (does not revert) paymasterAndData shorter than 72 bytes', async () => {
  const op = userOp(user.address, await env.token.getAddress());
  op.paymasterAndData = ethers.dataSlice(op.paymasterAndData, 0, 71);
  const [ctx, vd] = await asEntryPoint().validatePaymasterUserOp.staticCall(op, ethers.ZeroHash, 1n);
  assert.equal(ctx, '0x');
  assert.equal(vd, 1n);
});

test('validate: rejects unknown and disabled tokens without moving funds', async () => {
  const stranger = await deploy(art.token, ['Other', 'OTH']);
  let res = await validate(10n ** 15n, user.address, await stranger.getAddress());
  assert.equal(res.validationData, 1n);
  await (await env.pm.setTokenEnabled(await env.token.getAddress(), false)).wait();
  const before = await env.token.balanceOf(user.address);
  res = await validate(10n ** 15n);
  assert.equal(res.validationData, 1n);
  assert.equal(await env.token.balanceOf(user.address), before);
});

test('validate: pre-charges the worst case (max native price, floor token price) and encodes it in the context', async () => {
  const maxCost = 10n ** 15n; // 0.001 ETH
  const expected = tokenAmount(maxCost, 18, 10_000n * 10n ** 8n, 8, 5n * 10n ** 7n, 8); // $10,000 / $0.50 * 1.1
  assert.equal(expected, 22n * E18);
  const before = await env.token.balanceOf(user.address);
  const { context, validationData } = await validate(maxCost);
  assert.equal(validationData, 0n);
  const [sender, tok, pre] = decodeCtx(context);
  assert.equal(sender, user.address);
  assert.equal(tok, await env.token.getAddress());
  assert.equal(pre, expected);
  assert.equal(before - (await env.token.balanceOf(user.address)), expected);
  assert.equal(await env.token.balanceOf(env.pmAddr), expected);
});

test('validate: reverts when the sender has not approved enough tokens', async () => {
  await (await env.token.connect(user).approve(env.pmAddr, 1n)).wait();
  await expectRevert(asEntryPoint().validatePaymasterUserOp(userOp(user.address, await env.token.getAddress()), ethers.ZeroHash, 10n ** 15n));
});

test('validate: oversized maxCost overflows into a revert, never a wrapped (cheap) charge', async () => {
  await expectRevert(asEntryPoint().validatePaymasterUserOp(userOp(user.address, await env.token.getAddress()), ethers.ZeroHash, ethers.MaxUint256));
});

// ───────────────────────────── postOp ─────────────────────────────

test('postOp: refunds the surplus using live prices (actual cost + 10% markup)', async () => {
  const { context } = await validate(10n ** 15n);
  const [, , pre] = decodeCtx(context);
  const actualGas = 4n * 10n ** 14n; // 0.0004 ETH
  const cost = tokenAmount(actualGas, 18, 2000n * 10n ** 8n, 8, 10n ** 8n, 8); // 0.0004 * 2000 * 1.1 = 0.88
  assert.equal(cost, 88n * 10n ** 16n);
  const before = await env.token.balanceOf(user.address);
  const rc = await postOp(MODE_SUCCEEDED, context, actualGas);
  assert.equal((await env.token.balanceOf(user.address)) - before, pre - cost);
  assert.equal(await env.token.balanceOf(env.pmAddr), cost, 'paymaster keeps exactly the actual cost');
  assert.equal(eventsOf(rc, 'PriceFallback').length, 0);
  assert.equal(await env.pm.lastNativeUsdPrice(), 2000n * 10n ** 8n);
  assert.equal(await env.pm.lastTokenUsdPrice(await env.token.getAddress()), 10n ** 8n);
});

test('postOp: a reverted user call is still charged the actual gas (mode opReverted)', async () => {
  const { context } = await validate(10n ** 15n);
  const before = await env.token.balanceOf(user.address);
  await postOp(MODE_REVERTED, context, 4n * 10n ** 14n);
  assert.equal((await env.token.balanceOf(user.address)) - before, 22n * E18 - 88n * 10n ** 16n);
});

test('postOp: mode postOpReverted keeps the pre-charge and does nothing else', async () => {
  const { context } = await validate(10n ** 15n);
  const before = await env.token.balanceOf(user.address);
  const rc = await postOp(MODE_POSTOP_REVERTED, context, 4n * 10n ** 14n);
  assert.equal(await env.token.balanceOf(user.address), before);
  assert.equal(await env.token.balanceOf(env.pmAddr), 22n * E18);
  assert.equal(eventsOf(rc, 'PriceFallback').length, 0);
});

test('postOp: never refunds more than the pre-charge when gas cost exceeds the validated maximum', async () => {
  const { context } = await validate(10n ** 15n);
  const before = await env.token.balanceOf(user.address);
  await postOp(MODE_SUCCEEDED, context, 10n ** 17n); // 100x the validated max
  assert.equal(await env.token.balanceOf(user.address), before, 'no refund, and no extra charge beyond the pre-charge');
  assert.equal(await env.token.balanceOf(env.pmAddr), 22n * E18);
});

/** Each case breaks a different part of a feed answer; postOp must not revert and must keep the pre-charge. */
const BAD_FEEDS = [
  ['stale (2h old)', async (f) => f.set(2000n * 10n ** 8n, (await now()) - 7200, 1, 1)],
  ['timestamp in the future', async (f) => f.set(2000n * 10n ** 8n, (await now()) + 100_000, 1, 1)],
  ['zero price', async (f) => f.set(0, await now(), 1, 1)],
  ['negative price', async (f) => f.set(-5, await now(), 1, 1)],
  ['answeredInRound < roundId', async (f) => f.set(2000n * 10n ** 8n, await now(), 5, 4)],
  ['call reverts', async (f) => f.setReverting(true)],
];
for (const [name, breakFeed] of BAD_FEEDS) {
  for (const which of ['native', 'token']) {
    test(`postOp: ${which} feed ${name}, no cached price -> keeps the pre-charge, PriceFallback(usedCache=false)`, async () => {
      const { context } = await validate(10n ** 15n);
      const before = await env.token.balanceOf(user.address);
      await breakFeed(which === 'native' ? env.nativeFeed : env.tokenFeed);
      const rc = await postOp(MODE_SUCCEEDED, context, 4n * 10n ** 14n);
      const ev = eventsOf(rc, 'PriceFallback');
      assert.equal(ev.length, 1);
      assert.equal(ev[0].args.usedCache, false);
      assert.equal(ev[0].args.charged, 22n * E18);
      assert.equal(await env.token.balanceOf(user.address), before, 'no refund');
      assert.equal(await env.pm.lastNativeUsdPrice(), 0n, 'a bad answer is never cached');
    });
  }
}

test('postOp: broken feed after a good one -> prices the gas from the cached prices (within 1 day) and refunds', async () => {
  const { context: c1 } = await validate(10n ** 15n);
  await postOp(MODE_SUCCEEDED, c1, 4n * 10n ** 14n); // populates the cache at $2000 / $1
  const { context: c2 } = await validate(10n ** 15n);
  await env.nativeFeed.setReverting(true);
  await increaseTime(3600 * 5);
  const before = await env.token.balanceOf(user.address);
  const rc = await postOp(MODE_SUCCEEDED, c2, 4n * 10n ** 14n);
  const ev = eventsOf(rc, 'PriceFallback');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].args.usedCache, true);
  assert.equal(ev[0].args.charged, 88n * 10n ** 16n);
  assert.equal((await env.token.balanceOf(user.address)) - before, 22n * E18 - 88n * 10n ** 16n);
});

test('postOp: cached prices older than 1 day are not trusted -> keeps the pre-charge', async () => {
  const { context: c1 } = await validate(10n ** 15n);
  await postOp(MODE_SUCCEEDED, c1, 4n * 10n ** 14n);
  const { context: c2 } = await validate(10n ** 15n);
  await env.nativeFeed.setReverting(true);
  await increaseTime(86_400 + 60);
  const before = await env.token.balanceOf(user.address);
  const rc = await postOp(MODE_SUCCEEDED, c2, 4n * 10n ** 14n);
  assert.equal(eventsOf(rc, 'PriceFallback')[0].args.usedCache, false);
  assert.equal(await env.token.balanceOf(user.address), before);
});

// ───────────────────────────── getTokenAmount (strict quote) ─────────────────────────────

test('getTokenAmount: quotes with live prices and reverts (strict) on a stale or broken feed', async () => {
  const tok = await env.token.getAddress();
  assert.equal(await env.pm.getTokenAmount(tok, 10n ** 15n), tokenAmount(10n ** 15n, 18, 2000n * 10n ** 8n, 8, 10n ** 8n, 8));
  await env.nativeFeed.set(2000n * 10n ** 8n, (await now()) - 7200, 1, 1);
  await expectRevert(env.pm.getTokenAmount(tok, 1n), 'PM: native price stale');
  await env.nativeFeed.setPrice(2000n * 10n ** 8n);
  await env.tokenFeed.set(0, await now(), 1, 1);
  await expectRevert(env.pm.getTokenAmount(tok, 1n), 'PM: token price non-positive');
  await env.tokenFeed.set(10n ** 8n, await now(), 3, 2);
  await expectRevert(env.pm.getTokenAmount(tok, 1n), 'PM: token round stale');
  await expectRevert(env.pm.getTokenAmount(other.address, 1n), 'PM: token not enabled');
});

test('pricing: tokens with 6, 8, 18 and 24 decimals match the reference maths', async () => {
  for (const dec of [6, 8, 18, 24]) {
    const t = await deploy(art.decToken, [`T${dec}`, `T${dec}`, dec]);
    const feed = await deploy(art.feed, [10n ** 8n, 8]);
    await (await env.pm.addToken(await t.getAddress(), await feed.getAddress(), 10n ** 8n)).wait();
    assert.equal(await env.pm.getTokenAmount(await t.getAddress(), 10n ** 16n), tokenAmount(10n ** 16n, dec, 2000n * 10n ** 8n, 8, 10n ** 8n, 8), `decimals ${dec}`);
  }
});

test('pricing: randomised inputs match the reference maths; charge never exceeds the pre-charge and never undercuts gas value', async () => {
  // Deterministic PRNG so a failure reproduces.
  let seed = 123456789n;
  const rnd = (lo, hi) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n; return lo + (seed % (hi - lo + 1n)); };
  const tok = await env.token.getAddress();
  await (await env.token.mint(user.address, 10n ** 30n)).wait();
  for (let i = 0; i < 40; i++) {
    const nativePrice = rnd(100n * 10n ** 8n, 9_000n * 10n ** 8n); // $100..$9000 (<= default ceiling $10k)
    const tokenPrice = rnd(10n ** 7n, 100n * 10n ** 8n); // $0.10..$100
    await (await env.pm.setMinTokenPriceUsd(tok, tokenPrice)).wait(); // floor == live price: tightest legal config
    await env.nativeFeed.setPrice(nativePrice);
    await env.tokenFeed.setPrice(tokenPrice);
    const maxCost = rnd(10n ** 12n, 10n ** 17n);
    const gas = rnd(1n, maxCost);
    const { context } = await validate(maxCost);
    const [, , pre] = decodeCtx(context);
    assert.equal(pre, tokenAmount(maxCost, 18, 10_000n * 10n ** 8n, 8, tokenPrice, 8), `pre-charge #${i}`);
    const before = await env.token.balanceOf(user.address);
    await postOp(MODE_SUCCEEDED, context, gas);
    const charged = pre - ((await env.token.balanceOf(user.address)) - before);
    assert.equal(charged, tokenAmount(gas, 18, nativePrice, 8, tokenPrice, 8), `charge #${i}`);
    assert.ok(charged <= pre, `charge <= pre-charge #${i}`);
    // Solvency: USD value of tokens received >= USD value of gas spent (both 8-dec prices, 18-dec amounts); allow 1 wei rounding.
    assert.ok((charged + 1n) * tokenPrice >= gas * nativePrice, `solvent #${i}`);
  }
});

// ───────────────────────────── owner administration ─────────────────────────────

test('admin: every owner function rejects non-owners', async () => {
  const tok = await env.token.getAddress();
  const feed = await env.tokenFeed.getAddress();
  const as = env.pm.connect(other);
  const calls = [
    () => as.addToken(tok, feed, 1n), () => as.setTokenEnabled(tok, false), () => as.updateTokenFeed(tok, feed),
    () => as.setNativeUsdFeed(feed), () => as.setMaxNativePriceUsd(1n), () => as.setMinTokenPriceUsd(tok, 1n),
    () => as.deposit({ value: 1n }), () => as.addStake(1, { value: 1n }), () => as.unlockStake(),
    () => as.withdrawStake(other.address), () => as.withdrawTo(other.address, 1n), () => as.withdrawToken(tok, other.address, 1n),
    () => as.transferOwnership(other.address), () => as.renounceOwnership(),
  ];
  for (const c of calls) await expectRevert(c(), 'OwnableUnauthorizedAccount');
});

test('admin: input validation on token and feed configuration', async () => {
  const tok = await env.token.getAddress();
  const feed = await env.tokenFeed.getAddress();
  const fresh = await deploy(art.token, ['N', 'N']);
  await expectRevert(env.pm.addToken(ethers.ZeroAddress, feed, 1n), 'PM: zero token');
  await expectRevert(env.pm.addToken(await fresh.getAddress(), ethers.ZeroAddress, 1n), 'PM: zero feed');
  await expectRevert(env.pm.addToken(await fresh.getAddress(), feed, 0n), 'PM: zero min price');
  await expectRevert(env.pm.addToken(tok, feed, 1n), 'PM: already added');
  await expectRevert(env.pm.setTokenEnabled(await fresh.getAddress(), true), 'PM: unknown token');
  await expectRevert(env.pm.updateTokenFeed(await fresh.getAddress(), feed), 'PM: unknown token');
  await expectRevert(env.pm.updateTokenFeed(tok, ethers.ZeroAddress), 'PM: zero feed');
  await expectRevert(env.pm.setMinTokenPriceUsd(tok, 0n), 'PM: zero price');
  await expectRevert(env.pm.setMaxNativePriceUsd(0n), 'PM: zero price');
  const wrongDecimals = await deploy(art.feed, [2000n * 10n ** 18n, 18]);
  await expectRevert(env.pm.setNativeUsdFeed(await wrongDecimals.getAddress()), 'PM: feed decimals mismatch');
  await expectRevert(env.pm.setNativeUsdFeed(ethers.ZeroAddress), 'PM: zero feed');
});

test('admin: updateTokenFeed re-reads feed decimals; setNativeUsdFeed swaps the feed; owner can raise the native ceiling', async () => {
  const tok = await env.token.getAddress();
  const feed18 = await deploy(art.feed, [10n ** 18n, 18]);
  await (await env.pm.updateTokenFeed(tok, await feed18.getAddress())).wait();
  assert.equal((await env.pm.tokenConfigs(tok)).feedDecimals, 18n);
  assert.equal(await env.pm.getTokenAmount(tok, 10n ** 15n), tokenAmount(10n ** 15n, 18, 2000n * 10n ** 8n, 8, 10n ** 18n, 18));
  const newNative = await deploy(art.feed, [4000n * 10n ** 8n, 8]);
  await (await env.pm.setNativeUsdFeed(await newNative.getAddress())).wait();
  assert.equal(await env.pm.nativeUsdFeed(), await newNative.getAddress());
  await (await env.pm.setMaxNativePriceUsd(20_000n * 10n ** 8n)).wait();
  assert.equal(await env.pm.maxNativePriceUsd(), 20_000n * 10n ** 8n);
});

test('admin: tokens can be paused and re-enabled', async () => {
  const tok = await env.token.getAddress();
  assert.equal(await env.pm.supportedTokenCount(), 1n);
  await (await env.pm.setTokenEnabled(tok, false)).wait();
  assert.equal((await env.pm.tokenConfigs(tok)).enabled, false);
  await (await env.pm.setTokenEnabled(tok, true)).wait();
  assert.equal((await env.pm.tokenConfigs(tok)).enabled, true);
});

test('a paused token cannot be added again (no duplicate in supportedTokens); re-enable with setTokenEnabled', async () => {
  const tok = await env.token.getAddress();
  await (await env.pm.setTokenEnabled(tok, false)).wait();
  await expectRevert(env.pm.addToken(tok, await env.tokenFeed.getAddress(), 1n), 'PM: already added');
  assert.equal(await env.pm.supportedTokenCount(), 1n);
  await (await env.pm.setTokenEnabled(tok, true)).wait();
  assert.equal((await env.pm.tokenConfigs(tok)).enabled, true);
});

test('a 0-decimals token can be paused, re-fed and re-priced like any other token', async () => {
  const t = await deploy(art.decToken, ['Zero', 'Z0', 0]);
  const tokAddr = await t.getAddress();
  const feed = await env.tokenFeed.getAddress();
  await (await env.pm.addToken(tokAddr, feed, 1n)).wait();
  await (await env.pm.setTokenEnabled(tokAddr, false)).wait();
  assert.equal((await env.pm.tokenConfigs(tokAddr)).enabled, false);
  await (await env.pm.updateTokenFeed(tokAddr, feed)).wait();
  await (await env.pm.setMinTokenPriceUsd(tokAddr, 2n)).wait();
  assert.equal((await env.pm.tokenConfigs(tokAddr)).minTokenPriceUsd, 2n);
  await expectRevert(env.pm.addToken(tokAddr, feed, 1n), 'PM: already added');
});

test('operations on a never-added token still report "unknown token"', async () => {
  const stranger = ethers.Wallet.createRandom().address;
  await expectRevert(env.pm.setTokenEnabled(stranger, false), 'PM: unknown token');
  await expectRevert(env.pm.updateTokenFeed(stranger, await env.tokenFeed.getAddress()), 'PM: unknown token');
  await expectRevert(env.pm.setMinTokenPriceUsd(stranger, 1n), 'PM: unknown token');
});

// ───────────────────────────── funds ─────────────────────────────

test('withdrawToken: owner sweeps collected fees; zero recipient and over-withdrawal rejected', async () => {
  const { context } = await validate(10n ** 15n);
  await postOp(MODE_SUCCEEDED, context, 4n * 10n ** 14n);
  const held = await env.token.balanceOf(env.pmAddr);
  assert.ok(held > 0n);
  await expectRevert(env.pm.withdrawToken(await env.token.getAddress(), ethers.ZeroAddress, held), 'PM: zero to');
  await expectRevert(env.pm.withdrawToken(await env.token.getAddress(), recipient.address, held + 1n));
  const rc = await (await env.pm.withdrawToken(await env.token.getAddress(), recipient.address, held)).wait();
  assert.equal(await env.token.balanceOf(recipient.address), held);
  assert.equal(await env.token.balanceOf(env.pmAddr), 0n);
  assert.equal(eventsOf(rc, 'TokensWithdrawn').length, 1);
});

test('EntryPoint funds (real EntryPoint v0.7): deposit, withdrawTo, stake lifecycle, ownership transfer', async () => {
  const ep = await deploy(loadEntryPoint());
  const pm = await deploy(art.pm, [owner.address, await ep.getAddress(), await env.nativeFeed.getAddress()]);
  await (await pm.deposit({ value: ethers.parseEther('1') })).wait();
  assert.equal(await pm.getDeposit(), ethers.parseEther('1'));
  const before = await provider.getBalance(recipient.address);
  await (await pm.withdrawTo(recipient.address, ethers.parseEther('0.4'))).wait();
  assert.equal(await pm.getDeposit(), ethers.parseEther('0.6'));
  assert.equal((await provider.getBalance(recipient.address)) - before, ethers.parseEther('0.4'));
  await expectRevert(pm.withdrawTo(recipient.address, ethers.parseEther('5')));

  await (await pm.addStake(86_400, { value: ethers.parseEther('0.1') })).wait();
  const info = await ep.getDepositInfo(await pm.getAddress());
  assert.equal(info.staked, true);
  assert.equal(info.stake, ethers.parseEther('0.1'));
  await expectRevert(pm.withdrawStake(recipient.address)); // not unlocked yet
  await (await pm.unlockStake()).wait();
  await expectRevert(pm.withdrawStake(recipient.address)); // delay not elapsed
  await increaseTime(86_401);
  const bal = await provider.getBalance(recipient.address);
  await (await pm.withdrawStake(recipient.address)).wait();
  assert.equal((await provider.getBalance(recipient.address)) - bal, ethers.parseEther('0.1'));

  await (await pm.transferOwnership(other.address)).wait();
  assert.equal(await pm.owner(), other.address);
  await expectRevert(pm.deposit({ value: 1n }), 'OwnableUnauthorizedAccount');
});

test('receive(): accepts plain ETH transfers (not credited to the EntryPoint deposit)', async () => {
  await (await owner.sendTransaction({ to: env.pmAddr, value: 123n })).wait();
  assert.equal(await provider.getBalance(env.pmAddr), 123n);
});
