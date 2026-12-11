// CREATE3Factory (contracts/CREATE3Factory.sol): the address depends on (factory, deployer, salt) only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers, provider, signers, load, deploy, snapshot, revert, expectRevert } = require('./helpers.cjs');

const [deployer, other] = signers;
const coder = ethers.AbiCoder.defaultAbiCoder();
const STOP_RUNTIME_INITCODE = '0x600060005360016000f3'; // returns a 1-byte runtime (0x00); ignores callvalue
const REVERTING_INITCODE = '0x60006000fd';
const EMPTY_RUNTIME_INITCODE = '0x60006000f3'; // returns 0 bytes -> contract with no code
let art, token, f, snap;

test.before(() => { art = load('CREATE3Factory.sol'); token = load('mocks/MockToken.sol'); });
test.beforeEach(async () => { snap = await snapshot(); f = await deploy(art); });
test.afterEach(async () => { await revert(snap); });

const tokenInit = (name, symbol) => ethers.concat([token.bytecode, coder.encode(['string', 'string'], [name, symbol])]);

test('deploys at getDeployed(deployer, salt) and runs the constructor (with arguments)', async () => {
  const salt = ethers.id('token');
  const predicted = await f.getDeployed(deployer.address, salt);
  assert.equal(await provider.getCode(predicted), '0x');
  await (await f.deploy(salt, tokenInit('Created', 'CRT'))).wait();
  const t = new ethers.Contract(predicted, token.abi, deployer);
  assert.equal(await t.symbol(), 'CRT');
  assert.equal(await t.name(), 'Created');
});

test('the address does not depend on the creation code (reserve first, decide the code later)', async () => {
  const salt = ethers.id('code-independent');
  const predicted = await f.getDeployed(deployer.address, salt);
  const s = await snapshot();
  await (await f.deploy(salt, tokenInit('A', 'A'))).wait();
  assert.ok((await provider.getCode(predicted)).length > 2);
  await revert(s);
  await (await f.deploy(salt, STOP_RUNTIME_INITCODE)).wait();
  assert.equal(await provider.getCode(predicted), '0x00');
});

test('salts are namespaced by the caller: same raw salt, different callers -> different addresses', async () => {
  const salt = ethers.id('shared');
  const a = await f.getDeployed(deployer.address, salt);
  const b = await f.getDeployed(other.address, salt);
  assert.notEqual(a, b);
  await (await f.connect(other).deploy(salt, STOP_RUNTIME_INITCODE)).wait();
  assert.equal(await provider.getCode(b), '0x00');
  assert.equal(await provider.getCode(a), '0x', 'the other caller did not occupy this deployer\'s address');
  await (await f.deploy(salt, STOP_RUNTIME_INITCODE)).wait();
  assert.equal(await provider.getCode(a), '0x00');
});

test('the same (deployer, salt) cannot deploy twice, even with different code', async () => {
  const salt = ethers.id('once');
  await (await f.deploy(salt, STOP_RUNTIME_INITCODE)).wait();
  await expectRevert(f.deploy(salt, STOP_RUNTIME_INITCODE), 'AlreadyDeployed', f.interface);
  await expectRevert(f.deploy(salt, tokenInit('B', 'B')), 'AlreadyDeployed', f.interface);
});

test('a reverting or code-less constructor fails with DeploymentFailed and leaves the address reusable', async () => {
  const salt = ethers.id('retry');
  const predicted = await f.getDeployed(deployer.address, salt);
  await expectRevert(f.deploy(salt, REVERTING_INITCODE), 'DeploymentFailed', f.interface);
  await expectRevert(f.deploy(salt, EMPTY_RUNTIME_INITCODE), 'DeploymentFailed', f.interface);
  await expectRevert(f.deploy(salt, '0x'), 'DeploymentFailed', f.interface);
  assert.equal(await provider.getCode(predicted), '0x');
  await (await f.deploy(salt, tokenInit('Retry', 'RTY'))).wait(); // the failed attempts burned nothing
  assert.ok((await provider.getCode(predicted)).length > 2);
});

test('ETH attached to deploy() is forwarded to the new contract', async () => {
  const salt = ethers.id('value');
  const predicted = await f.getDeployed(deployer.address, salt);
  await (await f.deploy(salt, STOP_RUNTIME_INITCODE, { value: 12_345n })).wait();
  assert.equal(await provider.getBalance(predicted), 12_345n);
  assert.equal(await provider.getBalance(await f.getAddress()), 0n, 'the factory keeps no ETH');
});

test('prediction matches reality for random salts and callers', async () => {
  for (let i = 0; i < 12; i++) {
    const who = i % 2 ? other : deployer;
    const salt = ethers.hexlify(ethers.randomBytes(32));
    const predicted = await f.getDeployed(who.address, salt);
    await (await f.connect(who).deploy(salt, STOP_RUNTIME_INITCODE)).wait();
    assert.equal(await provider.getCode(predicted), '0x00', `salt #${i}`);
  }
});
