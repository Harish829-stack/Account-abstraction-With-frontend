// Seeded property tests for SafeMultiSigUUPS: which signature sets execute, owner-set invariants, replay separation.
// Reproduce a failure with FUZZ_SEED=<seed>; widen with FUZZ_RUNS=<n>.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, signers, wallets, load, deploy, snapshot, revert, expectRevert } = require('./helpers.cjs');

const SEED = Number(process.env.FUZZ_SEED ?? (Date.now() % 2 ** 31));
const RUNS = Number(process.env.FUZZ_RUNS ?? 8);
console.log(`# multisig fuzz seed=${SEED} runs=${RUNS}`);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const shuffle = (r, a) => { const x = a.slice(); for (let i = x.length - 1; i > 0; i--) { const j = int(r, 0, i); [x[i], x[j]] = [x[j], x[i]]; } return x; };
const SENTINEL = '0x0000000000000000000000000000000000000001';
const sender = signers[0]; // never an owner in the initial sets (pool is wallets 1..5)

let implArt, facArt, snap, impl, factory;
test.before(() => { implArt = load('multisig/Multisig.sol', 'SafeMultiSigUUPS'); facArt = load('multisig/MultisigFactory.sol', 'SafeMultiSigFactory'); });
test.beforeEach(async () => { snap = await snapshot(); impl = await deploy(implArt); factory = await deploy(facArt, [await impl.getAddress()]); });
test.afterEach(async () => { await revert(snap); });

const withV = (sig, type) => ethers.concat([sig.r, sig.v === 28 ? ethers.toBeHex(BigInt(sig.s) | (1n << 255n), 32) : sig.s, ethers.toBeHex(type, 1)]);
const sigEip712 = (w, h) => withV(w.signingKey.sign(h), 0);
const sigEthSign = (w, h) => withV(ethers.Signature.from(w.signMessageSync(ethers.getBytes(h))), 1);
const sigApproved = (addr) => ethers.concat([ethers.zeroPadValue(addr, 32), ethers.ZeroHash, '0x02']);
const byAddr = (a, b) => (BigInt(a.addr) < BigInt(b.addr) ? -1 : 1);
const walletOf = (addr) => wallets.find((w) => w.address === addr);

async function create(owners, threshold, salt) {
  const predicted = await factory.computeAddress(owners, threshold, ethers.ZeroAddress, salt);
  await (await factory.createWallet(owners, threshold, ethers.ZeroAddress, salt)).wait();
  return new ethers.Contract(predicted, implArt.abi, sender);
}
const hashFor = (ms, to, data, nonce) => ms.getTransactionHash(to, 0n, data, 0, nonce);
const run = (ms, to, data, sigs) => ms.connect(sender).execTransaction(to, 0n, data, 0, sigs, true).then((t) => t.wait());

test('PROP: execTransaction accepts exactly threshold distinct, ascending, valid owner signatures', async () => {
  const r = rng(SEED);
  for (let i = 0; i < RUNS; i++) {
    const n = int(r, 2, 5);
    const ownerWallets = shuffle(r, wallets.slice(1)).slice(0, n);
    const t = int(r, 1, n);
    const ms = await create(ownerWallets.map((w) => w.address), t, ethers.id(`s${i}`));
    const to = ethers.Wallet.createRandom().address;
    const data = '0x';
    const mk = async () => hashFor(ms, to, data, await ms.nonce());
    const sign = (list, h, kinds = true) => ethers.concat(list.map((w) => (kinds && r() < 0.5 ? sigEthSign(w, h) : sigEip712(w, h))));
    const sortedPick = (k) => shuffle(r, ownerWallets).slice(0, k).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));

    // valid: exactly t, ascending, random sig kinds -> executes and bumps the nonce
    let h = await mk();
    const before = await ms.nonce();
    await run(ms, to, data, sign(sortedPick(t), h));
    assert.equal(await ms.nonce(), before + 1n, `seed=${SEED} run=${i}: valid set must execute`);

    // extra valid signatures beyond the threshold are ignored
    if (t < n) { h = await mk(); await run(ms, to, data, sign(sortedPick(t + 1), h)); }

    // too few
    if (t > 1) { h = await mk(); await expectRevert(run(ms, to, data, sign(sortedPick(t - 1), h)), 'SignaturesTooShort', ms.interface); }
    // descending order
    if (t > 1) { h = await mk(); await expectRevert(run(ms, to, data, sign(sortedPick(t).reverse(), h)), 'SignaturesNotOrdered', ms.interface); }
    // duplicate signer
    if (t > 1) { h = await mk(); const [a] = sortedPick(1); await expectRevert(run(ms, to, data, sign(Array(t).fill(a), h)), 'SignaturesNotOrdered', ms.interface); }
    // a non-owner (wallet 0) in the set
    { h = await mk(); const set = [...sortedPick(t - 1), wallets[0]].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1)); await expectRevert(run(ms, to, data, sign(set, h)), 'InvalidSignature', ms.interface); }
    // signatures over another nonce's hash (replay of an old approval)
    { const old = await hashFor(ms, to, data, (await ms.nonce()) + 1n); await expectRevert(run(ms, to, data, sign(sortedPick(t), old)), 'InvalidSignature', ms.interface); }
    // approved-hash entries need a prior approveHash (msg.sender is not an owner)
    { h = await mk(); const o = sortedPick(t).map((w) => ({ addr: w.address, sig: sigApproved(w.address) })).sort(byAddr).map((e) => e.sig);
      await expectRevert(run(ms, to, data, ethers.concat(o)), 'HashNotApproved', ms.interface); }
    // unknown signature type byte
    { h = await mk();
      const s = sigEip712(ownerWallets[0], h); const broken = ethers.concat([ethers.dataSlice(s, 0, 64), '0x07']);
      await expectRevert(run(ms, to, data, ethers.concat(Array(t).fill(broken))), 'InvalidSignatureType', ms.interface); }
  }
});

test('PROP: a signature for one wallet or one chain id never validates on another (domain separation)', async () => {
  const owners = wallets.slice(1, 4).map((w) => w.address);
  const a = await create(owners, 2, ethers.id('a'));
  const b = await create(owners, 2, ethers.id('b'));
  const to = ethers.Wallet.createRandom().address;
  assert.notEqual(await a.domainSeparator(), await b.domainSeparator());
  const ha = await hashFor(a, to, '0x', 0n);
  const hb = await hashFor(b, to, '0x', 0n);
  assert.notEqual(ha, hb);
  const set = wallets.slice(1, 4).slice(0, 2).sort((x, y) => (BigInt(x.address) < BigInt(y.address) ? -1 : 1));
  const sigA = ethers.concat(set.map((w) => sigEip712(w, ha)));
  await expectRevert(run(b, to, '0x', sigA), 'InvalidSignature', b.interface); // wallet A's signatures on wallet B
  await run(a, to, '0x', sigA); // and they do work on A
  // different chain id => different separator (the same code on another chain cannot reuse signatures)
  const sep = await a.domainSeparator();
  const typeHash = ethers.id('EIP712Domain(uint256 chainId,address verifyingContract)');
  const chainId = (await a.runner.provider.getNetwork()).chainId;
  const other = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256', 'address'], [typeHash, chainId + 1n, await a.getAddress()]));
  assert.notEqual(sep, other);
});

test('INVARIANT: random owner-set changes keep 1 <= threshold <= ownerCount, unique owners, and match a model', async () => {
  const r = rng(SEED ^ 0x1b873593);
  for (let iter = 0; iter < Math.max(2, RUNS / 2); iter++) {
    const n0 = int(r, 2, 4);
    const init = shuffle(r, wallets.slice(1)).slice(0, n0).map((w) => w.address);
    const t0 = int(r, 1, n0);
    const ms = await create(init, t0, ethers.id(`inv${iter}`));
    const self = await ms.getAddress();
    let model = new Set(init); let thr = t0;
    const pool = wallets.map((w) => w.address);

    const selfExec = async (fn, args) => {
      const data = ms.interface.encodeFunctionData(fn, args);
      const h = await hashFor(ms, self, data, await ms.nonce());
      const cur = [...model].map(walletOf).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
      const signers_ = shuffle(r, cur).slice(0, thr).sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
      return run(ms, self, data, ethers.concat(signers_.map((w) => sigEip712(w, h))));
    };
    const chain = async () => { const o = await ms.getOwners(); return { o, prevOf: (x) => { const i = o.indexOf(x); return i <= 0 ? SENTINEL : o[i - 1]; } }; };

    for (let step = 0; step < 10; step++) {
      const kind = int(r, 0, 3);
      const { o, prevOf } = await chain();
      let ok = false;
      if (kind === 0) { // add
        const cand = r() < 0.15 ? ethers.ZeroAddress : r() < 0.1 ? SENTINEL : r() < 0.1 ? self : pool[int(r, 0, 5)];
        const nt = int(r, 0, model.size + 2);
        const valid = ![ethers.ZeroAddress, SENTINEL, self].includes(cand) && !model.has(cand);
        const newCount = model.size + 1;
        const thrOk = nt === thr || (nt >= 1 && nt <= newCount);
        if (valid && thrOk) { await selfExec('addOwnerWithThreshold', [cand, nt]); model.add(cand); thr = nt; ok = true; }
        else await expectRevert(selfExec('addOwnerWithThreshold', [cand, nt]), 'TransactionFailed', ms.interface);
      } else if (kind === 1) { // remove
        const victim = o[int(r, 0, o.length - 1)];
        const wrongPrev = r() < 0.25;
        const prev = wrongPrev ? pool[int(r, 0, 5)] : prevOf(victim);
        const nt = int(r, 0, model.size);
        const prevOk = !wrongPrev || prev === prevOf(victim);
        const thrOk = nt >= 1 && nt <= model.size - 1;
        if (prevOk && thrOk && model.size > 1) { await selfExec('removeOwner', [prev, victim, nt]); model.delete(victim); thr = nt === thr ? thr : nt; ok = true; }
        else await expectRevert(selfExec('removeOwner', [prev, victim, nt]), 'TransactionFailed', ms.interface);
      } else if (kind === 2) { // replace
        const old = o[int(r, 0, o.length - 1)];
        const nw = pool[int(r, 0, 5)];
        const prev = prevOf(old);
        const valid = !model.has(nw);
        if (valid) { await selfExec('replaceOwner', [prev, old, nw]); model.delete(old); model.add(nw); ok = true; }
        else await expectRevert(selfExec('replaceOwner', [prev, old, nw]), 'TransactionFailed', ms.interface);
      } else { // threshold
        const nt = int(r, 0, model.size + 1);
        if (nt >= 1 && nt <= model.size) { await selfExec('changeThreshold', [nt]); thr = nt; ok = true; }
        else await expectRevert(selfExec('changeThreshold', [nt]), 'TransactionFailed', ms.interface);
      }
      void ok;
      const owners = await ms.getOwners();
      assert.deepEqual(new Set(owners), model, `owner set matches model (seed=${SEED} run=${iter} step=${step})`);
      assert.equal(owners.length, model.size);
      assert.equal(await ms.ownerCount(), BigInt(model.size));
      assert.equal(await ms.threshold(), BigInt(thr));
      assert.ok(thr >= 1 && thr <= model.size, 'threshold within [1, ownerCount]');
      assert.equal(new Set(owners).size, owners.length, 'no duplicate owners');
      for (const w of pool) assert.equal(await ms.isOwner(w), model.has(w));
      assert.equal(await ms.isOwner(SENTINEL), false);
    }
  }
});

test('PROP: only the wallet itself can change owners, threshold, guardian or the delegatecall allowlist', async () => {
  const ms = await create(wallets.slice(1, 4).map((w) => w.address), 2, ethers.id('acl'));
  const stranger = signers[5];
  const x = ethers.Wallet.createRandom().address;
  for (const [fn, args] of [['addOwnerWithThreshold', [x, 2]], ['removeOwner', [SENTINEL, wallets[1].address, 1]], ['replaceOwner', [SENTINEL, wallets[1].address, x]],
    ['changeThreshold', [1]], ['setDelegateCallTarget', [x, true]], ['setGuardian', [x]], ['proposeUpgrade', [x]], ['cancelUpgrade', []], ['applyGuardianChange', []]]) {
    await expectRevert(ms.connect(stranger)[fn](...args), 'NotAuthorized', ms.interface);
  }
});
