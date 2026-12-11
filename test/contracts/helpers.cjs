// Shared helpers for the custom-contract tests (node:test + ethers against a throwaway Hardhat chain on :8545).
// Needs compiled artifacts (npx hardhat compile). Run via scripts/run-contract-tests.sh.
const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const REPO = path.resolve(__dirname, '../..');
const ART = process.env.ARTIFACTS_DIR ?? path.join(REPO, 'artifacts/contracts');
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL ?? 'http://127.0.0.1:8545', undefined, { cacheTimeout: -1 });

/** Hardhat dev accounts #0.. (public test mnemonic: never holds value). */
const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
];
const signers = KEYS.map((k) => new ethers.NonceManager(new ethers.Wallet(k, provider)));
for (const [i, s] of signers.entries()) s.address = new ethers.Wallet(KEYS[i]).address;

function load(rel, name) {
  const file = path.join(ART, rel, `${name ?? path.basename(rel, '.sol')}.json`);
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { abi: d.abi, bytecode: typeof d.bytecode === 'object' ? d.bytecode.object : d.bytecode };
}
async function deploy(art, args = [], signer = signers[0]) {
  const c = await new ethers.ContractFactory(art.abi, art.bytecode, signer).deploy(...args);
  await c.waitForDeployment();
  return c;
}
const loadEntryPoint = () => {
  const d = JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules/@account-abstraction/contracts/artifacts/EntryPoint.json'), 'utf8'));
  return { abi: d.abi, bytecode: d.bytecode.object ?? d.bytecode };
};

/** Chain snapshot / revert so each test starts from the same state. */
async function snapshot() { return provider.send('evm_snapshot', []); }
async function revert(id) { await provider.send('evm_revert', [id]); for (const s of signers) s.reset(); }
async function increaseTime(seconds) {
  await provider.send('evm_increaseTime', [seconds]);
  await provider.send('evm_mine', []);
}
async function now() { return (await provider.getBlock('latest')).timestamp; }

// Errors the OpenZeppelin / ERC-4337 base contracts raise; project-specific ones are passed per call.
const COMMON_ERRORS = new ethers.Interface([
  'error OwnableUnauthorizedAccount(address account)', 'error OwnableInvalidOwner(address owner)',
  'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
  'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
  'error SafeERC20FailedOperation(address token)', 'error ReentrancyGuardReentrantCall()',
  'error FailedOp(uint256 opIndex, string reason)', 'error FailedOpWithRevert(uint256 opIndex, string reason, bytes inner)',
]);
/** Hardhat 3's node nests revert data in error.data.data, which ethers v6 does not read: decode it ourselves. */
function revertText(e, ifaces = []) {
  const raw = [e.data, e.info?.error?.data?.data, e.info?.error?.data, e.error?.data?.data, e.error?.data].find((d) => typeof d === 'string' && d.startsWith('0x') && d.length >= 10);
  const parts = [e.reason, e.shortMessage];
  if (raw) {
    parts.push(raw);
    if (raw.startsWith('0x08c379a0')) parts.push(ethers.AbiCoder.defaultAbiCoder().decode(['string'], `0x${raw.slice(10)}`)[0]);
    else if (raw.startsWith('0x4e487b71')) parts.push(`Panic(${ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], `0x${raw.slice(10)}`)[0]})`);
    else for (const i of [...ifaces, COMMON_ERRORS]) { const p = i.parseError(raw); if (p) { parts.push(`${p.name}(${p.args.join(',')})`); break; } }
  }
  if (!parts.some(Boolean)) parts.push(String(e?.message ?? e)); // non-RPC failures (e.g. a TypeError in a test) must not look like an empty revert
  return parts.filter(Boolean).join(' | ');
}
/** Asserts that `promise` rejects and that its decoded revert reason / custom error contains `text` (when given). */
async function expectRevert(promise, text, ...ifaces) {
  const assert = require('node:assert/strict');
  try { await promise; } catch (e) {
    for (const sg of signers) sg.reset(); // a failed send still advanced the NonceManager counter
    const hay = revertText(e, ifaces);
    if (text) assert.ok(hay.includes(text), `expected revert containing "${text}", got: ${hay}`);
    return hay;
  }
  assert.fail(`expected revert${text ? ` containing "${text}"` : ''}, but the call succeeded`);
}
const wallets = KEYS.map((k) => new ethers.Wallet(k));
module.exports = { ethers, provider, signers, wallets, load, deploy, loadEntryPoint, snapshot, revert, increaseTime, now, expectRevert, REPO };
