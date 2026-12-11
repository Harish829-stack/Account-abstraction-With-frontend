// WebAuthnValidator v2 (contracts/WebAuthnValidator.sol) with real P-256 / WebAuthn signatures made by node:crypto.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { ethers, signers, load, deploy, snapshot, revert, expectRevert } = require('./helpers.cjs');

const [, acct, acctB, stranger] = signers;
const coder = ethers.AbiCoder.defaultAbiCoder();
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const FLAG_UP = 0x01; const FLAG_UV = 0x04;
let art, v, snap, key;

test.before(() => { art = load('WebAuthnValidator.sol'); });
test.beforeEach(async () => { snap = await snapshot(); v = await deploy(art); key = newKey(); });
test.afterEach(async () => { await revert(snap); });

function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const b32 = (b64u) => ethers.zeroPadValue(`0x${Buffer.from(b64u, 'base64url').toString('hex')}`, 32);
  return { privateKey, qx: b32(jwk.x), qy: b32(jwk.y) };
}
const b64url = (hex) => Buffer.from(ethers.getBytes(hex)).toString('base64url');

/** Builds the ABI-encoded WebAuthn assertion the validator expects, signed with `k` over `challenge`. */
function assertion(k, challenge, { flags = FLAG_UP | FLAG_UV, type = 'webauthn.get', challengeOverride } = {}) {
  const rpIdHash = crypto.createHash('sha256').update('example.com').digest();
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), Buffer.from([0, 0, 0, 1])]);
  const clientData = `{"type":"${type}","challenge":"${challengeOverride ?? b64url(challenge)}","origin":"https://example.com","crossOrigin":false}`;
  const msg = Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]);
  const raw = crypto.sign('sha256', msg, { key: k.privateKey, dsaEncoding: 'ieee-p1363' });
  let r = BigInt(`0x${raw.subarray(0, 32).toString('hex')}`); let s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  if (s > P256_N / 2n) s = P256_N - s; // WebAuthn.verify rejects high-s
  const challengeIndex = clientData.indexOf('"challenge":"');
  const typeIndex = clientData.indexOf('"type":"');
  return coder.encode(['bytes32', 'bytes32', 'uint256', 'uint256', 'bytes', 'string'],
    [ethers.toBeHex(r, 32), ethers.toBeHex(s, 32), challengeIndex, typeIndex, `0x${authData.toString('hex')}`, clientData]);
}
const op = (sender, signature) => ({ sender, nonce: 0n, initCode: '0x', callData: '0x', accountGasLimits: ethers.ZeroHash, preVerificationGas: 0n, gasFees: ethers.ZeroHash, paymasterAndData: '0x', signature });
const install = (who = acct, k = key) => v.connect(who).onInstall(coder.encode(['bytes32', 'bytes32'], [k.qx, k.qy])).then((t) => t.wait());
const HASH = ethers.keccak256('0x01');

test('install: only valid P-256 points; one key per account; uninstall clears it', async () => {
  await expectRevert(v.connect(acct).onInstall(coder.encode(['bytes32', 'bytes32'], [ethers.ZeroHash, ethers.ZeroHash])), 'InvalidPublicKey', v.interface);
  await expectRevert(v.connect(acct).onInstall(coder.encode(['bytes32', 'bytes32'], [ethers.toBeHex(1, 32), ethers.toBeHex(2, 32)])), 'InvalidPublicKey', v.interface); // off-curve
  assert.equal(await v.isInitialized(acct.address), false);
  const rc = await install();
  assert.equal(rc.logs.length, 1);
  assert.equal(await v.pubKeyX(acct.address), key.qx);
  assert.equal(await v.pubKeyY(acct.address), key.qy);
  assert.equal(await v.isInitialized(acct.address), true);
  await expectRevert(install(acct, newKey()), 'AlreadyInitialized', v.interface);
  await (await v.connect(acct).onUninstall('0x')).wait();
  assert.equal(await v.isInitialized(acct.address), false);
  assert.equal(await v.pubKeyX(acct.address), ethers.ZeroHash);
  await install(acct, newKey()); // a new key can be registered after uninstall
});

test('module type: validator only', async () => {
  assert.equal(await v.isModuleType(1), true);
  for (const t of [2, 3, 4, 7]) assert.equal(await v.isModuleType(t), false);
});

test('validateUserOp: a genuine passkey assertion over the userOpHash passes', async () => {
  await install();
  assert.equal(await v.validateUserOp(op(acct.address, assertion(key, HASH)), HASH), 0n);
});

test('validateUserOp: wrong challenge, other key, tampered signature or unregistered account -> 1 (never reverts)', async () => {
  await install();
  const good = assertion(key, HASH);
  assert.equal(await v.validateUserOp(op(acct.address, good), ethers.keccak256('0x02')), 1n, 'different userOpHash');
  assert.equal(await v.validateUserOp(op(acct.address, assertion(newKey(), HASH)), HASH), 1n, 'signed by another passkey');
  const bytes = ethers.getBytes(good); bytes[10] ^= 0xff;
  assert.equal(await v.validateUserOp(op(acct.address, ethers.hexlify(bytes)), HASH), 1n, 'tampered r');
  assert.equal(await v.validateUserOp(op(stranger.address, good), HASH), 1n, 'account without a registered key');
  assert.equal(await v.validateUserOp(op(acct.address, assertion(key, HASH, { challengeOverride: b64url(ethers.keccak256('0x03')) })), HASH), 1n, 'clientData challenge for another hash');
});

test('validateUserOp: user-presence and user-verification flags and the webauthn.get type are enforced', async () => {
  await install();
  assert.equal(await v.validateUserOp(op(acct.address, assertion(key, HASH, { flags: FLAG_UP })), HASH), 1n, 'no UV');
  assert.equal(await v.validateUserOp(op(acct.address, assertion(key, HASH, { flags: FLAG_UV })), HASH), 1n, 'no UP');
  assert.equal(await v.validateUserOp(op(acct.address, assertion(key, HASH, { type: 'webauthn.create' })), HASH), 1n, 'registration ceremony reused as an assertion');
});

test('validateUserOp: malformed or truncated signatures fail closed (no revert, no out-of-bounds read)', async () => {
  await install();
  const good = ethers.getBytes(assertion(key, HASH));
  assert.equal(await v.validateUserOp(op(acct.address, '0x'), HASH), 1n);
  assert.equal(await v.validateUserOp(op(acct.address, ethers.hexlify(good.slice(0, 255))), HASH), 1n);
  const badOffset = (slot, value) => { const c = Uint8Array.from(good); c.set(ethers.getBytes(ethers.toBeHex(value, 32)), slot); return ethers.hexlify(c); };
  assert.equal(await v.validateUserOp(op(acct.address, badOffset(128, 2n ** 200n)), HASH), 1n, 'authenticatorData offset out of range');
  assert.equal(await v.validateUserOp(op(acct.address, badOffset(160, good.length)), HASH), 1n, 'clientDataJSON offset out of range');
  assert.equal(await v.validateUserOp(op(acct.address, badOffset(192, 2n ** 255n)), HASH), 1n, 'huge length word');
  assert.equal(await v.validateUserOp(op(acct.address, ethers.hexlify(ethers.randomBytes(300))), HASH), 1n, 'random bytes');
});

test('the same passkey registered on two accounts verifies for both (per-account state, shared key is the caller\'s choice)', async () => {
  await install(acct); await install(acctB);
  const sig = assertion(key, HASH);
  assert.equal(await v.validateUserOp(op(acct.address, sig), HASH), 0n);
  assert.equal(await v.validateUserOp(op(acctB.address, sig), HASH), 0n);
  await (await v.connect(acct).onUninstall('0x')).wait();
  assert.equal(await v.validateUserOp(op(acct.address, sig), HASH), 1n);
  assert.equal(await v.validateUserOp(op(acctB.address, sig), HASH), 0n, 'uninstalling one account leaves the other untouched');
});

/** ERC-1271 "not accepted": either the 0xffffffff sentinel or a revert (the ERC-7739 base reverts on malformed wrappers). */
async function assertRejected(promise, why) {
  let out;
  try { out = await promise; } catch { return; }
  assert.equal(out, '0xffffffff', why);
}

test('ERC-1271: a raw passkey signature over a hash is accepted only when the account itself is the sender (no cross-account replay)', async () => {
  await install();
  const sig = assertion(key, HASH);
  // The account vouches for its own pre-wrapped hash (ERC-7739 "safe caller" path).
  assert.equal(await v.connect(acct).isValidSignatureWithSender(acct.address, HASH, sig), '0x1626ba7e');
  // Any other original caller must go through the ERC-7739 nested-typed-data wrapping, so a raw signature is refused.
  await assertRejected(v.connect(acct).isValidSignatureWithSender(stranger.address, HASH, sig), 'raw signature replayed by another sender');
  // An account without a key never validates.
  await assertRejected(v.connect(stranger).isValidSignatureWithSender(stranger.address, HASH, sig), 'account without a key');
});
