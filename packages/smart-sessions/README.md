# @aa/smart-sessions

Agent session keys for our Nexus 1.2.1 accounts, using the canonical ERC-7579 **SmartSessions v1**
module (Rhinestone × Biconomy, `0x00000000008bDABA73cD9815d79069c247Eb4bDA`). Replaces the custom
`contracts/SessionKeyValidator.sol`. ethers v6 only.

## Flow

1. **Owner op** (default K1 validator, nonce key 0): batch
   `installSmartSessionsCall(account)` (first time only) + `enableSessionsCall([session])`.
2. **Agent ops**: nonce key `smartSessionsNonceKey()`, signature
   `encodeUseSignature(permissionId, await signUserOpHashForSession(userOpHash, agentSigner))`.
3. **Revoke**: owner op with `removeSessionCall(permissionId)`.

```js
const ss = require('@aa/smart-sessions');
const session = ss.buildSession({
  agent: agentAddress,
  salt: ss.randomSalt(),            // fresh per grant, never reuse
  account,                          // rejects actions that target the account itself
  actions: [{
    target: USDC, selector: '0xa9059cbb',                     // transfer(address,uint256)
    policies: [
      ss.policies.uniAction({ rules: [
        { condition: ss.ParamCondition.EQUAL, offset: ss.arg(1), ref: allowedRecipient },
        { condition: ss.ParamCondition.LESS_THAN_OR_EQUAL, offset: ss.arg(2), ref: 50_000000n },
      ] }),
      ss.policies.spendingLimits([{ token: USDC, limit: 200_000000n }]),   // cumulative
      ss.policies.timeFrame({ validUntil: now + 86400 }),
    ],
  }],
});
const permissionId = ss.getPermissionId(session);  // store session + permissionId server-side
```

Native transfers use selector `ss.NATIVE_TRANSFER_SELECTOR` (`0xffffffff`) with `valueLimit` / `usageLimit`.

## Things that bite (all verified on a local chain)

- **Raw-hash session signatures.** OwnableValidator treats v=27/28 as a signature over the raw hash.
  An EIP-191 (`signMessage`) signature fails with AA24. `@biconomy/abstractjs` 2.0.3 `usePermission`
  signs that way and fails against this validator.
- **permissionId ignores policies** (`keccak(validator, initData, salt)`): same agent + salt = same id,
  and actions/policies union. Always a fresh salt.
- **UniAction needs ≥1 rule**; offsets exclude the selector (`arg(1)` = 0).
- **Owner enable op is heavy** (~1.4M gas with 2 actions / 6 policies): don't cap callGasLimit at 800k.
- **Estimation:** use the validator-aware stub in `frontend/src/utils/stubSignature.js` /
  `chatbot-server/stubSignature.js` (pass `permissionId`).
- **SDKs disagree on OwnableValidator**: module-sdk 0.4.0 defaults to `0x2483…Bf06`, abstractjs and
  Rhinestone SDK use `0x0000…7E98`. Different validator = different permissionId. We pin `0x0000…7E98`.

## Chains

Same bytecode at the same addresses on Ethereum, Base, Arbitrum, BSC, Polygon, Sepolia, Base Sepolia,
Arbitrum Sepolia. Missing: **BSC testnet** (OwnableValidator), **Polygon Amoy** (all but
SpendingLimits). Deploy them permissionlessly to the canonical addresses:

```
RPC_URL=... node packages/smart-sessions/scripts/deploy-canonical.cjs --dry-run
RPC_URL=... DEPLOYER_KEY=... node packages/smart-sessions/scripts/deploy-canonical.cjs
```

## Tests

```
node --test packages/smart-sessions/test/unit.test.cjs     # encoders vs module-sdk golden vectors
npx hardhat node &  &&  node packages/smart-sessions/test/e2e.local.cjs   # 21 checks, needs compiled artifacts
```

The e2e test deploys the canonical contracts through the Safe Singleton Factory, your Nexus stack
as `scripts/deployNexus.ts` does, then checks: enable, native/token/batch use, cumulative and
per-arg limits, usage limit, self-call, calls into the module, EIP-191 and foreign-key signatures,
ERC-1271 via the session, revoke.

## Not done yet

- Off-chain ENABLE mode (owner signs EIP-712, agent enables on first use). Needs FastLZ-compressed
  payloads; on-chain enable via the owner op covers the flow for now.
- Wiring into `apps/backend` signer, frontend grant UI, chatbot-server.
- Paymaster userOp policy (`permitPaymaster`).
