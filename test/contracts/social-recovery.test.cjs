// SocialRecoveryValidator v2 (contracts/SocialRecoveryValidator.sol).
// An EOA plays the smart account: the validator keys everything by msg.sender (= userOp.sender), so the unit
// tests can call onInstall / validateUserOp / cancelRecovery directly as that EOA.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, provider, signers, load, deploy, snapshot, revert, increaseTime, now, expectRevert } = require('./helpers.cjs');

const [, acct, g1, g2, g3, stranger] = signers;
const OWNER_VALIDATOR = ethers.getAddress('0x00000000000000000000000000000000000abc01');
const MIN_DELAY = 3600;
const DELAY = 86_400;
const coder = ethers.AbiCoder.defaultAbiCoder();
let art, snap, v;
const asAcct = () => v.connect(acct);
const rand = () => ethers.Wallet.createRandom();

test.before(() => { art = load('SocialRecoveryValidator.sol'); });
test.beforeEach(async () => {
  snap = await snapshot();
  v = await deploy(art, [OWNER_VALIDATOR, MIN_DELAY]);
});
test.afterEach(async () => { await revert(snap); });

const installData = (guardians, threshold, delay = DELAY) => coder.encode(['address[]', 'uint16', 'uint48'], [guardians, threshold, delay]);
const install2of3 = () => asAcct().onInstall(installData([g1.address, g2.address, g3.address], 2)).then((t) => t.wait());
async function approve(guardian, newOwner) {
  const rc = await (await v.connect(guardian).approveRecovery(acct.address, newOwner)).wait();
  return { rc, ts: (await provider.getBlock(rc.blockNumber)).timestamp };
}
function recoveryOp(newOwner, signature, { sender = acct.address, callData } = {}) {
  return {
    sender, nonce: 0n, initCode: '0x', callData: callData ?? '0x', accountGasLimits: ethers.ZeroHash, preVerificationGas: 0n,
    gasFees: ethers.ZeroHash, paymasterAndData: '0x', signature,
  };
}
async function signedRecoveryOp(newOwnerWallet, hash = ethers.keccak256('0x1234'), overrides = {}) {
  const callData = await v.recoveryCallData(newOwnerWallet.address);
  const sig = ethers.concat([coder.encode(['address'], [newOwnerWallet.address]), await newOwnerWallet.signMessage(ethers.getBytes(hash))]);
  return { op: recoveryOp(newOwnerWallet.address, overrides.signature ?? sig, { callData: overrides.callData ?? callData, sender: overrides.sender }), hash };
}
const validateAs = (who, op, hash) => v.connect(who).validateUserOp.staticCall(op, hash);

test('constructor: zero owner validator rejected; immutables set', async () => {
  await expectRevert(deploy(art, [ethers.ZeroAddress, MIN_DELAY]), 'ZeroAddress', v.interface);
  assert.equal(await v.OWNER_VALIDATOR(), OWNER_VALIDATOR);
  assert.equal(await v.MIN_DELAY(), BigInt(MIN_DELAY));
  assert.equal(await v.MAX_GUARDIANS(), 32n);
});

test('install: validates guardians, threshold and delay', async () => {
  const gs = [g1.address, g2.address, g3.address];
  await expectRevert(asAcct().onInstall(installData(Array.from({ length: 33 }, () => rand().address), 1)), 'TooManyGuardians', v.interface);
  await expectRevert(asAcct().onInstall(installData(gs, 0)), 'InvalidThreshold', v.interface);
  await expectRevert(asAcct().onInstall(installData(gs, 4)), 'InvalidThreshold', v.interface);
  await expectRevert(asAcct().onInstall(installData([], 1)), 'InvalidThreshold', v.interface);
  await expectRevert(asAcct().onInstall(installData(gs, 2, MIN_DELAY - 1)), 'InvalidDelay', v.interface);
  await expectRevert(asAcct().onInstall(installData([ethers.ZeroAddress, g2.address], 1)), 'InvalidGuardian', v.interface);
  await expectRevert(asAcct().onInstall(installData([acct.address, g2.address], 1)), 'InvalidGuardian', v.interface);
  await expectRevert(asAcct().onInstall(installData([g1.address, g1.address], 1)), 'DuplicateGuardian', v.interface);
  // exactly MAX_GUARDIANS is fine
  await (await asAcct().onInstall(installData(Array.from({ length: 32 }, () => rand().address), 32))).wait();
  assert.equal((await v.getGuardians(acct.address)).length, 32);
});

test('install: stores config, flags guardians, bumps the epoch, reports module type and initialised state', async () => {
  assert.equal(await v.isInitialized(acct.address), false);
  const rc = await install2of3();
  const cfg = await v.recoveryConfigs(acct.address);
  assert.deepEqual([cfg.delay, cfg.threshold, cfg.guardianCount], [BigInt(DELAY), 2n, 3n]);
  for (const g of [g1, g2, g3]) assert.equal(await v.isGuardian(acct.address, g.address), true);
  assert.equal(await v.isGuardian(acct.address, stranger.address), false);
  assert.equal(await v.epochs(acct.address), 1n);
  assert.equal(await v.isInitialized(acct.address), true);
  assert.equal(await v.isModuleType(1), true);
  for (const t of [2, 3, 4, 7]) assert.equal(await v.isModuleType(t), false);
  assert.ok(rc.logs.length >= 1);
});

test('approve: only guardians; new owner may not be zero, the account or a guardian; no double approval', async () => {
  await install2of3();
  const target = rand().address;
  await expectRevert(v.connect(stranger).approveRecovery(acct.address, target), 'NotGuardian', v.interface);
  await expectRevert(v.connect(g1).approveRecovery(acct.address, ethers.ZeroAddress), 'InvalidNewOwner', v.interface);
  await expectRevert(v.connect(g1).approveRecovery(acct.address, acct.address), 'InvalidNewOwner', v.interface);
  await expectRevert(v.connect(g1).approveRecovery(acct.address, g2.address), 'InvalidNewOwner', v.interface);
  await approve(g1, target);
  await expectRevert(v.connect(g1).approveRecovery(acct.address, target), 'AlreadyApproved', v.interface);
  assert.equal(await v.hasApproved(acct.address, target, g1.address), true);
  assert.equal(await v.hasApproved(acct.address, target, g2.address), false);
});

test('approve: the delay starts only when the threshold is reached, from that moment', async () => {
  await install2of3();
  const target = rand().address;
  await approve(g1, target);
  assert.deepEqual((await v.getRecoveryRequest(acct.address, target)).map(Number), [0, 1]);
  await increaseTime(10 * DELAY); // an old first approval must not make recovery instantly executable
  const { ts } = await approve(g2, target);
  const [executeAfter, count] = await v.getRecoveryRequest(acct.address, target);
  assert.equal(executeAfter, BigInt(ts + DELAY));
  assert.equal(count, 2n);
  await approve(g3, target); // approvals beyond the threshold do not move the date
  assert.equal((await v.getRecoveryRequest(acct.address, target))[0], BigInt(ts + DELAY));
});

test('approvals are isolated per account and per candidate owner', async () => {
  await install2of3();
  const other = signers[5];
  await (await v.connect(other).onInstall(installData([g1.address, g2.address], 1))).wait();
  const a = rand().address; const b = rand().address;
  await approve(g1, a);
  assert.equal((await v.getRecoveryRequest(other.address, a))[1], 0n, 'approving for acct does not count for another account');
  assert.equal((await v.getRecoveryRequest(acct.address, b))[1], 0n, 'approving owner A does not count for owner B');
  await (await v.connect(g1).approveRecovery(other.address, a)).wait();
  assert.equal((await v.getRecoveryRequest(other.address, a))[0] > 0n, true);
  await expectRevert(v.connect(g3).approveRecovery(other.address, a), 'NotGuardian', v.interface); // g3 guards acct only
});

test('revoke: needs an existing approval; dropping below the threshold cancels the pending date; re-approving restarts the delay', async () => {
  await install2of3();
  const target = rand().address;
  await expectRevert(v.connect(g1).revokeRecovery(acct.address, target), 'ApprovalNotFound', v.interface);
  await approve(g1, target); await approve(g2, target);
  assert.ok((await v.getRecoveryRequest(acct.address, target))[0] > 0n);
  await (await v.connect(g2).revokeRecovery(acct.address, target)).wait();
  assert.deepEqual((await v.getRecoveryRequest(acct.address, target)).map(Number), [0, 1]);
  assert.equal(await v.hasApproved(acct.address, target, g2.address), false);
  await increaseTime(DELAY * 2);
  const { ts } = await approve(g2, target);
  assert.equal((await v.getRecoveryRequest(acct.address, target))[0], BigInt(ts + DELAY), 'delay restarted');
});

test('canRecover: false until threshold and delay have both passed', async () => {
  await install2of3();
  const target = rand().address;
  assert.equal(await v.canRecover(acct.address, target), false);
  await approve(g1, target);
  assert.equal(await v.canRecover(acct.address, target), false);
  await approve(g2, target);
  assert.equal(await v.canRecover(acct.address, target), false);
  await increaseTime(DELAY + 1);
  assert.equal(await v.canRecover(acct.address, target), true);
});

test('recoveryCallData: execute(single, OWNER_VALIDATOR ++ 0 ++ transferOwnership(newOwner)) and nothing else', async () => {
  const target = rand().address;
  const inner = new ethers.Interface(['function transferOwnership(address)']).encodeFunctionData('transferOwnership', [target]);
  const expected = ethers.concat(['0xe9ae5c53', coder.encode(['bytes32', 'bytes'], [ethers.ZeroHash, ethers.concat([OWNER_VALIDATOR, ethers.zeroPadValue('0x', 32), inner])])]);
  assert.equal(await v.recoveryCallData(target), expected);
});

test('validateUserOp: succeeds exactly once for the approved new owner and returns validAfter = executeAfter', async () => {
  await install2of3();
  const owner2 = rand();
  await approve(g1, owner2.address);
  const { ts } = await approve(g2, owner2.address);
  const { op, hash } = await signedRecoveryOp(owner2);
  const vd = await validateAs(acct, op, hash);
  assert.equal(vd, BigInt(ts + DELAY) << 208n, 'validAfter in the top 48 bits, validUntil 0, sigFailed 0');
  const epochBefore = await v.epochs(acct.address);
  await (await v.connect(acct).validateUserOp(op, hash)).wait();
  assert.equal(await v.epochs(acct.address), epochBefore + 1n, 'request consumed');
  assert.equal(await validateAs(acct, op, hash), 1n, 'replay fails');
  assert.deepEqual((await v.getRecoveryRequest(acct.address, owner2.address)).map(Number), [0, 0]);
});

test('validateUserOp: every deviation is a signature failure (returns 1), never a revert', async () => {
  await install2of3();
  const owner2 = rand(); const attacker = rand();
  await approve(g1, owner2.address); await approve(g2, owner2.address);
  const { op, hash } = await signedRecoveryOp(owner2);
  assert.notEqual(await validateAs(acct, op, hash), 1n, 'baseline is valid');

  // wrong signer for the claimed new owner
  const forged = await signedRecoveryOp(owner2, hash, { signature: ethers.concat([coder.encode(['address'], [owner2.address]), await attacker.signMessage(ethers.getBytes(hash))]) });
  assert.equal(await validateAs(acct, forged.op, hash), 1n);
  // signature over a different hash
  assert.equal(await validateAs(acct, op, ethers.keccak256('0xdead')), 1n);
  // attacker's own key, never approved
  const unapproved = await signedRecoveryOp(attacker, hash);
  assert.equal(await validateAs(acct, unapproved.op, hash), 1n);
  // approved newOwner in signature but callData transfers to the attacker
  const evil = await signedRecoveryOp(owner2, hash, { callData: await v.recoveryCallData(attacker.address) });
  assert.equal(await validateAs(acct, evil.op, hash), 1n);
  // arbitrary other calldata (e.g. a token transfer)
  const other = await signedRecoveryOp(owner2, hash, { callData: '0xa9059cbb' + '00'.repeat(64) });
  assert.equal(await validateAs(acct, other.op, hash), 1n);
  // wrong signature length
  const short = { ...op, signature: ethers.dataSlice(op.signature, 0, 96) };
  assert.equal(await validateAs(acct, short, hash), 1n);
  // sender mismatch: caller is not the op's sender
  assert.equal(await validateAs(stranger, op, hash), 1n);
  // not installed account
  assert.equal(await validateAs(stranger, { ...op, sender: stranger.address }, hash), 1n);
});

test('validateUserOp: below threshold or after revocation fails', async () => {
  await install2of3();
  const owner2 = rand();
  await approve(g1, owner2.address);
  const { op, hash } = await signedRecoveryOp(owner2);
  assert.equal(await validateAs(acct, op, hash), 1n, '1 of 2 approvals');
  await approve(g2, owner2.address);
  assert.notEqual(await validateAs(acct, op, hash), 1n);
  await (await v.connect(g1).revokeRecovery(acct.address, owner2.address)).wait();
  assert.equal(await validateAs(acct, op, hash), 1n, 'revoked below threshold');
});

test('cancelRecovery: wipes pending approvals (epoch bump); guardians must approve again', async () => {
  await install2of3();
  const owner2 = rand();
  await approve(g1, owner2.address); await approve(g2, owner2.address);
  const { op, hash } = await signedRecoveryOp(owner2);
  assert.notEqual(await validateAs(acct, op, hash), 1n);
  const e0 = await v.epochs(acct.address);
  await (await asAcct().cancelRecovery()).wait();
  assert.equal(await v.epochs(acct.address), e0 + 1n);
  assert.equal(await validateAs(acct, op, hash), 1n, 'old request unusable');
  assert.deepEqual((await v.getRecoveryRequest(acct.address, owner2.address)).map(Number), [0, 0]);
  assert.equal(await v.hasApproved(acct.address, owner2.address, g1.address), false);
  await approve(g1, owner2.address); // allowed again in the new epoch
  assert.equal((await v.getRecoveryRequest(acct.address, owner2.address))[1], 1n);
});

test('cancelRecovery only affects the caller account', async () => {
  await install2of3();
  await (await v.connect(stranger).cancelRecovery()).wait();
  assert.equal(await v.epochs(acct.address), 1n);
});

test('uninstall: removes guardians and config; approvals impossible; reinstall starts clean', async () => {
  await install2of3();
  const owner2 = rand();
  await approve(g1, owner2.address);
  await (await asAcct().onUninstall('0x')).wait();
  assert.equal(await v.isInitialized(acct.address), false);
  for (const g of [g1, g2, g3]) assert.equal(await v.isGuardian(acct.address, g.address), false);
  assert.equal((await v.getGuardians(acct.address)).length, 0);
  await expectRevert(v.connect(g1).approveRecovery(acct.address, owner2.address), 'NotGuardian', v.interface);
  await install2of3();
  assert.equal((await v.getRecoveryRequest(acct.address, owner2.address))[1], 0n, 'old approvals did not survive uninstall/reinstall');
});

test('isValidSignatureWithSender always reports invalid (the module signs no ERC-1271 messages)', async () => {
  assert.equal(await v.isValidSignatureWithSender(acct.address, ethers.ZeroHash, '0x'), '0xffffffff');
});

test('INFO: onInstall twice without onUninstall keeps the first guardian set flagged (Nexus blocks double install; other hosts may not)', async () => {
  await asAcct().onInstall(installData([g1.address, g2.address], 1)).then((t) => t.wait());
  await asAcct().onInstall(installData([g3.address], 1)).then((t) => t.wait());
  assert.equal(await v.isGuardian(acct.address, g1.address), true, 'stale guardian still authorised');
  assert.deepEqual([...(await v.getGuardians(acct.address))], [g3.address]);
});

test('property: executeAfter is set iff approvals >= threshold, across random approve/revoke sequences', async () => {
  let seed = 987654321n;
  const rnd = (n) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n; return Number(seed % BigInt(n)); };
  const guardians = signers.slice(2, 6); // 4 guardians
  const threshold = 3;
  await asAcct().onInstall(installData(guardians.map((g) => g.address), threshold)).then((t) => t.wait());
  const target = rand().address;
  const approved = new Set();
  for (let step = 0; step < 40; step++) {
    const g = guardians[rnd(guardians.length)];
    if (approved.has(g.address)) { await (await v.connect(g).revokeRecovery(acct.address, target)).wait(); approved.delete(g.address); }
    else { await (await v.connect(g).approveRecovery(acct.address, target)).wait(); approved.add(g.address); }
    const [executeAfter, count] = await v.getRecoveryRequest(acct.address, target);
    assert.equal(Number(count), approved.size, `count step ${step}`);
    assert.equal(executeAfter > 0n, approved.size >= threshold, `executeAfter step ${step}`);
  }
});
