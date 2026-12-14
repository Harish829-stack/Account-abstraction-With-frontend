// SafeMultiSigUUPS (contracts/multisig/Multisig.sol) behind SafeMultiSigFactory (contracts/multisig/MultisigFactory.sol).
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, provider, signers, wallets, load, deploy, snapshot, revert, increaseTime, expectRevert } = require('./helpers.cjs');

const [deployer, o1, o2, o3, , stranger] = signers;
const [, w1, w2, w3] = wallets; // plain wallets for signing (same keys as o1..o3)
const COMMON = [o1, o2, o3];
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const DAY = 86_400;
const TWO_DAYS = 2 * DAY;
const CALL = 0; const DELEGATECALL = 1;
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const coder = ethers.AbiCoder.defaultAbiCoder();

let implArt, facArt, snap, impl, factory, ms, guardian;
const msI = () => ms.interface;

test.before(() => { implArt = load('multisig/Multisig.sol', 'SafeMultiSigUUPS'); facArt = load('multisig/MultisigFactory.sol', 'SafeMultiSigFactory'); });
test.beforeEach(async () => {
  snap = await snapshot();
  impl = await deploy(implArt);
  factory = await deploy(facArt, [await impl.getAddress()]);
  guardian = signers[4];
  ms = await newWallet([o1.address, o2.address, o3.address], 2, guardian.address, ethers.id('base'));
  await (await deployer.sendTransaction({ to: await ms.getAddress(), value: ethers.parseEther('10') })).wait();
});
test.afterEach(async () => { await revert(snap); });

async function newWallet(owners, threshold, guardianAddr, salt) {
  const predicted = await factory.computeAddress(owners, threshold, guardianAddr, salt);
  await (await factory.createWallet(owners, threshold, guardianAddr, salt)).wait();
  return new ethers.Contract(predicted, implArt.abi, deployer);
}

// ───────── signature helpers (65-byte entries: r | s' | type; v lives in the top bit of s') ─────────
const withV = (sig, type) => ethers.concat([sig.r, sig.v === 28 ? ethers.toBeHex(BigInt(sig.s) | (1n << 255n), 32) : sig.s, ethers.toBeHex(type, 1)]);
const sigEip712 = (wallet, hash) => withV(wallet.signingKey.sign(hash), 0);
const sigEthSign = (wallet, hash) => withV(ethers.Signature.from(wallet.signMessageSync(ethers.getBytes(hash))), 1);
const sigApproved = (addr) => ethers.concat([ethers.zeroPadValue(addr, 32), ethers.ZeroHash, '0x02']);
/** entries: [{addr, sig}] sorted ascending by owner address, as checkSignatures requires. */
const pack = (entries) => ethers.concat(entries.slice().sort((a, b) => (BigInt(a.addr) < BigInt(b.addr) ? -1 : 1)).map((e) => e.sig));
async function txHash(wallet, to, value, data, op, nonce) {
  return wallet.getTransactionHash(to, value, data, op, nonce ?? (await wallet.nonce()));
}
async function signedBy(wallet, to, value, data, op, who = [[o1, w1], [o2, w2]], kind = sigEip712) {
  const h = await txHash(wallet, to, value, data, op);
  return pack(who.map(([o, w]) => ({ addr: o.address, sig: kind(w, h) })));
}
async function exec(wallet, to, value, data, { op = CALL, sigs, requireSuccess = true, from = stranger } = {}) {
  const signatures = sigs ?? (await signedBy(wallet, to, value, data, op));
  return (await wallet.connect(from).execTransaction(to, value, data, op, signatures, requireSuccess)).wait();
}
const selfExec = async (wallet, fn, args, opts) => exec(wallet, await wallet.getAddress(), 0n, msI().encodeFunctionData(fn, args), opts);
const logsOf = (rc, name) => rc.logs.map((l) => { try { return ms.interface.parseLog(l); } catch { return null; } }).filter((e) => e?.name === name);
const E = () => [msI(), factory.interface];

// ───────────────────────────── factory ─────────────────────────────

test('factory: rejects a zero implementation', async () => {
  await expectRevert(deploy(facArt, [ethers.ZeroAddress]), 'InvalidImplementation', factory.interface);
});

test('factory: deploys at the predicted CREATE2 address with the requested owners, threshold and guardian', async () => {
  assert.deepEqual([...(await ms.getOwners())].sort(), [o1.address, o2.address, o3.address].sort());
  assert.equal(await ms.threshold(), 2n);
  assert.equal(await ms.ownerCount(), 3n);
  assert.equal(await ms.upgradeGuardian(), guardian.address);
  assert.equal(await ms.VERSION(), '1.2.0');
  const owners = [o1.address, o2.address];
  const salt = ethers.id('x');
  const predicted = await factory.computeAddress(owners, 1, ethers.ZeroAddress, salt);
  const rc = await (await factory.createWallet(owners, 1, ethers.ZeroAddress, salt)).wait();
  const ev = rc.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === 'WalletCreated');
  assert.equal(ev.args.proxy, predicted);
  assert.equal(ev.args.ownerCount, 2n);
  assert.equal(ev.args.threshold, 1n);
  assert.ok((await provider.getCode(predicted)).length > 2);
});

test('factory: same parameters + salt cannot be deployed twice; any change in owners, threshold, guardian or salt gives a new address', async () => {
  const owners = [o1.address, o2.address]; const salt = ethers.id('dup');
  await (await factory.createWallet(owners, 1, ethers.ZeroAddress, salt)).wait();
  await expectRevert(factory.createWallet(owners, 1, ethers.ZeroAddress, salt), 'WalletAlreadyExists', E()[1]);
  const base = await factory.computeAddress(owners, 1, ethers.ZeroAddress, salt);
  const variants = await Promise.all([
    factory.computeAddress([o2.address, o1.address], 1, ethers.ZeroAddress, salt),
    factory.computeAddress(owners, 2, ethers.ZeroAddress, salt),
    factory.computeAddress(owners, 1, guardian.address, salt),
    factory.computeAddress(owners, 1, ethers.ZeroAddress, ethers.id('other')),
  ]);
  for (const a of [...variants, base]) assert.equal([...variants, base].filter((x) => x === a).length, 1, 'addresses are pairwise distinct');
});

test('factory: front-running a createWallet can only deploy the identical wallet (init data is part of the address)', async () => {
  const owners = [o1.address, o2.address]; const salt = ethers.id('front');
  const predicted = await factory.computeAddress(owners, 2, ethers.ZeroAddress, salt);
  await (await factory.connect(stranger).createWallet(owners, 2, ethers.ZeroAddress, salt)).wait();
  const w = new ethers.Contract(predicted, implArt.abi, deployer);
  assert.deepEqual([...(await w.getOwners())].sort(), owners.slice().sort());
  assert.equal(await w.threshold(), 2n);
});

test('factory: invalid initialisation (bad owner/threshold) fails as DeploymentFailed; buildSalt is sender-bound', async () => {
  const bad = [
    [[], 1], [[o1.address], 0], [[o1.address], 2], [[ethers.ZeroAddress], 1], [['0x0000000000000000000000000000000000000001'], 1],
    [[o1.address, o1.address], 1],
  ];
  for (const [owners, t] of bad) await expectRevert(factory.createWallet(owners, t, ethers.ZeroAddress, ethers.id('bad')), 'DeploymentFailed', E()[1]);
  assert.notEqual(await factory.connect(o1).buildSalt(1), await factory.connect(o2).buildSalt(1));
  assert.equal(await factory.connect(o1).buildSalt(7), await factory.connect(o1).buildSalt(7));
});

test('initialisation: cannot be re-run on the wallet or on the bare implementation', async () => {
  await expectRevert(ms.initialize([stranger.address], 1, ethers.ZeroAddress), 'already initialized');
  await expectRevert(impl.initialize([stranger.address], 1, ethers.ZeroAddress), 'already initialized');
});

// ───────────────────────────── execTransaction ─────────────────────────────

test('exec: threshold EIP-712 signatures move ETH; nonce increments; anyone may submit', async () => {
  const before = await provider.getBalance(stranger.address);
  const rc = await exec(ms, stranger.address, ethers.parseEther('1'), '0x', { from: o3 });
  assert.equal(await ms.nonce(), 1n);
  assert.equal(logsOf(rc, 'ExecutionSuccess').length, 1);
  assert.equal(await provider.getBalance(stranger.address) - before, ethers.parseEther('1'));
});

test('exec: EthSign and pre-approved-hash signatures are accepted, alone or mixed', async () => {
  const to = stranger.address; const v = 10n ** 17n;
  // two eth_sign signatures
  await exec(ms, to, v, '0x', { sigs: await signedBy(ms, to, v, '0x', CALL, [[o1, w1], [o2, w2]], sigEthSign) });
  // one EIP-712 + one approved hash (o3 approved on-chain, submitted by someone else)
  const h = await txHash(ms, to, v, '0x', CALL);
  await (await ms.connect(o3).approveHash(h)).wait();
  await exec(ms, to, v, '0x', { sigs: pack([{ addr: o1.address, sig: sigEip712(w1, h) }, { addr: o3.address, sig: sigApproved(o3.address) }]) });
  assert.equal(await ms.nonce(), 2n);
});

test('exec: an owner submitting its own tx needs no prior approveHash for its Approved entry', async () => {
  const h = await txHash(ms, stranger.address, 1n, '0x', CALL);
  const sigs = pack([{ addr: o1.address, sig: sigEip712(w1, h) }, { addr: o2.address, sig: sigApproved(o2.address) }]);
  await exec(ms, stranger.address, 1n, '0x', { sigs, from: o2 });
});

test('exec: rejects too few, non-owner, unordered, duplicate, unknown-type and unapproved-hash signatures', async () => {
  const to = stranger.address; const h = await txHash(ms, to, 1n, '0x', CALL);
  const run = (sigs) => ms.connect(stranger).execTransaction(to, 1n, '0x', CALL, sigs, true);
  await expectRevert(run(sigEip712(w1, h)), 'SignaturesTooShort', msI());
  await expectRevert(run(pack([{ addr: o1.address, sig: sigEip712(w1, h) }, { addr: stranger.address, sig: sigEip712(wallets[5], h) }])), 'InvalidSignature', msI());
  const a = { addr: o1.address, sig: sigEip712(w1, h) }; const b = { addr: o2.address, sig: sigEip712(w2, h) };
  const ordered = [a, b].sort((x, y) => (BigInt(x.addr) < BigInt(y.addr) ? -1 : 1));
  await expectRevert(run(ethers.concat([ordered[1].sig, ordered[0].sig])), 'SignaturesNotOrdered', msI());
  await expectRevert(run(ethers.concat([a.sig, a.sig])), 'SignaturesNotOrdered', msI()); // one owner counted twice
  await expectRevert(run(ethers.concat([ethers.ZeroHash, ethers.ZeroHash, '0x03', ethers.ZeroHash, ethers.ZeroHash, '0x03'])), 'InvalidSignatureType', msI());
  await expectRevert(run(pack([{ addr: o1.address, sig: sigEip712(w1, h) }, { addr: o3.address, sig: sigApproved(o3.address) }])), 'HashNotApproved', msI());
});

test('exec: approveHash / revokeApproveHash are owner-only; a revoked approval no longer counts', async () => {
  const h = ethers.id('approve-me');
  await expectRevert(ms.connect(stranger).approveHash(h), 'InvalidOwner', msI());
  await expectRevert(ms.connect(stranger).revokeApproveHash(h), 'InvalidOwner', msI());
  await (await ms.connect(o3).approveHash(h)).wait();
  assert.equal(await ms.approvedHashes(o3.address, h), true);
  await (await ms.connect(o3).revokeApproveHash(h)).wait();
  assert.equal(await ms.approvedHashes(o3.address, h), false);
});

test('exec: signatures bind to to, value, data, operation, nonce, chain and this wallet', async () => {
  const sigs = await signedBy(ms, stranger.address, 1n, '0x', CALL);
  const run = (to, value, data, op) => ms.connect(stranger).execTransaction(to, value, data, op, sigs, true);
  await expectRevert(run(o3.address, 1n, '0x', CALL)); // other recipient
  await expectRevert(run(stranger.address, 2n, '0x', CALL)); // other value
  await expectRevert(run(stranger.address, 1n, '0x00', CALL)); // other data
  await expectRevert(run(stranger.address, 1n, '0x', DELEGATECALL)); // other operation
  await exec(ms, stranger.address, 1n, '0x', { sigs }); // the original works once
  await expectRevert(run(stranger.address, 1n, '0x', CALL)); // replay: nonce moved on
  // same owners, same nonce, other wallet: domain separator includes the wallet address
  const twin = await newWallet([o1.address, o2.address, o3.address], 2, guardian.address, ethers.id('twin'));
  await (await deployer.sendTransaction({ to: await twin.getAddress(), value: 10n })).wait();
  const sigsOther = await signedBy(ms, stranger.address, 1n, '0x', CALL);
  await expectRevert(twin.connect(stranger).execTransaction(stranger.address, 1n, '0x', CALL, sigsOther, true));
});

test('exec: high-s (malleated) signatures are rejected', async () => {
  const h = await txHash(ms, stranger.address, 1n, '0x', CALL);
  const s1 = w1.signingKey.sign(h);
  const high = (w) => { const s = w.signingKey.sign(h); const s2 = SECP256K1_N - BigInt(s.s); const v2 = s.v === 27 ? 28 : 27; return ethers.concat([s.r, ethers.toBeHex(v2 === 28 ? (s2 | (1n << 255n)) : (s2 & ~(1n << 255n)), 32), '0x00']); };
  await expectRevert(ms.connect(stranger).execTransaction(stranger.address, 1n, '0x', CALL, pack([{ addr: o1.address, sig: high(w1) }, { addr: o2.address, sig: sigEip712(w2, h) }]), true));
  assert.ok(s1);
});

test('exec: failing inner call -> requireSuccess=false records ExecutionFailure and burns the nonce; true reverts and keeps it', async () => {
  const to = await ms.getAddress(); const data = msI().encodeFunctionData('changeThreshold', [99]); // reverts inside (self-call)
  await expectRevert(exec(ms, to, 0n, data, { requireSuccess: true }), 'TransactionFailed', msI());
  assert.equal(await ms.nonce(), 0n);
  const rc = await exec(ms, to, 0n, data, { requireSuccess: false });
  assert.equal(logsOf(rc, 'ExecutionFailure').length, 1);
  assert.equal(await ms.nonce(), 1n);
});

test('exec: DELEGATECALL only to allowlisted targets; the allowlist is owner-governed', async () => {
  const target = ethers.getAddress('0x00000000000000000000000000000000000dEaD1'.toLowerCase());
  await expectRevert(exec(ms, target, 0n, '0x', { op: DELEGATECALL }), 'DelegateCallNotAllowed', msI());
  await expectRevert(ms.connect(o1).setDelegateCallTarget(target, true), 'NotAuthorized', msI());
  await selfExec(ms, 'setDelegateCallTarget', [target, true]);
  assert.equal(await ms.delegateCallAllowlist(target), true);
  await exec(ms, target, 0n, '0x', { op: DELEGATECALL });
  await selfExec(ms, 'setDelegateCallTarget', [target, false]);
  await expectRevert(exec(ms, target, 0n, '0x', { op: DELEGATECALL }), 'DelegateCallNotAllowed', msI());
  await expectRevert(selfExec(ms, 'setDelegateCallTarget', [ethers.ZeroAddress, true]), 'TransactionFailed', msI());
});

test('receive: plain ETH is accepted and logged', async () => {
  const rc = await (await stranger.sendTransaction({ to: await ms.getAddress(), value: 5n })).wait();
  assert.equal(logsOf(rc, 'Received')[0].args.value, 5n);
});

test('ERC-165: advertises the multisig interface and ERC-165 itself', async () => {
  assert.equal(await ms.supportsInterface('0xa5f47632'), true);
  assert.equal(await ms.supportsInterface('0x01ffc9a7'), true);
  assert.equal(await ms.supportsInterface('0xffffffff'), false);
});

// ───────────────────────────── owner management ─────────────────────────────

test('owner management: every mutator is callable only by the wallet itself', async () => {
  for (const [fn, args] of [
    ['addOwnerWithThreshold', [stranger.address, 2]], ['removeOwner', [ethers.ZeroAddress, o1.address, 1]],
    ['replaceOwner', [ethers.ZeroAddress, o1.address, stranger.address]], ['changeThreshold', [1]],
    ['setGuardian', [stranger.address]], ['applyGuardianChange', []], ['proposeUpgrade', [stranger.address]],
    ['executeUpgrade', []], ['cancelUpgrade', []],
  ]) await expectRevert(ms.connect(o1)[fn](...args), 'NotAuthorized', msI());
});

test('owner management: add / replace / remove / threshold keep the owner list and bounds consistent', async () => {
  await selfExec(ms, 'addOwnerWithThreshold', [stranger.address, 3]);
  assert.equal(await ms.ownerCount(), 4n);
  assert.equal(await ms.threshold(), 3n);
  assert.equal(await ms.isOwner(stranger.address), true);
  await selfExec(ms, 'replaceOwner', [stranger.address, o3.address, signers[4].address], { sigs: await signedBy(ms, await ms.getAddress(), 0n, msI().encodeFunctionData('replaceOwner', [stranger.address, o3.address, signers[4].address]), CALL, [[o1, w1], [o2, w2], [o3, w3]]) });
  assert.equal(await ms.isOwner(o3.address), false);
  assert.equal(await ms.isOwner(signers[4].address), true);
  assert.equal((await ms.getOwners()).length, 4);
});

test('owner management: invalid owners and bad previous-owner pointers are rejected', async () => {
  const self = await ms.getAddress();
  for (const bad of [ethers.ZeroAddress, '0x0000000000000000000000000000000000000001', self, o1.address]) {
    await expectRevert(selfExec(ms, 'addOwnerWithThreshold', [bad, 2]), 'TransactionFailed', msI());
  }
  await expectRevert(selfExec(ms, 'removeOwner', [ethers.ZeroAddress, o1.address, 2]), 'TransactionFailed', msI()); // wrong prev
  await expectRevert(selfExec(ms, 'changeThreshold', [0]), 'TransactionFailed', msI());
  await expectRevert(selfExec(ms, 'changeThreshold', [4]), 'TransactionFailed', msI());
  assert.equal(await ms.ownerCount(), 3n);
});

test('owner management: cannot remove below the threshold; removal with a lower threshold works', async () => {
  const owners = [...(await ms.getOwners())];
  const prev = (o) => (owners.indexOf(o) === 0 ? '0x0000000000000000000000000000000000000001' : owners[owners.indexOf(o) - 1]);
  await expectRevert(selfExec(ms, 'removeOwner', [prev(owners[0]), owners[0], 3]), 'TransactionFailed', msI());
  await selfExec(ms, 'removeOwner', [prev(owners[0]), owners[0], 2]);
  assert.equal(await ms.ownerCount(), 2n);
  assert.equal(await ms.isOwner(owners[0]), false);
});

// ───────────────────────────── upgrades and guardian ─────────────────────────────

const implOf = async (addr) => ethers.getAddress(ethers.dataSlice(await provider.getStorage(addr, IMPL_SLOT), 12));

test('upgrade: propose -> timelock (2 days) -> execute swaps the implementation and keeps state', async () => {
  const newImpl = await deploy(implArt);
  assert.equal(await implOf(await ms.getAddress()), await impl.getAddress());
  await selfExec(ms, 'proposeUpgrade', [await newImpl.getAddress()]);
  await expectRevert(selfExec(ms, 'executeUpgrade', []), 'TransactionFailed', msI());
  await increaseTime(TWO_DAYS + 5);
  await selfExec(ms, 'executeUpgrade', []);
  assert.equal(await implOf(await ms.getAddress()), await newImpl.getAddress());
  assert.equal(await ms.threshold(), 2n);
  assert.equal((await ms.getOwners()).length, 3);
  assert.equal((await ms.pendingUpgrade()).newImplementation, ethers.ZeroAddress);
});

test('upgrade: the owners cannot bypass the timelock by calling upgradeToAndCall from a multisig tx (v1.1.0 regression)', async () => {
  const newImpl = await deploy(implArt);
  const data = msI().encodeFunctionData('upgradeToAndCall', [await newImpl.getAddress(), '0x']);
  await expectRevert(exec(ms, await ms.getAddress(), 0n, data), 'TransactionFailed', msI());
  assert.equal(await implOf(await ms.getAddress()), await impl.getAddress());
  await expectRevert(ms.connect(o1).upgradeToAndCall(await newImpl.getAddress(), '0x'), 'NotAuthorized', msI());
  await expectRevert(ms.connect(o1).upgradeTo?.(await newImpl.getAddress()) ?? Promise.reject(new Error('no upgradeTo')), undefined);
});

test('upgrade: executeUpgrade needs a pending upgrade; propose rejects zero; cancel clears it', async () => {
  await expectRevert(selfExec(ms, 'executeUpgrade', []), 'TransactionFailed', msI());
  await expectRevert(selfExec(ms, 'proposeUpgrade', [ethers.ZeroAddress]), 'TransactionFailed', msI());
  await expectRevert(selfExec(ms, 'cancelUpgrade', []), 'TransactionFailed', msI());
  const newImpl = await deploy(implArt);
  await selfExec(ms, 'proposeUpgrade', [await newImpl.getAddress()]);
  await selfExec(ms, 'cancelUpgrade', []);
  assert.equal((await ms.pendingUpgrade()).newImplementation, ethers.ZeroAddress);
});

test('upgrade: the guardian can veto; a vetoed upgrade cannot execute; re-proposing restarts the timelock and clears the veto', async () => {
  const newImpl = await deploy(implArt);
  await expectRevert(ms.connect(o1).vetoUpgrade(), 'NotGuardian', msI());
  await expectRevert(ms.connect(guardian).vetoUpgrade(), 'UpgradeNotPending', msI());
  await selfExec(ms, 'proposeUpgrade', [await newImpl.getAddress()]);
  await (await ms.connect(guardian).vetoUpgrade()).wait();
  assert.equal((await ms.pendingUpgrade()).vetoed, true);
  await increaseTime(TWO_DAYS + 5);
  await expectRevert(selfExec(ms, 'executeUpgrade', []), 'TransactionFailed', msI());
  await selfExec(ms, 'proposeUpgrade', [await newImpl.getAddress()]);
  assert.equal((await ms.pendingUpgrade()).vetoed, false);
  await expectRevert(selfExec(ms, 'executeUpgrade', []), 'TransactionFailed', msI()); // timelock restarted
  await (await ms.connect(guardian).vetoUpgrade()).wait(); // the guardian gets another full window to veto
});

test('guardian: adding the first guardian is immediate; replacing or removing is timelocked and vetoable', async () => {
  const bare = await newWallet([o1.address, o2.address, o3.address], 2, ethers.ZeroAddress, ethers.id('noguard'));
  await selfExec(bare, 'setGuardian', [guardian.address]);
  assert.equal(await bare.upgradeGuardian(), guardian.address);

  const other = signers[5].address;
  await selfExec(ms, 'setGuardian', [other]);
  assert.equal(await ms.upgradeGuardian(), guardian.address, 'unchanged until the timelock passes');
  await expectRevert(selfExec(ms, 'applyGuardianChange', []), 'TransactionFailed', msI());
  await expectRevert(ms.connect(o1).vetoGuardianChange(), 'NotGuardian', msI());
  await (await ms.connect(guardian).vetoGuardianChange()).wait();
  assert.equal((await ms.pendingGuardian()).proposedAt, 0n);
  await expectRevert(selfExec(ms, 'applyGuardianChange', []), 'TransactionFailed', msI());

  await selfExec(ms, 'setGuardian', [ethers.ZeroAddress]); // removal
  await increaseTime(TWO_DAYS + 5);
  await selfExec(ms, 'applyGuardianChange', []);
  assert.equal(await ms.upgradeGuardian(), ethers.ZeroAddress);
});
