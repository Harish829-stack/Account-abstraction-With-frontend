// Local end-to-end test: the project's Nexus 1.2.1 (compiled artifacts) + the canonical SmartSessions v1
// contracts (canonical-deployments.json, deployed through the Safe Singleton Factory exactly as on mainnet).
//
//   1) from the repo root:  npx hardhat node            (any dev chain on :8545 works)
//   2) npx hardhat compile  (once, so artifacts/ exists)
//   3) node packages/smart-sessions/test/e2e.local.cjs
//
// Env overrides: RPC_URL, ARTIFACTS_DIR (repo artifacts/contracts), ENTRYPOINT_ARTIFACT.
const path = require('path');
const { ethers } = require('ethers');
const fs = require('fs');
const ss = require('..');
const { factory: SAFE_FACTORY, contracts: CANON } = require('../canonical-deployments.json');
const REPO = path.resolve(__dirname, '../../..');
const ART = process.env.ARTIFACTS_DIR ?? path.join(REPO, 'artifacts/contracts');
const EP_ART = process.env.ENTRYPOINT_ARTIFACT ?? path.join(REPO, 'node_modules/@account-abstraction/contracts/artifacts/EntryPoint.json');
const load = (p) => { const d = JSON.parse(fs.readFileSync(p)); return { abi: d.abi, bytecode: d.bytecode.object ?? d.bytecode }; };
// Runtime code of the deterministic-deployment proxy used by the Safe Singleton Factory.
const SAFE_FACTORY_CODE = '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL ?? 'http://127.0.0.1:8545');
// hardhat default accounts #1 and #2
const bundler = new ethers.NonceManager(new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', provider)); bundler.address = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address;
const funder = new ethers.NonceManager(new ethers.Wallet('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', provider));
async function deploy(art, args = []) { const c = await new ethers.ContractFactory(art.abi, art.bytecode, funder).deploy(...args); await c.waitForDeployment(); return c.getAddress(); }
async function setup() {
  // EntryPoint v0.7 at its canonical address
  if ((await provider.getCode(ss.ADDRESSES.ENTRY_POINT_V07)) === '0x') {
    const tmp = await deploy(load(EP_ART));
    await provider.send('hardhat_setCode', [ss.ADDRESSES.ENTRY_POINT_V07, await provider.getCode(tmp)]);
  }
  if ((await provider.getCode(SAFE_FACTORY)) === '0x') await provider.send('hardhat_setCode', [SAFE_FACTORY, SAFE_FACTORY_CODE]);
  for (const c of CANON) if ((await provider.getCode(c.address)) === '0x') await (await funder.sendTransaction({ to: SAFE_FACTORY, data: ethers.concat([c.salt, c.initCode]) })).wait();
  // the project's stack, as scripts/deployNexus.ts does it
  const signerAddr = await funder.getAddress();
  const k1 = await deploy(load(path.join(ART, 'modules/validators/K1Validator.sol/K1Validator.json')));
  const impl = await deploy(load(path.join(ART, 'Nexus.sol/Nexus.json')), [ss.ADDRESSES.ENTRY_POINT_V07, k1, signerAddr]);
  const skv = await deploy(load(path.join(ART, 'SessionKeyValidator.sol/SessionKeyValidator.json')));
  const boot = await deploy(load(path.join(ART, 'utils/NexusBootstrap.sol/NexusBootstrap.json')), [skv, '0x']);
  const factory = await deploy(load(path.join(ART, 'factory/K1ValidatorFactory.sol/K1ValidatorFactory.json')), [impl, signerAddr, k1, boot, ethers.ZeroAddress]);
  return { factory, tokenArt: load(path.join(ART, 'mocks/MockToken.sol/MockToken.json')) };
}
const owner = ethers.Wallet.createRandom();
const agent = ethers.Wallet.createRandom();
const recipient = '0x000000000000000000000000000000000000bEEF';
const stranger = '0x000000000000000000000000000000000000dEaD';
const EP = new ethers.Contract(ss.ADDRESSES.ENTRY_POINT_V07, [
  'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops,address beneficiary)',
  'function getUserOpHash((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature) op) view returns (bytes32)',
  'function getNonce(address sender,uint192 key) view returns (uint256)',
  'event UserOperationEvent(bytes32 indexed userOpHash,address indexed sender,address indexed paymaster,uint256 nonce,bool success,uint256 actualGasCost,uint256 actualGasUsed)',
  'event UserOperationRevertReason(bytes32 indexed userOpHash,address indexed sender,uint256 nonce,bytes revertReason)','error FailedOp(uint256 opIndex,string reason)', 'error FailedOpWithRevert(uint256 opIndex,string reason,bytes inner)'], bundler);
const SSI = new ethers.Interface(['error PolicyViolation(bytes32 permissionId,address policy)', 'error NoPoliciesSet(bytes32 permissionId)', 'error InvalidPermissionId(bytes32 permissionId)', 'error InvalidSelfCall()', 'error InvalidTarget()']);
const pad16 = (v) => ethers.zeroPadValue(ethers.toBeHex(v), 16);
let results = [];
async function sendOp(account, key, calls, signFn) {
  const nonce = await EP.getNonce(account, key);
  const op = { sender: account, nonce, initCode: '0x', callData: ss.encodeExecute(calls), accountGasLimits: ethers.concat([pad16(2_000_000n), pad16(3_000_000n)]), preVerificationGas: 100_000n, gasFees: ethers.concat([pad16(1n), pad16(5_000_000_000n)]), paymasterAndData: '0x', signature: '0x' };
  const hash = await EP.getUserOpHash(op);
  op.signature = await signFn(hash);
  try { await EP.handleOps.staticCall([op], bundler.address); }
  catch (e) {
    const d = e.revert ? e.revert : null; let why = d ? `${d.name} ${d.args?.[1] ?? ''}` : e.shortMessage;
    if (d?.name === 'FailedOpWithRevert') { try { const inner = SSI.parseError(d.args[2]); why = `${d.args[1]} → ${inner.name}${inner.args.policy ? ' (' + policyName(inner.args.policy) + ')' : ''}`; } catch {} }
    return { ok: false, why };
  }
  const tx = await EP.handleOps([op], bundler.address); const r = await tx.wait();
  const ev = r.logs.map((l) => { try { return EP.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === 'UserOperationEvent');
  const rr = r.logs.map((l) => { try { return EP.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === 'UserOperationRevertReason');
  return { ok: ev.args.success, why: ev.args.success ? `executed (gasUsed ${ev.args.actualGasUsed})` : 'execution reverted ' + (rr ? rr.args.revertReason : '') };
}
const policyName = (a) => Object.entries(ss.ADDRESSES).find(([, v]) => v.toLowerCase() === a.toLowerCase())?.[0] ?? a;
const ownerSign = async (h) => owner.signMessage(ethers.getBytes(h));
const agentSign = (pid) => async (h) => ss.encodeUseSignature(pid, await ss.signUserOpHashForSession(h, agent));
function expect(name, res, wantOk) { const pass = res.ok === wantOk; results.push(pass); console.log(`${pass ? 'PASS' : 'FAIL'} ${name} — ${res.why}`); }

(async () => {
  // their account, created the same way the frontend does
  const { factory: facAddr, tokenArt } = await setup();
  const fac = new ethers.Contract(facAddr, ['function createAccount(address,uint256,address[],uint8) payable returns (address)', 'function computeAccountAddress(address,uint256,address[],uint8) view returns (address)'], funder);
  const account = await fac.computeAccountAddress(owner.address, 1, [], 0);
  await (await fac.createAccount(owner.address, 1, [], 0)).wait();
  await (await funder.sendTransaction({ to: account, value: ethers.parseEther('5') })).wait();
  // a token
  const token = await new ethers.ContractFactory(tokenArt.abi, tokenArt.bytecode, funder).deploy('Test USD', 'TUSD'); await token.waitForDeployment();
  await (await token.mint(account, 1000n)).wait();
  const transferSel = token.interface.getFunction('transfer').selector;

  const now = (await provider.getBlock('latest')).timestamp;
  const session = ss.buildSession({
    agent: agent.address, salt: ss.randomSalt(), account,
    actions: [
      { target: recipient, selector: ss.NATIVE_TRANSFER_SELECTOR, policies: [ss.policies.valueLimit(ethers.parseEther('0.03')), ss.policies.usageLimit(2n), ss.policies.timeFrame({ validUntil: now + 3600 })] },
      { target: await token.getAddress(), selector: transferSel, policies: [
        ss.policies.uniAction({ rules: [
          { condition: ss.ParamCondition.EQUAL, offset: ss.arg(1), ref: recipient },
          { condition: ss.ParamCondition.LESS_THAN_OR_EQUAL, offset: ss.arg(2), ref: 50n },
        ] }),
        ss.policies.spendingLimits([{ token: await token.getAddress(), limit: 100n }]),
        ss.policies.timeFrame({ validUntil: now + 3600 }),
      ] },
    ],
  });
  const pid = ss.getPermissionId(session);

  // guards in buildSession
  for (const [n, f] of [['self target', () => ss.buildSession({ agent: agent.address, salt: ss.randomSalt(), account, actions: [{ target: account, selector: '0x9517e29f', policies: [ss.policies.usageLimit(1n)] }] })],
    ['no policies', () => ss.buildSession({ agent: agent.address, salt: ss.randomSalt(), actions: [{ target: recipient, selector: '0xffffffff', policies: [] }] })],
    ['sudo without allowSudo', () => ss.buildSession({ agent: agent.address, salt: ss.randomSalt(), actions: [{ target: recipient, selector: '0xffffffff', policies: [ss.policies.sudo()] }] })],
    ['missing salt', () => ss.buildSession({ agent: agent.address, actions: [{ target: recipient, selector: '0xffffffff', policies: [ss.policies.usageLimit(1n)] }] })]]) {
    let threw = false; try { f(); } catch { threw = true; } expect(`buildSession rejects ${n}`, { ok: threw, why: threw ? 'threw' : 'accepted' }, true);
  }

  const K1_KEY = 0n;
  expect('owner: install SmartSessions + enableSessions in one op', await sendOp(account, K1_KEY, [ss.installSmartSessionsCall(account), ss.enableSessionsCall([session])], ownerSign), true);
  const smart = new ethers.Contract(ss.ADDRESSES.SMART_SESSIONS, ss.smartSessionsIface, provider);
  expect('permission enabled on-chain', { ok: await smart.isPermissionEnabled(pid, account), why: pid }, true);

  const KEY = ss.smartSessionsNonceKey();
  const tok = await token.getAddress();
  const xfer = (to, amt) => ({ to: tok, value: 0n, data: token.interface.encodeFunctionData('transfer', [to, amt]) });
  expect('agent: native 0.01 ETH to recipient', await sendOp(account, KEY, [{ to: recipient, value: ethers.parseEther('0.01') }], agentSign(pid)), true);
  expect('agent: token.transfer(recipient, 40)', await sendOp(account, KEY, [xfer(recipient, 40n)], agentSign(pid)), true);
  expect('agent: batch [token 40, native 0.01]', await sendOp(account, KEY, [xfer(recipient, 40n), { to: recipient, value: ethers.parseEther('0.01') }], agentSign(pid)), true);
  expect('[deny] token 30 more (cumulative 110 > 100)', await sendOp(account, KEY, [xfer(recipient, 30n)], agentSign(pid)), false);
  expect('[deny] token to stranger (arg rule 1)', await sendOp(account, KEY, [xfer(stranger, 1n)], agentSign(pid)), false);
  expect('[deny] token amount 60 (arg rule 2 ≤ 50)', await sendOp(account, KEY, [xfer(recipient, 60n)], agentSign(pid)), false);
  expect('[deny] native 3rd use (usage limit 2)', await sendOp(account, KEY, [{ to: recipient, value: 1n }], agentSign(pid)), false);
  expect('[deny] self-call installModule', await sendOp(account, KEY, [{ to: account, value: 0n, data: ss.nexusIface.encodeFunctionData('installModule', [1n, agent.address, '0x']) }], agentSign(pid)), false);
  expect('[deny] call into SmartSessions (enable more for itself)', await sendOp(account, KEY, [ss.enableSessionsCall([session])], agentSign(pid)), false);
  expect('[deny] EIP-191 (personal_sign) session signature', await sendOp(account, KEY, [xfer(recipient, 1n)], async (h) => ss.encodeUseSignature(pid, await agent.signMessage(ethers.getBytes(h)))), false);
  const intruder = ethers.Wallet.createRandom();
  expect('[deny] other key with this permissionId', await sendOp(account, KEY, [xfer(recipient, 1n)], async (h) => ss.encodeUseSignature(pid, intruder.signingKey.sign(h).serialized)), false);
  const probs = ss.checkCallsAgainstSession(session, [xfer(stranger, 1n), { to: account, data: '0x12345678' }, { to: recipient, value: 1n }], account);
  expect('off-chain check flags self-call + unknown selector, passes allowlisted', { ok: probs.length === 2 && probs.some((p) => p.includes('self-call')), why: JSON.stringify(probs) }, true);
  const isValid = new ethers.Contract(account, ['function isValidSignature(bytes32,bytes) view returns (bytes4)'], provider);
  const h = ethers.id('permit'); const s1 = agent.signingKey.sign(h).serialized;
  const r1 = await isValid.isValidSignature(h, ethers.concat([ss.ADDRESSES.SMART_SESSIONS, pid, s1])).catch(() => 'revert');
  expect('[deny] ERC-1271 via SmartSessions with agent key', { ok: r1 === '0x1626ba7e', why: r1 }, false);
  expect('owner: removeSession', await sendOp(account, K1_KEY, [ss.removeSessionCall(pid)], ownerSign), true);
  expect('[deny] agent after removeSession', await sendOp(account, KEY, [xfer(recipient, 1n)], agentSign(pid)), false);
  console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed; token balance recipient=${await token.balanceOf(recipient)}`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
