// Shared harness for the local end-to-end tests (e2e.local.cjs, e2e.scopes.cjs).
// Deploys EntryPoint v0.7, the canonical SmartSessions contracts (Safe Singleton Factory) and the official
// Biconomy Nexus 1.3.3 stack (deterministic deployer, nexus-deployments.json) at their mainnet addresses,
// on any dev chain (default http://127.0.0.1:8545).
//
// Env overrides: RPC_URL, ARTIFACTS_DIR (repo artifacts/contracts), ENTRYPOINT_ARTIFACT.
const path = require('path');
const { ethers } = require('ethers');
const fs = require('fs');
const ss = require('..');
const { factory: SAFE_FACTORY, contracts: CANON } = require('../canonical-deployments.json');
const { factory: ARACHNID, contracts: NEXUS_CONTRACTS } = require('../nexus-deployments.json');
const { contracts: PROJECT } = require('../project-deployments.json');
const nx = require('../nexus.js');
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
  for (const c of [...CANON, ...PROJECT]) if ((await provider.getCode(c.address)) === '0x') await (await funder.sendTransaction({ to: SAFE_FACTORY, data: ethers.concat([c.salt, c.initCode]) })).wait();
  // official Nexus 1.3.3 at its canonical addresses
  if ((await provider.getCode(ARACHNID)) === '0x') await provider.send('hardhat_setCode', [ARACHNID, SAFE_FACTORY_CODE]);
  for (const c of NEXUS_CONTRACTS) {
    if ((await provider.getCode(c.address)) !== '0x') continue;
    const r = await (await funder.sendTransaction({ to: ARACHNID, data: ethers.concat([c.salt, c.initCode]), gasLimit: 15_000_000n })).wait();
    if ((await provider.getCode(c.address, r.blockNumber)) === '0x') throw new Error(`${c.name} did not deploy at ${c.address}`);
  }
  return { factory: nx.NEXUS.FACTORY, tokenArt: load(path.join(ART, 'mocks/MockToken.sol/MockToken.json')) };
}
const EP = new ethers.Contract(ss.ADDRESSES.ENTRY_POINT_V07, [
  'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops,address beneficiary)',
  'function getUserOpHash((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature) op) view returns (bytes32)',
  'function getNonce(address sender,uint192 key) view returns (uint256)',
  'event UserOperationEvent(bytes32 indexed userOpHash,address indexed sender,address indexed paymaster,uint256 nonce,bool success,uint256 actualGasCost,uint256 actualGasUsed)',
  'event UserOperationRevertReason(bytes32 indexed userOpHash,address indexed sender,uint256 nonce,bytes revertReason)','error FailedOp(uint256 opIndex,string reason)', 'error FailedOpWithRevert(uint256 opIndex,string reason,bytes inner)'], bundler);
const SSI = new ethers.Interface(['error PolicyViolation(bytes32 permissionId,address policy)', 'error NoPoliciesSet(bytes32 permissionId)', 'error InvalidPermissionId(bytes32 permissionId)', 'error InvalidSelfCall()', 'error InvalidTarget()']);
const pad16 = (v) => ethers.zeroPadValue(ethers.toBeHex(v), 16);
const results = [];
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
  // Explicit limit: estimateGas on handleOps can exceed the EIP-7825 per-tx cap (16.7M) on newer dev chains.
  const tx = await EP.handleOps([op], bundler.address, { gasLimit: 15_000_000n }); const r = await tx.wait();
  const ev = r.logs.map((l) => { try { return EP.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === 'UserOperationEvent');
  const rr = r.logs.map((l) => { try { return EP.interface.parseLog(l); } catch { return null; } }).find((x) => x?.name === 'UserOperationRevertReason');
  return { ok: ev.args.success, why: ev.args.success ? `executed (gasUsed ${ev.args.actualGasUsed})` : 'execution reverted ' + (rr ? rr.args.revertReason : '') };
}
const policyName = (a) => Object.entries(ss.ADDRESSES).find(([, v]) => v.toLowerCase() === a.toLowerCase())?.[0] ?? a;
function expect(name, res, wantOk) { const pass = res.ok === wantOk; results.push(pass); console.log(`${pass ? 'PASS' : 'FAIL'} ${name} — ${res.why}`); }


const ownerSigner = (owner) => async (h) => owner.signMessage(ethers.getBytes(h));
const agentSigner = (agent, pid) => async (h) => ss.encodeUseSignature(pid, await ss.signUserOpHashForSession(h, agent));
async function newAccount(_factoryAddr, owner, eth = '5') {
  const account = await nx.computeAccountAddress(provider, owner.address, 1n);
  const { factory, factoryData } = nx.getFactoryArgs(owner.address, 1n);
  await (await funder.sendTransaction({ to: factory, data: factoryData })).wait();
  await (await funder.sendTransaction({ to: account, value: ethers.parseEther(eth) })).wait();
  return account;
}
function summary() { console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`); process.exit(results.every(Boolean) ? 0 : 1); }
module.exports = { nx, ethers, ss, provider, funder, bundler, EP, setup, sendOp, expect, results, ownerSigner, agentSigner, newAccount, summary, load, ART, deploy };
