'use strict';
// @aa/smart-sessions — thin, dependency-light helpers for the canonical ERC-7579
// SmartSessions v1 module (Rhinestone x Biconomy) on official Biconomy Nexus 1.3.3 accounts
// (account helpers live in ./nexus.js and are re-exported here).
//
// Design choices (see claude/smart-sessions-implementation-plan.md in the project):
// - Sessions are enabled ON-CHAIN by an owner-signed user op (enableSessions), then
//   agents use USE mode only. The off-chain ENABLE mode (FastLZ-compressed enable
//   payload) is intentionally not implemented yet.
// - ethers v6 only (already a dependency of every app in this repo).
// - Session-key signatures are RAW ECDSA over the userOpHash (no EIP-191 prefix):
//   OwnableValidator treats v in {27,28} as a raw-hash signature. abstractjs 2.0.3
//   `usePermission` signs with personal_sign and fails validation (AA24).

const { AbiCoder, Interface, keccak256, solidityPacked, hexlify, randomBytes, getAddress, isHexString, dataSlice, zeroPadValue, toBeHex, concat } = require('ethers');

const abi = AbiCoder.defaultAbiCoder();

const RECIPIENT_ALLOWLIST_MAX = 10;
const RECIPIENT_ALLOWLIST_MAX_RESERVED = 0x100n; // zero, precompiles, P256 verifier, ABI-offset look-alikes
const RECIPIENT_ALLOWLIST_SELECTORS = { transfer: '0xa9059cbb', approve: '0x095ea7b3' };
const ADDRESSES = Object.freeze({
  ENTRY_POINT_V07: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  SMART_SESSIONS: '0x00000000008bDABA73cD9815d79069c247Eb4bDA',
  OWNABLE_VALIDATOR: '0x000000000013fdB5234E4E3162a810F54d9f7E98',
  SUDO_POLICY: '0x0000000000FEEc8D74e3143fBaBbca515358d869',
  UNI_ACTION_POLICY: '0x0000000000714Cf48FcF88A0bFBa70d313415032',
  SPENDING_LIMITS_POLICY: '0x000000000033212E272655D8a22402Db819477A6',
  TIME_FRAME_POLICY: '0x0000000000D30f611fA3bf652ac6879428586930',
  USAGE_LIMIT_POLICY: '0x00000000001d4479FA2A947026204d0283ceDe4B',
  VALUE_LIMIT_POLICY: '0x000000000021dC45451291BCDfc9f0B46d6f0278',
  // Project policy (contracts/policies), CREATE2 via the same Safe Singleton Factory: see project-deployments.json.
  RECIPIENT_ALLOWLIST_POLICY: require('./project-deployments.json').contracts.find((c) => c.name === 'RecipientAllowlistPolicy').address,
});

// eth_getCode checked 2026-11-27 (identical bytecode everywhere it exists).
// Amoy: only SpendingLimits deployed. BSC testnet: OwnableValidator missing.
const DEPLOYED_ON = Object.freeze({
  1: 'all', 8453: 'all', 42161: 'all', 56: 'all', 137: 'all',
  11155111: 'all', 84532: 'all', 421614: 'all',
  97: 'missing OWNABLE_VALIDATOR',
  80002: 'missing all but SPENDING_LIMITS_POLICY',
});

const MODULE_TYPE_VALIDATOR = 1n;
// SmartSessions maps calls with < 4 bytes of calldata (plain native transfers) to this selector.
const NATIVE_TRANSFER_SELECTOR = '0xffffffff';
// Reserved by SmartSessions as "any target"; never allowed here.
const FALLBACK_TARGET_FLAG = '0x0000000000000000000000000000000000000001';
const FALLBACK_SELECTOR_FLAG = '0x00000001';

const SmartSessionMode = Object.freeze({ USE: '0x00', ENABLE: '0x01', UNSAFE_ENABLE: '0x02' });
const ParamCondition = Object.freeze({
  EQUAL: 0, GREATER_THAN: 1, LESS_THAN: 2, GREATER_THAN_OR_EQUAL: 3,
  LESS_THAN_OR_EQUAL: 4, NOT_EQUAL: 5, IN_RANGE: 6,
});

const SESSION_TUPLE =
  'tuple(address sessionValidator,bytes sessionValidatorInitData,bytes32 salt,' +
  'tuple(address policy,bytes initData)[] userOpPolicies,' +
  'tuple(tuple(bytes32 appDomainSeparator,string[] contentNames)[] allowedERC7739Content,tuple(address policy,bytes initData)[] erc1271Policies) erc7739Policies,' +
  'tuple(bytes4 actionTargetSelector,address actionTarget,tuple(address policy,bytes initData)[] actionPolicies)[] actions,' +
  'bool permitERC4337Paymaster)';

const smartSessionsIface = new Interface([
  `function enableSessions(${SESSION_TUPLE}[] sessions) returns (bytes32[] permissionIds)`,
  'function removeSession(bytes32 permissionId)',
  'function isPermissionEnabled(bytes32 permissionId, address account) view returns (bool)',
]);
const nexusIface = new Interface([
  'function installModule(uint256 moduleTypeId, address module, bytes initData)',
  'function uninstallModule(uint256 moduleTypeId, address module, bytes deInitData)',
  'function isModuleInstalled(uint256 moduleTypeId, address module, bytes additionalContext) view returns (bool)',
  'function execute(bytes32 mode, bytes executionCalldata)',
  'function getNonce(address sender, uint192 key) view returns (uint256)',
]);

// ---------- policies ----------
const policies = {
  /** Unrestricted. Not allowed by buildSession unless allowSudo is set. */
  sudo: () => ({ policy: ADDRESSES.SUDO_POLICY, initData: '0x' }),
  /** Cumulative native value across all uses of this action. */
  valueLimit: (limit) => (BigInt(limit) === 0n ? (() => { throw new Error('valueLimit must be > 0 (the policy rejects 0)'); })() : { policy: ADDRESSES.VALUE_LIMIT_POLICY, initData: abi.encode(['uint256'], [BigInt(limit)]) }),
  /** Max number of uses of this action. */
  usageLimit: (limit) => (BigInt(limit) === 0n ? (() => { throw new Error('usageLimit must be > 0 (the policy rejects 0)'); })() : { policy: ADDRESSES.USAGE_LIMIT_POLICY, initData: solidityPacked(['uint128'], [BigInt(limit)]) }),
  /** Unix seconds. validUntil 0 = no end. */
  timeFrame: ({ validUntil, validAfter = 0 }) => ({ policy: ADDRESSES.TIME_FRAME_POLICY, initData: solidityPacked(['uint48', 'uint48'], [validUntil, validAfter]) }),
  /** Cumulative ERC-20 limits for transfer/approve/transferFrom-style calls. */
  spendingLimits: (limits) => ({
    policy: ADDRESSES.SPENDING_LIMITS_POLICY,
    initData: abi.encode(['address[]', 'uint256[]'], [limits.map((l) => getAddress(l.token)), limits.map((l) => BigInt(l.limit))]),
  }),
  /**
   * The first static argument (ERC-20 `transfer` recipient or `approve` spender) must be one of `recipients`
   * (1..10, distinct, above 0x100). The list is fixed once the session is enabled; it is sorted ascending here
   * because the contract requires that order. `selector` is bound into the policy: only `transfer` or `approve`.
   * Project policy: deploy it with scripts/deploy-canonical.cjs where it is missing.
   */
  recipientAllowlist: (recipients, selector = 'transfer') => {
    const sel = RECIPIENT_ALLOWLIST_SELECTORS[selector];
    if (!sel) throw new Error(`recipientAllowlist: selector must be one of ${Object.keys(RECIPIENT_ALLOWLIST_SELECTORS).join(', ')}`);
    const list = [...new Set((recipients || []).map((r) => getAddress(r)))];
    if (list.length === 0 || list.length > RECIPIENT_ALLOWLIST_MAX) throw new Error(`recipientAllowlist needs 1..${RECIPIENT_ALLOWLIST_MAX} recipients`);
    if (list.length !== (recipients || []).length) throw new Error('recipientAllowlist: duplicate recipient');
    if (list.some((r) => BigInt(r) <= RECIPIENT_ALLOWLIST_MAX_RESERVED)) throw new Error('recipientAllowlist: recipient in the reserved range (zero address, precompiles, <= 0x100)');
    list.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    return { policy: ADDRESSES.RECIPIENT_ALLOWLIST_POLICY, initData: abi.encode(['bytes4', 'address[]'], [sel, list]) };
  },
  /**
   * Argument rules. offsets EXCLUDE the 4-byte selector: use arg(n) for the n-th static argument.
   * At least one rule is required (the policy treats 0 rules as "not initialised" and reverts).
   * @param {{valueLimitPerUse?: bigint, rules: {condition:number, offset:bigint, ref:string|bigint, limit?: bigint}[]}} cfg
   */
  uniAction: ({ valueLimitPerUse = 0n, rules }) => {
    if (!rules || rules.length === 0) throw new Error('uniAction needs at least one rule');
    if (rules.length > 16) throw new Error('uniAction supports at most 16 rules');
    const empty = { condition: 0, offset: 0n, isLimited: false, ref: ZERO32, usage: { limit: 0n, used: 0n } };
    const full = rules.map((r) => ({
      condition: r.condition,
      offset: BigInt(r.offset),
      isLimited: r.limit !== undefined,
      ref: toBytes32(r.ref),
      usage: { limit: BigInt(r.limit ?? 0n), used: 0n },
    }));
    while (full.length < 16) full.push(empty);
    const initData = abi.encode(
      ['tuple(uint256 valueLimitPerUse,tuple(uint256 length,tuple(uint8 condition,uint64 offset,bool isLimited,bytes32 ref,tuple(uint256 limit,uint256 used) usage)[16] rules) paramRules)'],
      [{ valueLimitPerUse: BigInt(valueLimitPerUse), paramRules: { length: BigInt(rules.length), rules: full.map((x) => [x.condition, x.offset, x.isLimited, x.ref, [x.usage.limit, x.usage.used]]) } }]
    );
    return { policy: ADDRESSES.UNI_ACTION_POLICY, initData };
  },
};
const ZERO32 = '0x' + '00'.repeat(32);
function toBytes32(v) {
  if (typeof v === 'bigint' || typeof v === 'number') return zeroPadValue(toBeHex(BigInt(v)), 32);
  if (isHexString(v, 20)) return zeroPadValue(v, 32);
  if (isHexString(v, 32)) return v;
  throw new Error(`ref must be bigint, address or bytes32: ${v}`);
}
/** Calldata offset of the n-th (1-based) static argument, excluding the selector. */
const arg = (n) => BigInt((n - 1) * 32);

// ---------- sessions ----------
function randomSalt() { return hexlify(randomBytes(32)); }

/**
 * Build a SmartSessions Session for one agent key.
 * @param {object} p
 * @param {string|string[]} p.agent   session signer address(es)
 * @param {number} [p.threshold=1]
 * @param {string} p.salt            32-byte hex; MUST be fresh per grant (see getPermissionId)
 * @param {{target:string, selector:string, policies:{policy:string,initData:string}[]}[]} p.actions
 * @param {string} [p.account]       the smart account; rejects actions that target it
 * @param {{policy:string,initData:string}[]} [p.userOpPolicies]
 * @param {boolean} [p.permitPaymaster=false]
 * @param {boolean} [p.allowSudo=false]
 */
function buildSession({ agent, threshold = 1, salt, actions, account, userOpPolicies = [], permitPaymaster = false, allowSudo = false }) {
  if (!isHexString(salt, 32)) throw new Error('salt must be a fresh 32-byte hex (use randomSalt())');
  if (!actions || actions.length === 0) throw new Error('at least one action is required');
  const owners = (Array.isArray(agent) ? agent : [agent]).map((a) => getAddress(a)).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  if (new Set(owners).size !== owners.length) throw new Error('duplicate agent address');
  if (threshold < 1 || threshold > owners.length) throw new Error('bad threshold');
  if (permitPaymaster && userOpPolicies.length === 0) throw new Error('permitPaymaster needs a userOp policy that inspects paymasterAndData');
  const blocked = new Set([ADDRESSES.SMART_SESSIONS, ADDRESSES.ENTRY_POINT_V07, FALLBACK_TARGET_FLAG].map((a) => a.toLowerCase()));
  if (account) blocked.add(getAddress(account).toLowerCase());
  const outActions = actions.map((a, i) => {
    const target = getAddress(a.target);
    if (blocked.has(target.toLowerCase())) throw new Error(`action ${i}: target ${target} is not allowed (self, module, EntryPoint or wildcard)`);
    if (!isHexString(a.selector, 4)) throw new Error(`action ${i}: selector must be 4 bytes`);
    if (a.selector.toLowerCase() === FALLBACK_SELECTOR_FLAG) throw new Error(`action ${i}: wildcard selector is not allowed`);
    if (!a.policies || a.policies.length === 0) throw new Error(`action ${i}: at least one policy is required`);
    if (!allowSudo && a.policies.some((p) => p.policy.toLowerCase() === ADDRESSES.SUDO_POLICY.toLowerCase())) throw new Error(`action ${i}: sudo policy requires allowSudo`);
    return { actionTargetSelector: a.selector, actionTarget: target, actionPolicies: a.policies.map(clonePolicy) };
  });
  return {
    sessionValidator: ADDRESSES.OWNABLE_VALIDATOR,
    sessionValidatorInitData: abi.encode(['uint256', 'address[]'], [BigInt(threshold), owners]),
    salt,
    userOpPolicies: userOpPolicies.map(clonePolicy),
    // Empty: session keys cannot produce ERC-1271 signatures for the account.
    erc7739Policies: { allowedERC7739Content: [], erc1271Policies: [] },
    actions: outActions,
    permitERC4337Paymaster: permitPaymaster,
  };
}
const clonePolicy = (p) => ({ policy: getAddress(p.policy), initData: p.initData });

/**
 * permissionId = keccak256(abi.encode(sessionValidator, sessionValidatorInitData, salt)).
 * Policies are NOT part of it: two grants with the same agent + salt share one id and
 * their actions/policies union. Always use a fresh salt.
 */
function getPermissionId(session) {
  return keccak256(abi.encode(['address', 'bytes', 'bytes32'], [session.sessionValidator, session.sessionValidatorInitData, session.salt]));
}

// ---------- calls the OWNER signs (executed by the account) ----------
function sessionToTuple(s) {
  return [s.sessionValidator, s.sessionValidatorInitData, s.salt,
    s.userOpPolicies.map((p) => [p.policy, p.initData]),
    [s.erc7739Policies.allowedERC7739Content.map((c) => [c.appDomainSeparator, c.contentNames]), s.erc7739Policies.erc1271Policies.map((p) => [p.policy, p.initData])],
    s.actions.map((a) => [a.actionTargetSelector, a.actionTarget, a.actionPolicies.map((p) => [p.policy, p.initData])]),
    s.permitERC4337Paymaster];
}
const installSmartSessionsCall = (account) => ({ to: getAddress(account), value: 0n, data: nexusIface.encodeFunctionData('installModule', [MODULE_TYPE_VALIDATOR, ADDRESSES.SMART_SESSIONS, '0x']) });
const enableSessionsCall = (sessions) => ({ to: ADDRESSES.SMART_SESSIONS, value: 0n, data: smartSessionsIface.encodeFunctionData('enableSessions', [sessions.map(sessionToTuple)]) });
const removeSessionCall = (permissionId) => ({ to: ADDRESSES.SMART_SESSIONS, value: 0n, data: smartSessionsIface.encodeFunctionData('removeSession', [permissionId]) });

/** ERC-7579 execute() calldata: single call (callType 0x00) or batch (0x01). */
function encodeExecute(calls) {
  if (calls.length === 1) {
    const c = calls[0];
    return nexusIface.encodeFunctionData('execute', [ZERO32, solidityPacked(['address', 'uint256', 'bytes'], [getAddress(c.to), BigInt(c.value ?? 0n), c.data ?? '0x'])]);
  }
  const mode = '0x01' + '00'.repeat(31);
  const execs = abi.encode(['tuple(address,uint256,bytes)[]'], [calls.map((c) => [getAddress(c.to), BigInt(c.value ?? 0n), c.data ?? '0x'])]);
  return nexusIface.encodeFunctionData('execute', [mode, execs]);
}

// ---------- agent side ----------
/** Nexus 1.3.3 nonce key: [3 bytes batch][1 byte mode=0x00 validate][20 bytes validator]. */
function smartSessionsNonceKey(batchId = 0n) {
  return (BigInt(batchId) << 168n) | BigInt(ADDRESSES.SMART_SESSIONS);
}
/** USE-mode user op signature: 0x00 || permissionId || sessionKeySig. */
function encodeUseSignature(permissionId, sessionKeySignature) {
  return concat([SmartSessionMode.USE, permissionId, sessionKeySignature]);
}
/**
 * Raw ECDSA signature over the userOpHash (no EIP-191 prefix).
 * @param {string} userOpHash
 * @param {{signingKey?:{sign(h:string):{serialized:string}}, signDigest?:(h:string)=>Promise<string>}} signer
 *   an ethers Wallet, or any object with signDigest (e.g. a KMS adapter)
 */
async function signUserOpHashForSession(userOpHash, signer) {
  if (signer.signDigest) return signer.signDigest(userOpHash);
  if (signer.signingKey) return signer.signingKey.sign(userOpHash).serialized;
  throw new Error('signer must be an ethers Wallet or expose signDigest(hash)');
}

/**
 * Off-chain mirror of the on-chain allowlist. Returns a list of problems (empty = ok).
 * Run before simulation so the agent gets a clear reason instead of an AA23 revert.
 */
function checkCallsAgainstSession(session, calls, account) {
  const problems = [];
  const allowed = new Set(session.actions.map((a) => `${a.actionTarget.toLowerCase()}:${a.actionTargetSelector.toLowerCase()}`));
  calls.forEach((c, i) => {
    const to = getAddress(c.to).toLowerCase();
    const data = c.data ?? '0x';
    const selector = (data.length >= 10 ? dataSlice(data, 0, 4) : NATIVE_TRANSFER_SELECTOR).toLowerCase();
    if (account && to === getAddress(account).toLowerCase()) problems.push(`call ${i}: self-call to the account is never allowed`);
    if (to === ADDRESSES.SMART_SESSIONS.toLowerCase()) problems.push(`call ${i}: calls to the SmartSessions module are never allowed`);
    if (!allowed.has(`${to}:${selector}`)) problems.push(`call ${i}: ${to} ${selector} is not in this session's allowlist`);
  });
  return problems;
}

const nexus = require('./nexus.js');

module.exports = {
  // Nexus 1.3.3 account helpers
  nexus, NEXUS: nexus.NEXUS,
  // scopes.js (lazy to avoid a require cycle)
  get compileScopeSession() { return require('./scopes.js').compileScopeSession; },
  get SCOPE_SELECTORS() { return require('./scopes.js').SCOPE_SELECTORS; },
  get SCOPE_DEFAULTS() { return require('./scopes.js').SCOPE_DEFAULTS; },
  get detectRouterKind() { return require('./scopes.js').detectRouterKind; },
  ADDRESSES, DEPLOYED_ON, MODULE_TYPE_VALIDATOR, NATIVE_TRANSFER_SELECTOR, SmartSessionMode, ParamCondition,
  policies, arg, randomSalt, buildSession, getPermissionId,
  installSmartSessionsCall, enableSessionsCall, removeSessionCall, encodeExecute,
  smartSessionsNonceKey, encodeUseSignature, signUserOpHashForSession, checkCallsAgainstSession,
  smartSessionsIface, nexusIface,
};
