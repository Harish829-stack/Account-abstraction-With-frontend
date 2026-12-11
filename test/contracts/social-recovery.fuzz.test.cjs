// Model-based fuzz for SocialRecoveryValidator: random guardians / threshold / delay and random approve / revoke / cancel /
// time sequences are checked step by step against an independent model. FUZZ_SEED / FUZZ_RUNS reproduce and widen.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, provider, signers, load, deploy, snapshot, revert, increaseTime, expectRevert } = require('./helpers.cjs');

const SEED = Number(process.env.FUZZ_SEED ?? (Date.now() % 2 ** 31));
const RUNS = Number(process.env.FUZZ_RUNS ?? 3);
console.log(`# social-recovery fuzz seed=${SEED} runs=${RUNS}`);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const int = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const shuffle = (r, a) => { const x = a.slice(); for (let i = x.length - 1; i > 0; i--) { const j = int(r, 0, i); [x[i], x[j]] = [x[j], x[i]]; } return x; };
const coder = ethers.AbiCoder.defaultAbiCoder();
const OWNER_VALIDATOR = ethers.getAddress('0x00000000000000000000000000000000000abc01');
const MIN_DELAY = 3600;
const MASK = (1n << 160n) - 1n; // low 160 bits of validationData: 0 = valid signature, 1 = failed
const ok = (res) => (res & MASK) === 0n;
const [stranger, acct, ...pool] = signers; // pool = 4 signers usable as guardians / callers

let art, snap;
test.before(() => { art = load('SocialRecoveryValidator.sol'); });
test.beforeEach(async () => { snap = await snapshot(); });
test.afterEach(async () => { await revert(snap); });
const blockTs = async (rc) => (await provider.getBlock(rc.blockNumber)).timestamp;

test('INVARIANT: approvals, threshold, delay and epochs follow the model through random operation sequences', async () => {
  const r = rng(SEED);
  for (let run = 0; run < RUNS; run++) {
    const v = await deploy(art, [OWNER_VALIDATOR, MIN_DELAY]);
    const guardians = shuffle(r, pool).slice(0, int(r, 2, 4)); // >= 2 so threshold edge cases (thr-1, thr, thr+1) are reachable
    const thr = r() < 0.8 ? int(r, 2, guardians.length) : 1;
    const delay = int(r, MIN_DELAY, MIN_DELAY * 5);
    await (await v.connect(acct).onInstall(coder.encode(['address[]', 'uint16', 'uint48'], [guardians.map((g) => g.address), thr, delay]))).wait();
    const owners = [...pool.map((g) => g.address), ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
    const model = { epoch: Number(await v.epochs(acct.address)), approvals: new Map(), exec: new Map() }; // key `${epoch}:${owner}`
    const key = (o) => `${model.epoch}:${o}`;
    const gset = new Set(guardians.map((g) => g.address));

    for (let step = 0; step < 14; step++) {
      const op = r() < 0.55 ? 0 : int(r, 1, 4); // mostly approvals
      const newOwner = owners[r() < 0.75 ? int(r, 0, 1) : int(r, 0, owners.length - 1)]; // concentrate approvals so thresholds are actually reached
      const caller = r() < 0.8 ? guardians[int(r, 0, guardians.length - 1)] : pool[int(r, 0, pool.length - 1)];
      const tag = `seed=${SEED} run=${run} step=${step}`;
      if (op <= 1) { // approve
        const invalidOwner = newOwner === ethers.ZeroAddress || newOwner === acct.address || gset.has(newOwner);
        const set = model.approvals.get(key(newOwner)) ?? new Set();
        if (!gset.has(caller.address)) await expectRevert(v.connect(caller).approveRecovery(acct.address, newOwner), 'NotGuardian', v.interface);
        else if (invalidOwner) await expectRevert(v.connect(caller).approveRecovery(acct.address, newOwner), 'InvalidNewOwner', v.interface);
        else if (set.has(caller.address)) await expectRevert(v.connect(caller).approveRecovery(acct.address, newOwner), 'AlreadyApproved', v.interface);
        else {
          const rc = await (await v.connect(caller).approveRecovery(acct.address, newOwner)).wait();
          set.add(caller.address); model.approvals.set(key(newOwner), set);
          if (!model.exec.get(key(newOwner)) && set.size >= thr) model.exec.set(key(newOwner), (await blockTs(rc)) + delay);
        }
      } else if (op === 2) { // revoke
        const set = model.approvals.get(key(newOwner)) ?? new Set();
        if (!set.has(caller.address)) await expectRevert(v.connect(caller).revokeRecovery(acct.address, newOwner), 'ApprovalNotFound', v.interface);
        else { await (await v.connect(caller).revokeRecovery(acct.address, newOwner)).wait(); set.delete(caller.address); if (set.size < thr) model.exec.set(key(newOwner), 0); }
      } else if (op === 3) { // owner cancels everything (only the account itself can: keyed by msg.sender)
        await (await v.connect(acct).cancelRecovery()).wait(); model.epoch += 1;
      } else { await increaseTime(int(r, 60, delay)); }

      // invariants against the model, for every candidate owner
      for (const o of owners) {
        const set = model.approvals.get(key(o)) ?? new Set();
        const [executeAfter, count] = await v.getRecoveryRequest(acct.address, o);
        assert.equal(Number(count), set.size, `approval count (${tag})`);
        assert.equal(Number(executeAfter), model.exec.get(key(o)) ?? 0, `executeAfter (${tag})`);
        const latest = (await provider.getBlock('latest')).timestamp;
        const expectCan = set.size >= thr && (model.exec.get(key(o)) ?? 0) !== 0 && latest >= (model.exec.get(key(o)) ?? 0);
        assert.equal(await v.canRecover(acct.address, o), expectCan, `canRecover (${tag})`);
        for (const g of pool) assert.equal(await v.hasApproved(acct.address, o, g.address), set.has(g.address), `hasApproved (${tag})`);
        // PROP: recovery is never possible below the threshold, whatever the clock says
        if (set.size < thr) assert.equal(await v.canRecover(acct.address, o), false, `below threshold must not recover (${tag})`);
      }
      assert.equal(Number(await v.epochs(acct.address)), model.epoch);
    }
  }
});

test('PROP: guardians of one account have no power over another account', async () => {
  const v = await deploy(art, [OWNER_VALIDATOR, MIN_DELAY]);
  const other = signers[5];
  const g = pool[0]; const target = ethers.Wallet.createRandom().address;
  await (await v.connect(acct).onInstall(coder.encode(['address[]', 'uint16', 'uint48'], [[g.address], 1, MIN_DELAY]))).wait();
  await expectRevert(v.connect(g).approveRecovery(other.address, target), 'NotGuardian', v.interface); // other has no guardians
  await (await v.connect(g).approveRecovery(acct.address, target)).wait();
  const [ea] = await v.getRecoveryRequest(other.address, target);
  assert.equal(ea, 0n);
  assert.equal(await v.canRecover(other.address, target), false);
});

test('PROP: uninstall wipes guardians and invalidates pending approvals (epoch bump)', async () => {
  const v = await deploy(art, [OWNER_VALIDATOR, MIN_DELAY]);
  const g = pool[0]; const target = ethers.Wallet.createRandom().address;
  await (await v.connect(acct).onInstall(coder.encode(['address[]', 'uint16', 'uint48'], [[g.address], 1, MIN_DELAY]))).wait();
  await (await v.connect(g).approveRecovery(acct.address, target)).wait();
  await (await v.connect(acct).onUninstall('0x')).wait();
  assert.equal(await v.isGuardian(acct.address, g.address), false);
  assert.equal(await v.isInitialized(acct.address), false);
  await expectRevert(v.connect(g).approveRecovery(acct.address, target), 'NotGuardian', v.interface);
  await increaseTime(MIN_DELAY * 2);
  assert.equal(await v.canRecover(acct.address, target), false);
  // reinstalling starts clean: the old approval does not carry over
  await (await v.connect(acct).onInstall(coder.encode(['address[]', 'uint16', 'uint48'], [[g.address], 1, MIN_DELAY]))).wait();
  assert.equal(await v.hasApproved(acct.address, target, g.address), false);
  assert.equal(await v.canRecover(acct.address, target), false);
});

test('PROP: validateUserOp for the recovery path only accepts the exact recovery calldata (no calldata smuggling)', async () => {
  const v = await deploy(art, [OWNER_VALIDATOR, MIN_DELAY]);
  const g = pool[0]; const nw = ethers.Wallet.createRandom();
  await (await v.connect(acct).onInstall(coder.encode(['address[]', 'uint16', 'uint48'], [[g.address], 1, MIN_DELAY]))).wait();
  await (await v.connect(g).approveRecovery(acct.address, nw.address)).wait();
  await increaseTime(MIN_DELAY + 1);
  const hash = ethers.keccak256('0x1234');
  const sig = ethers.concat([coder.encode(['address'], [nw.address]), await nw.signMessage(ethers.getBytes(hash))]);
  const mk = (callData) => ({ sender: acct.address, nonce: 0n, initCode: '0x', callData, accountGasLimits: ethers.ZeroHash, preVerificationGas: 0n, gasFees: ethers.ZeroHash, paymasterAndData: '0x', signature: sig });
  const good = await v.recoveryCallData(nw.address);
  const [executeAfter] = await v.getRecoveryRequest(acct.address, nw.address);
  const good_ = await v.connect(acct).validateUserOp.staticCall(mk(good), hash);
  assert.ok(ok(good_), 'exact recovery calldata validates');
  assert.equal(good_ >> 208n, executeAfter, 'validAfter equals executeAfter (no block.timestamp read)');
  const r = rng(SEED ^ 0xdeadbeef);
  for (let i = 0; i < 40; i++) { // flip one random byte / truncate / append: never valid
    const bytes = ethers.getBytes(good); let mut;
    if (i % 3 === 0) { mut = Uint8Array.from(bytes); mut[int(r, 0, mut.length - 1)] ^= 1 << int(r, 0, 7); }
    else if (i % 3 === 1) mut = bytes.slice(0, int(r, 0, bytes.length - 1));
    else mut = Uint8Array.from([...bytes, ...ethers.randomBytes(int(r, 1, 40))]);
    const res = await v.connect(acct).validateUserOp.staticCall(mk(ethers.hexlify(mut)), hash).catch(() => 1n);
    assert.ok(!ok(res), `mutated calldata must not validate (seed=${SEED} i=${i})`);
  }
  // wrong signer for the proposed owner
  const evil = ethers.Wallet.createRandom();
  const badSig = ethers.concat([coder.encode(['address'], [nw.address]), await evil.signMessage(ethers.getBytes(hash))]);
  assert.ok(!ok(await v.connect(acct).validateUserOp.staticCall({ ...mk(good), signature: badSig }, hash).catch(() => 1n)));
  // a different account cannot use this account's recovery (keyed by msg.sender)
  assert.ok(!ok(await v.connect(signers[5]).validateUserOp.staticCall({ ...mk(good), sender: signers[5].address }, hash).catch(() => 1n)));
  // before the delay and below threshold, validation must fail even with a perfect signature
  const fresh = ethers.Wallet.createRandom();
  const sig2 = ethers.concat([coder.encode(['address'], [fresh.address]), await fresh.signMessage(ethers.getBytes(hash))]);
  assert.ok(!ok(await v.connect(acct).validateUserOp.staticCall({ ...mk(await v.recoveryCallData(fresh.address)), signature: sig2 }, hash).catch(() => 1n)), 'no approvals -> no recovery');
});

test('EDGE: the delay clock starts exactly at the threshold-th approval, and revoking below it stops the clock', async () => {
  const v = await deploy(art, [OWNER_VALIDATOR, MIN_DELAY]);
  const [g1, g2, g3] = pool; const nw = ethers.Wallet.createRandom().address;
  await (await v.connect(acct).onInstall(coder.encode(['address[]', 'uint16', 'uint48'], [[g1.address, g2.address, g3.address], 2, MIN_DELAY]))).wait();
  await (await v.connect(g1).approveRecovery(acct.address, nw)).wait();
  assert.deepEqual((await v.getRecoveryRequest(acct.address, nw)).map(Number), [0, 1], 'one of two approvals: no clock');
  const rc = await (await v.connect(g2).approveRecovery(acct.address, nw)).wait();
  const [ea, n] = await v.getRecoveryRequest(acct.address, nw);
  assert.equal(Number(n), 2); assert.equal(Number(ea), (await blockTs(rc)) + MIN_DELAY, 'clock starts at the 2nd approval');
  await (await v.connect(g2).revokeRecovery(acct.address, nw)).wait();
  assert.equal((await v.getRecoveryRequest(acct.address, nw))[0], 0n, 'revoking below threshold clears the clock');
  await increaseTime(MIN_DELAY * 3);
  assert.equal(await v.canRecover(acct.address, nw), false);
  await (await v.connect(g3).approveRecovery(acct.address, nw)).wait(); // back to 2 approvals: a fresh full delay
  assert.equal(await v.canRecover(acct.address, nw), false, 'a fresh delay must run again');
  await increaseTime(MIN_DELAY + 1);
  assert.equal(await v.canRecover(acct.address, nw), true);
});
