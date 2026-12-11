// ABI-wide access-control sweep (Trail of Bits mistake #1: "anyone can call a fund-moving function"). For every custom
// contract this calls every state-changing function as an unrelated account, with zero/benign arguments, and requires a
// revert. New functions are covered automatically: a function that is intentionally public must be added to PUBLIC below.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, signers, load, deploy, snapshot, revert, loadEntryPoint } = require('./helpers.cjs');

const [owner, , attacker, fakeEp] = signers;
// Functions that are public BY DESIGN (anyone may call). Everything else must reject a stranger.
const PUBLIC = {
  MultiTokenPaymaster: new Set(['deposit'].filter(() => false)), // owner-only; receive() is the only open door and only accepts ETH
  SocialRecoveryValidator: new Set(['approveRecovery', 'revokeRecovery', 'cancelRecovery', 'onInstall', 'onUninstall', 'validateUserOp']), // keyed by msg.sender / guardian-checked
  SafeMultiSigUUPS: new Set(['execTransaction', 'approveHash', 'revokeApproveHash', 'vetoUpgrade', 'vetoGuardianChange', 'initialize', 'executeUpgrade', 'upgradeToAndCall']),
  SafeMultiSigFactory: new Set(['createWallet']),
  CREATE3Factory: new Set(['deploy']),
  WebAuthnValidator: new Set(['onInstall', 'onUninstall', 'validateUserOp']),
  RecipientAllowlistPolicy: new Set(['initializeWithMultiplexer']),
};
let snap;
test.beforeEach(async () => { snap = await snapshot(); });
test.afterEach(async () => { await revert(snap); });

function zeroArgs(inputs) {
  return inputs.map((i) => {
    if (i.type === 'address') return ethers.Wallet.createRandom().address;
    if (i.type.startsWith('uint') || i.type.startsWith('int')) return 1n;
    if (i.type === 'bool') return true;
    if (i.type === 'bytes' || i.type.startsWith('bytes') && i.type !== 'bytes32') return '0x';
    if (i.type === 'bytes32') return ethers.ZeroHash;
    if (i.type === 'string') return 'x';
    if (i.type.endsWith('[]')) return [];
    if (i.type === 'tuple') return Object.fromEntries(i.components.map((c, k) => [c.name || `f${k}`, zeroArgs([c])[0]]));
    return undefined;
  });
}
async function sweep(name, c, allowed) {
  const rejected = [];
  for (const f of c.interface.fragments.filter((x) => x.type === 'function' && x.stateMutability !== 'view' && x.stateMutability !== 'pure')) {
    if (allowed.has(f.name)) continue;
    let args;
    try { args = zeroArgs(f.inputs); } catch { continue; }
    let reverted = false;
    try { await c.connect(attacker)[f.format('sighash')].staticCall(...args); } catch { reverted = true; }
    assert.ok(reverted, `${name}.${f.name} must reject an unrelated caller (add to PUBLIC only if it is open by design)`);
    rejected.push(f.name);
  }
  return rejected;
}

test('every state-changing function of every custom contract rejects an unrelated caller', async () => {
  const ep = await deploy(loadEntryPoint());
  const nativeFeed = await deploy(load('mocks/MockControllableAggregator.sol'), [2000n * 10n ** 8n, 8]);
  const targets = [
    ['MultiTokenPaymaster', await deploy(load('Erc20Paymaster.sol', 'MultiTokenPaymaster'), [owner.address, await ep.getAddress(), await nativeFeed.getAddress()])],
    ['SocialRecoveryValidator', await deploy(load('SocialRecoveryValidator.sol'), [ethers.getAddress('0x00000000000000000000000000000000000abc01'), 3600])],
    ['WebAuthnValidator', await deploy(load('WebAuthnValidator.sol'))],
    ['CREATE3Factory', await deploy(load('CREATE3Factory.sol'))],
    ['RecipientAllowlistPolicy', await deploy(load('policies/RecipientAllowlistPolicy.sol'))],
  ];
  const impl = await deploy(load('multisig/Multisig.sol', 'SafeMultiSigUUPS'));
  targets.push(['SafeMultiSigFactory', await deploy(load('multisig/MultisigFactory.sol', 'SafeMultiSigFactory'), [await impl.getAddress()])]);
  const factory = targets[targets.length - 1][1];
  const wallets = [owner.address, signers[1].address];
  await (await factory.createWallet(wallets, 1, ethers.ZeroAddress, ethers.id('sweep'))).wait();
  targets.push(['SafeMultiSigUUPS', new ethers.Contract(await factory.computeAddress(wallets, 1, ethers.ZeroAddress, ethers.id('sweep')), load('multisig/Multisig.sol', 'SafeMultiSigUUPS').abi, owner)]);

  let total = 0;
  for (const [name, c] of targets) {
    const checked = await sweep(name, c, PUBLIC[name] ?? new Set());
    total += checked.length;
    console.log(`# ${name}: ${checked.length} functions rejected a stranger`);
  }
  assert.ok(total >= 25, 'sweep covered a meaningful number of functions');

  // The paymaster must not accept anything an attacker can use to move funds: ETH in is fine, nothing out.
  const pm = targets[0][1];
  await assert.rejects(pm.connect(attacker).withdrawTo(attacker.address, 1n));
  await assert.rejects(pm.connect(attacker).withdrawStake(attacker.address));
});
