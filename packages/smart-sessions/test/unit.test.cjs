// Golden vectors were produced by @rhinestone/module-sdk 0.4.0 (getPermissionId + policy encoders)
// and cross-checked against this package on 2026-11-27.
const test = require('node:test');
const assert = require('node:assert/strict');
const ss = require('..');

const agent = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const salt = '0x' + 'ab'.repeat(32);
const token = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const recipient = '0x000000000000000000000000000000000000bEEF';
const account = '0x1111111111111111111111111111111111111111';
const base = { agent, salt, actions: [{ target: recipient, selector: ss.NATIVE_TRANSFER_SELECTOR, policies: [ss.policies.usageLimit(1n)] }] };

test('permissionId = keccak(validator, initData, salt) and ignores policies', () => {
  const a = ss.buildSession(base);
  assert.equal(ss.getPermissionId(a), '0xe973d50be89238901b088c986b82d341c0c53891914f4e0ba03ae65f2dec5717');
  const b = ss.buildSession({ ...base, actions: [{ target: token, selector: '0xa9059cbb', policies: [ss.policies.valueLimit(1n)] }] });
  assert.equal(ss.getPermissionId(a), ss.getPermissionId(b), 'same agent + salt => same id even with different policies');
  assert.notEqual(ss.getPermissionId(a), ss.getPermissionId(ss.buildSession({ ...base, salt: ss.randomSalt() })));
});

test('policy init data matches module-sdk encoders', () => {
  assert.equal(ss.policies.valueLimit(10n ** 16n).initData, '0x000000000000000000000000000000000000000000000000002386f26fc10000');
  assert.equal(ss.policies.usageLimit(5n).initData, '0x00000000000000000000000000000005');
  assert.equal(ss.policies.timeFrame({ validUntil: 1900000000, validAfter: 1800000000 }).initData, '0x0000713fb30000006b49d200');
  assert.equal(
    ss.policies.spendingLimits([{ token, limit: 100n }]).initData,
    '0x0000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000010000000000000000000000001c7d4b196cb0c7b01d743fbc6116a902379c723800000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000064'
  );
  const { keccak256 } = require('ethers');
  const uni = ss.policies.uniAction({ valueLimitPerUse: 7n, rules: [
    { condition: ss.ParamCondition.EQUAL, offset: ss.arg(1), ref: recipient },
    { condition: ss.ParamCondition.LESS_THAN_OR_EQUAL, offset: ss.arg(2), ref: 50n, limit: 1000n },
  ] });
  assert.equal(keccak256(uni.initData), '0xf99f4eb04f83783e9b90326c7d8d981fdb890bd141b9ec94c2c5e51652131db7');
});

test('arg offsets exclude the selector', () => {
  assert.equal(ss.arg(1), 0n);
  assert.equal(ss.arg(2), 32n);
});

test('buildSession refuses unsafe sessions', () => {
  const bad = (over) => () => ss.buildSession({ ...base, ...over });
  assert.throws(bad({ salt: undefined }), /salt/);
  assert.throws(bad({ actions: [] }), /action/);
  assert.throws(bad({ actions: [{ target: recipient, selector: '0xffffffff', policies: [] }] }), /policy/);
  assert.throws(bad({ actions: [{ target: recipient, selector: '0xffffffff', policies: [ss.policies.sudo()] }] }), /sudo/);
  assert.throws(bad({ account, actions: [{ target: account, selector: '0x9517e29f', policies: [ss.policies.usageLimit(1n)] }] }), /not allowed/);
  assert.throws(bad({ actions: [{ target: ss.ADDRESSES.SMART_SESSIONS, selector: '0x12345678', policies: [ss.policies.usageLimit(1n)] }] }), /not allowed/);
  assert.throws(bad({ actions: [{ target: '0x0000000000000000000000000000000000000001', selector: '0x12345678', policies: [ss.policies.usageLimit(1n)] }] }), /not allowed/);
  assert.throws(bad({ actions: [{ target: recipient, selector: '0x00000001', policies: [ss.policies.usageLimit(1n)] }] }), /wildcard/);
  assert.throws(bad({ permitPaymaster: true }), /paymaster/);
  assert.throws(() => ss.policies.uniAction({ rules: [] }), /at least one rule/);
});

test('session keys get no ERC-1271 power', () => {
  const s = ss.buildSession(base);
  assert.deepEqual(s.erc7739Policies, { allowedERC7739Content: [], erc1271Policies: [] });
});

test('USE signature layout: 0x00 || permissionId || sig', () => {
  const pid = '0x' + '22'.repeat(32);
  const sig = '0x' + '33'.repeat(65);
  const out = ss.encodeUseSignature(pid, sig);
  assert.equal((out.length - 2) / 2, 98);
  assert.equal(out.slice(0, 4), '0x00');
});

test('nonce key routes to SmartSessions with mode 0x00', () => {
  const key = ss.smartSessionsNonceKey();
  assert.equal('0x' + key.toString(16).padStart(48, '0'), '0x00000000' + ss.ADDRESSES.SMART_SESSIONS.slice(2).toLowerCase());
});

test('session signature is raw ECDSA over the hash (no EIP-191 prefix)', async () => {
  const { Wallet, recoverAddress, id } = require('ethers');
  const w = Wallet.createRandom();
  const h = id('userOp');
  const sig = await ss.signUserOpHashForSession(h, w);
  assert.equal(recoverAddress(h, sig), w.address);
});

test('checkCallsAgainstSession mirrors the allowlist', () => {
  const s = ss.buildSession({ ...base, account });
  assert.deepEqual(ss.checkCallsAgainstSession(s, [{ to: recipient, value: 1n }], account), []);
  const p = ss.checkCallsAgainstSession(s, [{ to: account, data: '0x9517e29f' }, { to: recipient, data: '0xa9059cbb' + '00'.repeat(64) }], account);
  assert.equal(p.length, 3);
});

test('canonical deployment data is self-consistent', () => {
  const { getCreate2Address, keccak256 } = require('ethers');
  const { factory, contracts } = require('../canonical-deployments.json');
  for (const c of contracts) assert.equal(getCreate2Address(factory, c.salt, keccak256(c.initCode)), c.address, c.name);
});

test('compileScopeSession: native needs recipients and gets a session-wide ETH budget', () => {
  const base2 = { account, agent, salt, validUntil: 2_000_000_000 };
  assert.throws(() => ss.compileScopeSession({ ...base2, scope: 'native', maxAmount: '0.01' }), /recipient/);
  const c = ss.compileScopeSession({ ...base2, scope: 'native', maxAmount: '0.01', recipients: [recipient] });
  assert.equal(c.summary.budget, (10n ** 17n).toString()); // default 10 × maxAmount
  assert.deepEqual(c.session.userOpPolicies.map((p) => p.policy), [ss.ADDRESSES.TIME_FRAME_POLICY, ss.ADDRESSES.USAGE_LIMIT_POLICY, ss.ADDRESSES.VALUE_LIMIT_POLICY]);
  assert.equal(c.session.actions[0].actionTargetSelector, ss.NATIVE_TRANSFER_SELECTOR);
  assert.equal(c.permissionId, ss.getPermissionId(c.session));
});

test('compileScopeSession: erc20 has no ETH budget (UniAction valueLimitPerUse = 0 instead)', () => {
  const c = ss.compileScopeSession({ account, agent, salt, validUntil: 2_000_000_000, scope: 'erc20', maxAmount: '50',
    recipients: [recipient], contracts: { usdcToken: token, aavePool: '0x2222222222222222222222222222222222222222' } });
  assert.ok(!c.session.userOpPolicies.some((p) => p.policy === ss.ADDRESSES.VALUE_LIMIT_POLICY));
  assert.deepEqual(c.session.actions.map((a) => a.actionTargetSelector), [ss.SCOPE_SELECTORS.transfer, ss.SCOPE_SELECTORS.approve, ss.SCOPE_SELECTORS.deposit]);
  assert.throws(() => ss.compileScopeSession({ account, agent, salt, validUntil: 2_000_000_000, scope: 'erc20', maxAmount: '50' }), /usdcToken/);
});

test('zero-valued limits are refused (the policies reject 0 at enable time)', () => {
  assert.throws(() => ss.policies.valueLimit(0n), /> 0/);
  assert.throws(() => ss.policies.usageLimit(0n), /> 0/);
});

test('erc20 scope: recipients decide which transfer policies are attached', () => {
  const contracts = { usdcToken: token, aavePool: '0x2222222222222222222222222222222222222222' };
  const common = { scope: 'erc20', account, agent, salt, maxAmount: '10', validUntil: 2_000_000_000, contracts };
  const transferActions = (c) => c.session.actions.filter((a) => a.actionTargetSelector === ss.SCOPE_SELECTORS.transfer);
  const none = ss.compileScopeSession(common);
  assert.equal(transferActions(none).length, 0, 'no recipients => no transfer action (Aave only)');
  assert.deepEqual(none.summary.recipients, []);
  const one = ss.compileScopeSession({ ...common, recipients: [recipient] });
  assert.equal(transferActions(one).length, 1);
  assert.ok(!transferActions(one)[0].actionPolicies.some((p) => p.policy === ss.ADDRESSES.RECIPIENT_ALLOWLIST_POLICY), 'one recipient is pinned by UniAction alone');
  assert.equal(one.summary.requiresProjectPolicy, false);
  const two = ss.compileScopeSession({ ...common, recipients: [recipient, '0x000000000000000000000000000000000000A11C'] });
  const policy = transferActions(two)[0].actionPolicies.find((p) => p.policy === ss.ADDRESSES.RECIPIENT_ALLOWLIST_POLICY);
  assert.ok(policy, 'several recipients use RecipientAllowlistPolicy');
  assert.equal(two.summary.requiresProjectPolicy, true);
  const { AbiCoder } = require('ethers');
  const [bound, listed] = AbiCoder.defaultAbiCoder().decode(['bytes4', 'address[]'], policy.initData);
  assert.equal(bound, ss.SCOPE_SELECTORS.transfer, 'policy is bound to transfer');
  assert.deepEqual([...listed], [require('ethers').getAddress('0x000000000000000000000000000000000000a11c'), recipient], 'recipients are encoded sorted ascending');
  assert.throws(() => ss.compileScopeSession({ ...common, recipients: [account] }), /account cannot be a recipient/);
  assert.throws(() => ss.compileScopeSession({ ...common, recipients: [recipient, recipient.toLowerCase()] }), /duplicate/);
  assert.throws(() => ss.compileScopeSession({ ...common, recipients: Array.from({ length: 11 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0')) }), /at most 10/);
});

test('project policy address is the CREATE2 address of its init code', () => {
  const { ethers } = require('ethers');
  const doc = require('../project-deployments.json');
  for (const c of doc.contracts) assert.equal(ethers.getCreate2Address(doc.factory, c.salt, ethers.keccak256(c.initCode)), c.address);
  assert.equal(ss.ADDRESSES.RECIPIENT_ALLOWLIST_POLICY, doc.contracts[0].address);
});
