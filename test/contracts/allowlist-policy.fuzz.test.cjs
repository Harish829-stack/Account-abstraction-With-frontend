// Model-based fuzz for RecipientAllowlistPolicy (SmartSessions action policy). FUZZ_SEED / FUZZ_RUNS reproduce and widen.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, signers, load, deploy, snapshot, revert, expectRevert } = require('./helpers.cjs');

const SEED = Number(process.env.FUZZ_SEED ?? (Date.now() % 2 ** 31));
const RUNS = Number(process.env.FUZZ_RUNS ?? 30);
console.log(`# allowlist fuzz seed=${SEED} runs=${RUNS}`);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const coder = ethers.AbiCoder.defaultAbiCoder();
const TRANSFER = '0xa9059cbb', APPROVE = '0x095ea7b3', TRANSFER_FROM = '0x23b872dd', PERMIT = '0xd505accf', SAFE_TF = '0x42842e0e';
const [mux, , acct, otherMux] = signers;
const cid = (n) => ethers.id(`cfg${n}`);
const randAddr = (r) => ethers.getAddress(ethers.hexlify(Uint8Array.from({ length: 20 }, () => int(r, 0, 255))));
const sortedUnique = (list) => [...new Set(list)].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));

let art, snap, p;
test.before(() => { art = load('policies/RecipientAllowlistPolicy.sol'); });
test.beforeEach(async () => { snap = await snapshot(); p = await deploy(art); });
test.afterEach(async () => { await revert(snap); });
const init = (id, sel, rec, from = mux) => p.connect(from).initializeWithMultiplexer(acct.address, id, coder.encode(['bytes4', 'address[]'], [sel, rec]));
const call = (sel, word, from = mux, id = cid(0), account = acct.address) => p.connect(from).checkAction.staticCall(id, account, ethers.ZeroAddress, 0n, ethers.concat([sel, word, ethers.zeroPadValue('0x01', 32)]));

test('PROP: checkAction passes iff (recipient, selector) was granted, for random configs and probes', async () => {
  const r = rng(SEED);
  for (let i = 0; i < RUNS; i++) {
    const sel = r() < 0.5 ? TRANSFER : APPROVE;
    const recs = sortedUnique(Array.from({ length: int(r, 1, 10) }, () => randAddr(r))).filter((a) => BigInt(a) > 0x100n && a !== acct.address);
    if (recs.length === 0) continue;
    const id = cid(i + 1);
    await (await init(id, sel, recs)).wait();
    const set = new Set(recs);
    // allowed recipients pass only with the granted selector
    for (const a of recs) {
      assert.equal(await call(sel, ethers.zeroPadValue(a, 32), mux, id), 0n, `granted pair passes (seed=${SEED} i=${i})`);
      for (const other of [TRANSFER, APPROVE, TRANSFER_FROM, PERMIT, SAFE_TF].filter((s) => s !== sel)) {
        assert.equal(await call(other, ethers.zeroPadValue(a, 32), mux, id), 1n, 'other selector must fail');
      }
      // dirty upper bits: the token would decode a different address, so it must fail
      const dirty = ethers.toBeHex((1n << 200n) | BigInt(a), 32);
      assert.equal(await call(sel, dirty, mux, id), 1n, 'dirty upper bits must fail');
    }
    // random non-members fail
    for (let k = 0; k < 6; k++) { const x = randAddr(r); if (!set.has(x)) assert.equal(await call(sel, ethers.zeroPadValue(x, 32), mux, id), 1n); }
    // another multiplexer, another account, another config id: nothing carries over
    assert.equal(await call(sel, ethers.zeroPadValue(recs[0], 32), otherMux, id), 1n, 'other multiplexer');
    assert.equal(await call(sel, ethers.zeroPadValue(recs[0], 32), mux, cid(9999)), 1n, 'other config');
    assert.equal(await call(sel, ethers.zeroPadValue(recs[0], 32), mux, id, signers[5].address), 1n, 'other account');
    // short calldata fails closed
    assert.equal(await p.connect(mux).checkAction.staticCall(id, acct.address, ethers.ZeroAddress, 0n, ethers.concat([sel, ethers.zeroPadValue(recs[0], 31)])), 1n, 'short calldata');
    assert.equal(await p.connect(mux).checkAction.staticCall(id, acct.address, ethers.ZeroAddress, 0n, '0x'), 1n, 'empty calldata');
    // write-once: re-initialising reverts and never unions lists
    await expectRevert(init(id, sel, recs), 'AlreadyInitialized', p.interface);
    assert.equal(await p.connect(mux)['isInitialized(address,bytes32)'](acct.address, id), true);
  }
});

test('PROP: init rejects bad lists (unsorted, duplicate, reserved, self, empty, >10) and bad selectors', async () => {
  const r = rng(SEED ^ 0xabcdef);
  const a = sortedUnique([randAddr(r), randAddr(r), randAddr(r)]);
  const reserved = [ethers.ZeroAddress, '0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000100', acct.address];
  let n = 0;
  const bad = async (sel, rec, err) => expectRevert(init(cid(5000 + n++), sel, rec), err, p.interface);
  await bad(TRANSFER, [], 'InvalidRecipients');
  await bad(TRANSFER, [a[1], a[0]], 'InvalidRecipients');
  await bad(TRANSFER, [a[0], a[0]], 'InvalidRecipients');
  for (const x of reserved) await bad(TRANSFER, [x], 'InvalidRecipients');
  await bad(TRANSFER, Array.from({ length: 11 }, (_, i) => ethers.getAddress(ethers.zeroPadValue(ethers.toBeHex(0x1000 + i), 20))), 'InvalidRecipients');
  for (const s of [TRANSFER_FROM, PERMIT, SAFE_TF, '0x00000000', '0xffffffff']) await bad(s, [a[0]], 'InvalidSelector');
  // exactly 10 is fine
  await (await init(cid(7000), TRANSFER, Array.from({ length: 10 }, (_, i) => ethers.getAddress(ethers.zeroPadValue(ethers.toBeHex(0x1000 + i), 20))))).wait();
});

test('PROP: the policy is not installable as a module and never holds state for other callers', async () => {
  await expectRevert(p.onInstall('0x'), 'NotInstallable', p.interface);
  await expectRevert(p.onUninstall('0x'), 'NotInstallable', p.interface);
  assert.equal(await p.isModuleType(7), true);
  assert.equal(await p.isModuleType(1), false);
  // same config id from two multiplexers is independent
  const rec = [ethers.getAddress('0x0000000000000000000000000000000000002000')];
  await (await init(cid(1), TRANSFER, rec, mux)).wait();
  await (await init(cid(1), APPROVE, rec, otherMux)).wait();
  assert.equal(await p.isAllowed(cid(1), mux.address, acct.address, rec[0], TRANSFER), true);
  assert.equal(await p.isAllowed(cid(1), mux.address, acct.address, rec[0], APPROVE), false);
  assert.equal(await p.isAllowed(cid(1), otherMux.address, acct.address, rec[0], APPROVE), true);
});
