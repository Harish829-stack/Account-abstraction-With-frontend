# @aa/smart-sessions

Official Biconomy **Nexus 1.3.3** account helpers (`nexus.js`) and agent session keys using the canonical ERC-7579 **SmartSessions v1**
module (Rhinestone × Biconomy, `0x00000000008bDABA73cD9815d79069c247Eb4bDA`). Replaces the custom
`contracts/SessionKeyValidator.sol`. ethers v6 only.

## Nexus 1.3.3 accounts

Official deployment (same address on every chain, `nexus-deployments.json`):
factory `0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53`, implementation `0x0000B1c01cB3b5770D8806f0D214d50131a08a5B`,
bootstrap `0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6`, default validator K1MeeValidator `0x0000B1C0790E5a28293276C320d2B95D651dBaD6`.

```js
const { nexus } = require('@aa/smart-sessions');
const account = await nexus.computeAccountAddress(provider, owner, 0n);   // eth_call to the factory
const { factory, factoryData } = nexus.getFactoryArgs(owner, 0n);          // initCode for the first op
// owner ops: nonce key nexus.OWNER_NONCE_KEY (0 = default validator), signature = 65-byte personal_sign of userOpHash
// other validators (passkey, recovery, SmartSessions): nonce key nexus.validatorNonceKey(validatorAddress)
```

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

## App scopes → sessions (`compileScopeSession`)

The backend compiles each agent scope into a session. What is enforced on-chain:

| | native | erc20 | uniswap |
|---|---|---|---|
| Targets | listed recipients only (1–10) | USDC `transfer`, USDC `approve`, pool `deposit` | router `swapExactETHForTokens` |
| Per tx | off-chain only (no calldata to inspect) | amount ≤ maxAmount; approve spender = pool; no ETH | value ≤ maxAmount; `to` = account; path = [WETH, USDC] with pinned ABI layout |
| Cumulative | ETH budget (session-wide) | USDC budget per action (transfer, approve) | ETH budget (session-wide) |
| Session | expiry (TimeFrame), max user ops (default 50) | same | same |

Defaults: `budget` = 10 × `maxAmount`, `maxUses` = 50. erc20 worst case is 2 × budget (transfer and approve
have separate budgets). The backend still runs its per-scope shape checks before signing.

## How the apps use it

- **backend** (`apps/backend/src/agents`): `POST /agents` generates the key, compiles the session, checks the
  canonical contracts' bytecode on the chain, stores the session in `SessionKey.rawPermissions`
  (no migration), returns `enableCall`/`revokeCall`. `PATCH …/authorize` marks the agent active only if
  `isPermissionEnabled` is true on-chain. The signer requires the SmartSessions nonce key, mirrors the
  allowlist off-chain, re-checks `isPermissionEnabled`, and returns the full 98-byte USE signature.
  Legacy SessionKeyValidator agents keep working unchanged.
- **chatbot-server**: picks the nonce key and estimation stub from `validatorType`, verifies the returned
  signature (mode, permissionId, signer) before submitting.
- **frontend**: one owner user op = install module (first time) + every `enableCall`; revoke uses `revokeCall`.
  Native scope asks for the recipient allowlist.

Install: `npm ci --omit=dev` in this folder (Dockerfiles do this), then `npm install` in the app.

## Things that bite (all verified on a local chain)

- **Raw-hash session signatures.** OwnableValidator treats v=27/28 as a signature over the raw hash.
  An EIP-191 (`signMessage`) signature fails with AA24. `@biconomy/abstractjs` 2.0.3 `usePermission`
  signs that way and fails against this validator.
- **permissionId ignores policies** (`keccak(validator, initData, salt)`): same agent + salt = same id,
  and actions/policies union. Always a fresh salt.
- **UniAction needs ≥1 rule**; offsets exclude the selector (`arg(1)` = 0).
- **Owner enable op is heavy** (1.1–2.1M gas per session): don't cap callGasLimit at 800k.
- **ValueLimit / UsageLimit reject 0** at enable time; the helpers throw instead.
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
npx hardhat node &
node packages/smart-sessions/test/e2e.local.cjs    # 21 checks: module mechanics
node packages/smart-sessions/test/e2e.scopes.cjs   # 29 checks: native / erc20 / uniswap scopes vs the project's mocks
```

The e2e test deploys the canonical contracts through the Safe Singleton Factory, your Nexus stack
as `scripts/deployNexus.ts` does, then checks: enable, native/token/batch use, cumulative and
per-arg limits, usage limit, self-call, calls into the module, EIP-191 and foreign-key signatures,
ERC-1271 via the session, revoke.

## Not done yet

- Off-chain ENABLE mode (owner signs EIP-712, agent enables on first use). Needs FastLZ-compressed
  payloads; on-chain enable via the owner op covers the flow for now.
- Paymaster userOp policy (`permitPaymaster`).
