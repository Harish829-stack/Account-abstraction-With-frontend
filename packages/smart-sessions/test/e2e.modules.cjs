// Local end-to-end test of the project's custom modules (v2, security-fixed) on official Nexus 1.3.3:
//   WebAuthnValidator, SocialRecoveryValidator, and the standalone SafeMultiSigUUPS admin wallet.
// Needs compiled artifacts in artifacts/contracts (npx hardhat compile) and a dev chain on :8545.
const path = require('path');
const crypto = require('crypto');
const { nx, ethers, ss, provider, funder, setup, sendOp, expect, ownerSigner, newAccount, summary, load, ART, deploy } = require('./harness.cjs');

const coder = ethers.AbiCoder.defaultAbiCoder();
const MODULE_TYPE_VALIDATOR = 1n;
const SENTINEL = '0x0000000000000000000000000000000000000001';
const P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551n;
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const call = (to, data, value = 0n) => ({ to, value, data });
const installCall = (account, module, initData) => call(account, ss.nexusIface.encodeFunctionData('installModule', [MODULE_TYPE_VALIDATOR, module, initData]));
async function uninstallCall(account, module) {
  const acc = new ethers.Contract(account, nx.accountIface, provider);
  const [list] = await acc.getValidatorsPaginated(SENTINEL, 20);
  const i = list.map((a) => a.toLowerCase()).indexOf(module.toLowerCase());
  const prev = i <= 0 ? SENTINEL : list[i - 1];
  return call(account, ss.nexusIface.encodeFunctionData('uninstallModule', [MODULE_TYPE_VALIDATOR, module, coder.encode(['address', 'bytes'], [prev, '0x'])]));
}
const increaseTime = async (s) => { await provider.send('evm_increaseTime', [s]); await provider.send('evm_mine', []); };
// precheck with staticCall so a reverting tx is never sent (keeps the NonceManager in sync)
const tryTx = async (p) => { try { const r = await (await p).wait(); return { ok: r.status === 1, why: 'mined' }; } catch (e) { return { ok: false, why: (e.revert?.name ?? e.shortMessage ?? String(e)).slice(0, 120) }; } };

// ---------- passkey helpers (real P-256 WebAuthn assertions) ----------
function newPasskey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, qx: '0x' + Buffer.from(jwk.x, 'base64url').toString('hex'), qy: '0x' + Buffer.from(jwk.y, 'base64url').toString('hex') };
}
function webauthnSign(pk, challengeHex, { flags = 0x05 } = {}) {
  const authData = Buffer.concat([crypto.createHash('sha256').update('localhost').digest(), Buffer.from([flags]), Buffer.from([0, 0, 0, 1])]);
  const clientDataJSON = `{"type":"webauthn.get","challenge":"${b64url(ethers.getBytes(challengeHex))}","origin":"http://localhost","crossOrigin":false}`;
  const msg = Buffer.concat([authData, crypto.createHash('sha256').update(clientDataJSON).digest()]);
  const sig = crypto.sign('sha256', msg, { key: pk.privateKey, dsaEncoding: 'ieee-p1363' });
  let r = BigInt('0x' + sig.subarray(0, 32).toString('hex')), s = BigInt('0x' + sig.subarray(32).toString('hex'));
  if (s > P256_N / 2n) s = P256_N - s;
  return coder.encode(['bytes32', 'bytes32', 'uint256', 'uint256', 'bytes', 'string'],
    [ethers.toBeHex(r, 32), ethers.toBeHex(s, 32), clientDataJSON.indexOf('"challenge":"'), clientDataJSON.indexOf('"type":"webauthn.get"'), authData, clientDataJSON]);
}
// ERC-7739 PersonalSign digest for an account (what a wallet signs for ERC-1271)
async function personalSignDigest(account, hash) {
  const d = await new ethers.Contract(account, ['function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])'], provider).eip712Domain();
  const dom = ethers.keccak256(coder.encode(['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
    [ethers.id('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'), ethers.id(d[1]), ethers.id(d[2]), d[3], d[4]]));
  const struct = ethers.keccak256(coder.encode(['bytes32', 'bytes32'], [ethers.id('PersonalSign(bytes prefixed)'), hash]));
  return ethers.keccak256(ethers.concat(['0x1901', dom, struct]));
}
async function isValid1271(account, hash, sig) {
  const c = new ethers.Contract(account, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], provider);
  // gasPrice > 0 so ERC-7739's eth_call-only "RPC" shortcut is not taken (on-chain behaviour)
  return c.isValidSignature(hash, sig, { from: await funder.getAddress(), gasPrice: 1_000_000_000n }).catch((e) => 'revert:' + (e.shortMessage ?? '').slice(0, 40));
}

(async () => {
  await setup();
  const wa = await deploy(load(path.join(ART, 'WebAuthnValidator.sol/WebAuthnValidator.json')));
  const MIN_DELAY = 3600n;
  const sr = await deploy(load(path.join(ART, 'SocialRecoveryValidator.sol/SocialRecoveryValidator.json')), [nx.NEXUS.K1_MEE_VALIDATOR, MIN_DELAY]);
  const srC = new ethers.Contract(sr, load(path.join(ART, 'SocialRecoveryValidator.sol/SocialRecoveryValidator.json')).abi, funder);
  const k1 = new ethers.Contract(nx.NEXUS.K1_MEE_VALIDATOR, nx.k1Iface, provider);
  const recipient = '0x000000000000000000000000000000000000bEEF';

  // ======================= WebAuthn =======================
  console.log('\n-- WebAuthnValidator --');
  const owner = ethers.Wallet.createRandom();
  const account = await newAccount(null, owner);
  const pk = newPasskey();
  expect('[deny] install with a point not on P-256', await sendOp(account, nx.OWNER_NONCE_KEY, [installCall(account, wa, coder.encode(['bytes32', 'bytes32'], [pk.qx, ethers.toBeHex(1n, 32)]))], ownerSigner(owner)), false);
  expect('owner installs passkey validator', await sendOp(account, nx.OWNER_NONCE_KEY, [installCall(account, wa, coder.encode(['bytes32', 'bytes32'], [pk.qx, pk.qy]))], ownerSigner(owner)), true);
  const WA_KEY = nx.validatorNonceKey(wa);
  expect('passkey-signed op: send 0.01 ETH', await sendOp(account, WA_KEY, [call(recipient, '0x', ethers.parseEther('0.01'))], async (h) => webauthnSign(pk, h)), true);
  expect('[deny] other passkey', await sendOp(account, WA_KEY, [call(recipient, '0x', 1n)], async (h) => webauthnSign(newPasskey(), h)), false);
  expect('[deny] user-verification flag missing (UP only)', await sendOp(account, WA_KEY, [call(recipient, '0x', 1n)], async (h) => webauthnSign(pk, h, { flags: 0x01 })), false);
  expect('[deny] signature for a different challenge', await sendOp(account, WA_KEY, [call(recipient, '0x', 1n)], async () => webauthnSign(pk, ethers.id('other'))), false);
  expect('[deny] malformed signature returns invalid (AA24, no revert)', await sendOp(account, WA_KEY, [call(recipient, '0x', 1n)], async () => '0x' + '11'.repeat(300)), false);

  // ERC-1271: same passkey on a second account must not be replayable across accounts
  const owner2 = ethers.Wallet.createRandom();
  const account2 = await newAccount(null, owner2);
  await sendOp(account2, nx.OWNER_NONCE_KEY, [installCall(account2, wa, coder.encode(['bytes32', 'bytes32'], [pk.qx, pk.qy]))], ownerSigner(owner2));
  const msgHash = ethers.hashMessage('login nonce 42');
  const sigA = ethers.concat([wa, webauthnSign(pk, await personalSignDigest(account, msgHash))]);
  expect('ERC-1271 (ERC-7739 PersonalSign) valid on account A', { ok: (await isValid1271(account, msgHash, sigA)) === '0x1626ba7e', why: await isValid1271(account, msgHash, sigA) }, true);
  expect('[deny] same signature replayed on account B (same passkey)', { ok: (await isValid1271(account2, msgHash, sigA)) === '0x1626ba7e', why: await isValid1271(account2, msgHash, sigA) }, false);
  const rawSig = ethers.concat([wa, webauthnSign(pk, msgHash)]);
  expect('[deny] raw-hash signature (v1 behaviour) rejected', { ok: (await isValid1271(account, msgHash, rawSig)) === '0x1626ba7e', why: await isValid1271(account, msgHash, rawSig) }, false);
  expect('owner uninstalls passkey validator', await sendOp(account, nx.OWNER_NONCE_KEY, [await uninstallCall(account, wa)], ownerSigner(owner)), true);
  expect('[deny] passkey after uninstall', await sendOp(account, WA_KEY, [call(recipient, '0x', 1n)], async (h) => webauthnSign(pk, h)), false);

  // ======================= Social recovery =======================
  console.log('\n-- SocialRecoveryValidator --');
  const o = ethers.Wallet.createRandom();
  const acc = await newAccount(null, o);
  const guardians = [0, 1, 2].map(() => ethers.Wallet.createRandom().connect(provider));
  for (const g of guardians) await (await funder.sendTransaction({ to: g.address, value: ethers.parseEther('1') })).wait();
  const gc = (g) => srC.connect(g);
  const newOwner = ethers.Wallet.createRandom();
  const SR_KEY = nx.validatorNonceKey(sr);
  const recoverCall = [call(nx.NEXUS.K1_MEE_VALIDATOR, nx.k1Iface.encodeFunctionData('transferOwnership', [newOwner.address]))];
  const recoverSig = (who) => async (h) => ethers.concat([coder.encode(['address'], [newOwner.address]), await who.signMessage(ethers.getBytes(h))]);
  const initData = (delay) => coder.encode(['address[]', 'uint16', 'uint48'], [guardians.map((g) => g.address), 2, delay]);

  expect('[deny] install with delay below MIN_DELAY', await sendOp(acc, nx.OWNER_NONCE_KEY, [installCall(acc, sr, initData(60))], ownerSigner(o)), false);
  expect('owner installs recovery (3 guardians, threshold 2, delay 1h)', await sendOp(acc, nx.OWNER_NONCE_KEY, [installCall(acc, sr, initData(Number(MIN_DELAY)))], ownerSigner(o)), true);
  expect('guardian 1 approves', await tryTx(gc(guardians[0]).approveRecovery(acc, newOwner.address)), true);
  expect('[deny] recovery with 1/2 approvals', await sendOp(acc, SR_KEY, recoverCall, recoverSig(newOwner)), false);
  await increaseTime(7200); // old approval ages; v1 would start the delay at the first approval
  expect('guardian 2 approves (threshold reached → delay starts now)', await tryTx(gc(guardians[1]).approveRecovery(acc, newOwner.address)), true);
  const r1 = await sendOp(acc, SR_KEY, recoverCall, recoverSig(newOwner));
  expect('[deny] before the delay (validAfter, AA22) even though approval #1 is 2h old', r1, false);
  await increaseTime(Number(MIN_DELAY) + 1);
  expect('[deny] any other calldata (v1 gave newOwner full power)', await sendOp(acc, SR_KEY, [call(recipient, '0x', 1n)], recoverSig(newOwner)), false);
  expect('[deny] signed by someone other than newOwner', await sendOp(acc, SR_KEY, recoverCall, recoverSig(ethers.Wallet.createRandom())), false);
  expect('recovery op: transferOwnership(newOwner)', await sendOp(acc, SR_KEY, recoverCall, recoverSig(newOwner)), true);
  expect('K1 owner is now newOwner', { ok: (await k1.getOwner(acc)).toLowerCase() === newOwner.address.toLowerCase(), why: await k1.getOwner(acc) }, true);
  expect('[deny] replay recovery (request consumed)', await sendOp(acc, SR_KEY, recoverCall, recoverSig(newOwner)), false);
  expect('newOwner signs normal owner op', await sendOp(acc, nx.OWNER_NONCE_KEY, [call(recipient, '0x', 1n)], ownerSigner(newOwner)), true);
  expect('[deny] old owner', await sendOp(acc, nx.OWNER_NONCE_KEY, [call(recipient, '0x', 1n)], ownerSigner(o)), false);

  // cancel + stale approvals
  const attacker = ethers.Wallet.createRandom();
  await (await gc(guardians[0]).approveRecovery(acc, attacker.address)).wait();
  await (await gc(guardians[1]).approveRecovery(acc, attacker.address)).wait();
  expect('owner cancels pending recovery', await sendOp(acc, nx.OWNER_NONCE_KEY, [call(sr, srC.interface.encodeFunctionData('cancelRecovery'))], ownerSigner(newOwner)), true);
  await increaseTime(Number(MIN_DELAY) + 1);
  const atkCall = [call(nx.NEXUS.K1_MEE_VALIDATOR, nx.k1Iface.encodeFunctionData('transferOwnership', [attacker.address]))];
  const atkSig = async (h) => ethers.concat([coder.encode(['address'], [attacker.address]), await attacker.signMessage(ethers.getBytes(h))]);
  expect('[deny] cancelled request', await sendOp(acc, SR_KEY, atkCall, atkSig), false);
  await (await gc(guardians[0]).approveRecovery(acc, attacker.address)).wait();
  await (await gc(guardians[1]).approveRecovery(acc, attacker.address)).wait();
  expect('owner uninstalls + reinstalls recovery', await sendOp(acc, nx.OWNER_NONCE_KEY, [await uninstallCall(acc, sr), installCall(acc, sr, initData(Number(MIN_DELAY)))], ownerSigner(newOwner)), true);
  await increaseTime(Number(MIN_DELAY) + 1);
  expect('[deny] approvals from before reinstall', await sendOp(acc, SR_KEY, atkCall, atkSig), false);
  const isv = await isValid1271(acc, ethers.id('x'), ethers.concat([sr, '0x' + '00'.repeat(97)]));
  expect('[deny] ERC-1271 through recovery validator', { ok: isv === '0x1626ba7e', why: isv }, false);

  // ======================= Multisig =======================
  console.log('\n-- SafeMultiSigUUPS (admin wallet) --');
  const msArt = load(path.join(ART, 'multisig/Multisig.sol/SafeMultiSigUUPS.json'));
  const impl = await deploy(msArt);
  const fac = new ethers.Contract(await deploy(load(path.join(ART, 'multisig/MultisigFactory.sol/SafeMultiSigFactory.json')), [impl]), load(path.join(ART, 'multisig/MultisigFactory.sol/SafeMultiSigFactory.json')).abi, funder);
  const owners = [0, 1, 2].map(() => ethers.Wallet.createRandom());
  const guardian = ethers.Wallet.createRandom().connect(provider);
  await (await funder.sendTransaction({ to: guardian.address, value: ethers.parseEther('1') })).wait();
  const salt = ethers.id('ms-test');
  const msAddr = await fac.computeAddress(owners.map((w) => w.address), 2, guardian.address, salt);
  await (await fac.createWallet(owners.map((w) => w.address), 2, guardian.address, salt)).wait();
  await (await funder.sendTransaction({ to: msAddr, value: ethers.parseEther('1') })).wait();
  const ms = new ethers.Contract(msAddr, msArt.abi, funder);
  async function exec(to, data, value = 0n, signers = owners.slice(0, 2), requireSuccess = true) {
    const h = await ms.getTransactionHash(to, value, data, 0, await ms.nonce());
    const sigs = [...signers].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1)).map((w) => {
      const s = w.signingKey.sign(h);
      const sv = BigInt(s.s) | (s.v === 28 ? 1n << 255n : 0n);
      return ethers.concat([s.r, ethers.toBeHex(sv, 32), '0x00']);
    });
    const args = [to, value, data, 0, ethers.concat(sigs), requireSuccess];
    try { await ms.execTransaction.staticCall(...args); } catch (e) { return { ok: false, why: (e.revert?.name ?? e.shortMessage ?? '').slice(0, 120) }; }
    return tryTx(ms.execTransaction(...args));
  }
  const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
  const implOf = async () => ethers.getAddress('0x' + (await provider.getStorage(msAddr, IMPL_SLOT)).slice(26));
  expect('2-of-3 transfer', await exec(recipient, '0x', 1000n), true);
  expect('[deny] 1 signature for threshold 2', await exec(recipient, '0x', 1n, owners.slice(0, 1)), false);
  const impl2 = await deploy(msArt);
  expect('[deny] direct upgradeToAndCall bypassing the timelock (v1 bug)', await exec(msAddr, ms.interface.encodeFunctionData('upgradeToAndCall', [impl2, '0x'])), false);
  expect('propose upgrade', await exec(msAddr, ms.interface.encodeFunctionData('proposeUpgrade', [impl2])), true);
  await increaseTime(60 * 60);
  expect('[deny] execute after 1h (timelock is now 2 days)', await exec(msAddr, ms.interface.encodeFunctionData('executeUpgrade')), false);
  expect('guardian vetoes', await tryTx(ms.connect(guardian).vetoUpgrade()), true);
  await increaseTime(2 * 86400);
  expect('[deny] execute vetoed upgrade', await exec(msAddr, ms.interface.encodeFunctionData('executeUpgrade')), false);
  expect('propose again', await exec(msAddr, ms.interface.encodeFunctionData('proposeUpgrade', [impl2])), true);
  await increaseTime(2 * 86400 + 1);
  expect('execute after 2 days', await exec(msAddr, ms.interface.encodeFunctionData('executeUpgrade')), true);
  expect('implementation slot updated', { ok: (await implOf()).toLowerCase() === impl2.toLowerCase(), why: await implOf() }, true);
  const g2 = ethers.Wallet.createRandom();
  expect('owners propose guardian removal (timelocked)', await exec(msAddr, ms.interface.encodeFunctionData('setGuardian', [ethers.ZeroAddress])), true);
  expect('[deny] apply guardian change immediately', await exec(msAddr, ms.interface.encodeFunctionData('applyGuardianChange')), false);
  expect('guardian vetoes its own removal', await tryTx(ms.connect(guardian).vetoGuardianChange()), true);
  expect('owners propose guardian replacement', await exec(msAddr, ms.interface.encodeFunctionData('setGuardian', [g2.address])), true);
  await increaseTime(2 * 86400 + 1);
  expect('apply guardian change after 2 days', await exec(msAddr, ms.interface.encodeFunctionData('applyGuardianChange')), true);
  expect('guardian is the new one', { ok: (await ms.upgradeGuardian()).toLowerCase() === g2.address.toLowerCase(), why: await ms.upgradeGuardian() }, true);

  summary();
})().catch((e) => { console.error(e); process.exit(2); });
