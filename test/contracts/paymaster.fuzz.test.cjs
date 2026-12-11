// Seeded property / invariant tests for MultiTokenPaymaster (no Foundry needed: the Solidity is exercised through the
// same Hardhat node as the unit tests, against an independent JS model). Every run prints its seed; reproduce a failure
// with FUZZ_SEED=<seed> and widen the search with FUZZ_RUNS=<n>.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, signers, load, deploy, snapshot, revert, increaseTime, now } = require('./helpers.cjs');

const [owner, user, , fakeEntryPoint] = signers;
const SEED = Number(process.env.FUZZ_SEED ?? (Date.now() % 2 ** 31));
const RUNS = Number(process.env.FUZZ_RUNS ?? 16);
console.log(`# paymaster fuzz seed=${SEED} runs=${RUNS}`);

function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const big = (r, lo, hi) => BigInt(lo) + BigInt(Math.floor(r() * Number(hi - lo + 1n)));
const pad16 = (v) => ethers.zeroPadValue(ethers.toBeHex(v), 16);
const MARKUP = 110n, DENOM = 100n;
function model(nativeWei, tokDec, nativePrice, nativeDec, tokenPrice, tokenFeedDec) {
  return (nativeWei * nativePrice * MARKUP * 10n ** BigInt(tokDec) * 10n ** BigInt(tokenFeedDec)) /
    (10n ** 18n * tokenPrice * DENOM * 10n ** BigInt(nativeDec));
}

let art, snap;
test.before(() => {
  art = { pm: load('Erc20Paymaster.sol', 'MultiTokenPaymaster'), dec: load('mocks/MockDecimalsToken.sol'), feed: load('mocks/MockControllableAggregator.sol') };
});
test.beforeEach(async () => { snap = await snapshot(); });
test.afterEach(async () => { await revert(snap); });

async function world(r) {
  const tokDec = int(r, 0, 18);
  const tokFeedDec = int(r, 2, 18);
  const nativeFeed = await deploy(art.feed, [2000n * 10n ** 8n, 8]);
  const tokenFeed = await deploy(art.feed, [10n ** BigInt(tokFeedDec), tokFeedDec]); // $1
  const token = await deploy(art.dec, ['T', 'T', tokDec]);
  const pm = await deploy(art.pm, [owner.address, fakeEntryPoint.address, await nativeFeed.getAddress()]);
  const floor = 10n ** BigInt(tokFeedDec) / 2n || 1n; // $0.5 (or 1 unit)
  await (await pm.addToken(await token.getAddress(), await tokenFeed.getAddress(), floor)).wait();
  return { pm, token, nativeFeed, tokenFeed, tokDec, tokFeedDec, floor, pmAddr: await pm.getAddress(), tokAddr: await token.getAddress() };
}

test('PROP: getTokenAmount equals the independent model for random decimals, prices and amounts', async () => {
  const r = rng(SEED);
  for (let i = 0; i < RUNS; i++) {
    const w = await world(r);
    const nativePrice = big(r, 10n ** 8n, 100_000n * 10n ** 8n);
    const tokenPrice = big(r, 10n ** BigInt(w.tokFeedDec) / 100n || 1n, 1000n * 10n ** BigInt(w.tokFeedDec));
    await (await w.nativeFeed.setPrice(nativePrice)).wait();
    await (await w.tokenFeed.setPrice(tokenPrice)).wait();
    let prev = -1n;
    for (const wei of [0n, 1n, big(r, 1n, 10n ** 12n), big(r, 10n ** 12n, 10n ** 17n), big(r, 10n ** 17n, 10n ** 20n)].sort((a, b) => (a < b ? -1 : 1))) {
      const q = await w.pm.getTokenAmount(w.tokAddr, wei);
      assert.equal(q, model(wei, w.tokDec, nativePrice, 8, tokenPrice, w.tokFeedDec), `seed=${SEED} run=${i} wei=${wei}`);
      assert.ok(q >= prev, `monotonic in nativeWei (seed=${SEED} run=${i})`); // PROP: a bigger bill never costs fewer tokens
      prev = q;
    }
  }
});

test('INVARIANT: random validate/postOp sequences conserve tokens and never overcharge beyond the pre-charge', async () => {
  const r = rng(SEED ^ 0x9e3779b9);
  for (let run = 0; run < Math.max(4, RUNS / 4); run++) {
    const w = await world(r);
    const pmAs = w.pm.connect(fakeEntryPoint);
    const start = 10n ** BigInt(w.tokDec + 6);
    await (await w.token.mint(user.address, start)).wait();
    await (await w.token.connect(user).approve(w.pmAddr, ethers.MaxUint256)).wait();
    const total = start + (await w.token.balanceOf(user.address)) - start; // user's whole balance (mint + deployer supply stays with owner)
    const maxNative = await w.pm.maxNativePriceUsd();
    let expectedPm = 0n;

    for (let step = 0; step < 14; step++) {
      // Random market: usually fresh and inside the configured bounds, sometimes outside, stale or broken.
      const mode = int(r, 0, 9);
      const nativePrice = mode === 0 ? maxNative * 2n : big(r, 500n * 10n ** 8n, maxNative < 5000n * 10n ** 8n ? maxNative : 5000n * 10n ** 8n);
      const tokenPrice = mode === 1 ? w.floor / 2n || 1n : big(r, w.floor, w.floor * 4n);
      await (await w.nativeFeed.setPrice(nativePrice)).wait();
      await (await w.tokenFeed.setPrice(tokenPrice)).wait();
      let broken = false;
      if (mode === 2) { await (await w.tokenFeed.setReverting(true)).wait(); broken = true; }
      if (mode === 3) { await (await w.nativeFeed.set(nativePrice, (await now()) - 7200, 1, 1)).wait(); broken = true; }
      const inBounds = mode > 3 && nativePrice <= maxNative && tokenPrice >= w.floor;

      const maxCost = big(r, 1n, 10n ** 16n);
      const op = { sender: user.address, nonce: 0n, initCode: '0x', callData: '0x', accountGasLimits: ethers.ZeroHash, preVerificationGas: 0n, gasFees: ethers.ZeroHash,
        paymasterAndData: ethers.concat([w.pmAddr, pad16(100_000n), pad16(50_000n), w.tokAddr]), signature: '0x' };
      const before = await w.token.balanceOf(user.address);
      const [ctx, vd] = await pmAs.validatePaymasterUserOp.staticCall(op, ethers.ZeroHash, maxCost);
      if (vd !== 0n) continue;
      try { await (await pmAs.validatePaymasterUserOp(op, ethers.ZeroHash, maxCost)).wait(); } catch { continue; } // insufficient balance etc: nothing moved
      const [, , pre] = ethers.AbiCoder.defaultAbiCoder().decode(['address', 'address', 'uint256'], ctx);
      assert.equal(before - (await w.token.balanceOf(user.address)), pre, 'validate takes exactly the pre-charge');

      const postMode = int(r, 0, 2);
      const actualGas = big(r, 0n, maxCost);
      await (await pmAs.postOp(postMode, ctx, actualGas, 0n)).wait();
      const net = before - (await w.token.balanceOf(user.address));
      expectedPm += net;

      assert.ok(net >= 0n && net <= pre, `net charge within [0, preCharge] (seed=${SEED} run=${run} step=${step})`);
      if (postMode === 2) assert.equal(net, pre, 'postOpReverted keeps the pre-charge');
      else if (broken) assert.ok(net <= pre);
      else if (inBounds) { // live prices inside the configured bounds: the user pays exactly the model's price
        const ref = model(actualGas, w.tokDec, nativePrice, 8, tokenPrice, w.tokFeedDec);
        assert.equal(net, ref < pre ? ref : pre, `exact charge (seed=${SEED} run=${run} step=${step})`);
      }
      assert.equal(await w.token.balanceOf(w.pmAddr), expectedPm, 'paymaster holds exactly the net charges'); // conservation
      assert.equal((await w.token.balanceOf(user.address)) + expectedPm, total, 'user + paymaster tokens are conserved');

      await (await w.tokenFeed.setReverting(false)).wait();
      await (await w.nativeFeed.setPrice(nativePrice)).wait();
      if (int(r, 0, 4) === 0) await increaseTime(int(r, 1, 4000));
    }
  }
});
