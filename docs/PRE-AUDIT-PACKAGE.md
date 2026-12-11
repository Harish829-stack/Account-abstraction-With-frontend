# Pre-audit package (custom contracts)

Purpose: hand this to an external auditor so the first day goes to finding bugs, not to reading the repo. It states scope, trust
model, assumptions, evidence we already have and the open questions we want answered. It is **not** an audit and does not replace one.

Commit under review: the tip of `chore/phase-a-prod-readiness` at the time of the engagement (record the hash in the engagement letter).
Toolchain: Hardhat 3, solc 0.8.27, viaIR, cancun, OpenZeppelin 5.x (`contracts`) and 4.9.6 (`contracts-upgradeable`), EntryPoint v0.7.

## 1. Scope

| In scope (custom, ~1,830 LOC) | LOC | Role |
|---|---|---|
| `contracts/Erc20Paymaster.sol` (`MultiTokenPaymaster`) | 477 | Gas paid in ERC-20 via Chainlink prices; pre-charge at validation, refund in postOp |
| `contracts/SocialRecoveryValidator.sol` | 233 | ERC-7579 validator: guardian recovery of an account owner |
| `contracts/WebAuthnValidator.sol` | 133 | ERC-7579 validator: passkey (P-256) signatures |
| `contracts/CREATE3Factory.sol` | 183 | Deterministic multichain deployment |
| `contracts/multisig/Multisig.sol` (`SafeMultiSigUUPS`), `MultisigFactory.sol` | 513 + 145 | Owner multisig for admin actions; UUPS upgradeable |
| `contracts/policies/RecipientAllowlistPolicy.sol` | 147 | SmartSessions policy: agent may only pay allowlisted recipients |

Also in scope, off-chain: the **signing / session boundary** in `apps/backend` (agent key custody, session-key creation, the
bundler and paymaster proxies in `src/aa-proxy`, `SponsorPolicy`). Ask for a threat-model review, not only a code read.

Out of scope (third-party, already reviewed elsewhere, pinned): Biconomy Nexus 1.3.3, Rhinestone SmartSessions, EntryPoint v0.7,
OpenZeppelin, Chainlink interfaces. We rely on them as documented; note any misuse of their APIs.

## 2. Trust model and assumptions

- EntryPoint v0.7 is canonical and trusted. Paymaster functions that move funds in validation/postOp are gated to it.
- Paymaster owner is a single `Ownable` key today (can `withdrawTo`, `withdrawToken`, `withdrawStake`, change feeds and floors). **Target for mainnet: a multisig behind a timelock** (see `PRODUCTION-PHASE-C.md`). Auditors: please treat the owner as semi-trusted and tell us what an owner-key compromise can do.
- Chainlink feeds are trusted for price but may be stale, zero, reverting or wrong-decimals; the paymaster must degrade safely.
- Users' smart accounts are untrusted callers; ERC-20 tokens are untrusted except for the owner-listed ones (fee-on-transfer, rebasing and callback tokens are not supported; confirm that nothing breaks for those if listed by mistake).
- Agents hold session keys that are bounded by on-chain policies (SmartSessions + `RecipientAllowlistPolicy`) and by backend limits. A compromised backend must not exceed the on-chain policy.

## 3. Evidence we already have

| Evidence | Where | Result |
|---|---|---|
| Unit + scenario tests | `test/contracts/*.test.cjs` (`scripts/run-contract-tests.sh`, CI `contracts` job, blocking) | 97 tests |
| Property / invariant tests (seeded, reproducible) | `test/contracts/paymaster.fuzz.test.cjs` | Quote equals an independent JS model for random decimals/prices; monotonic in amount; random validate/postOp sequences conserve tokens, never charge more than the pre-charge, and charge exactly the model price when prices are in bounds. Mutation check: removing the refund is caught |
| Injected-bug check (Phase B) | paymaster suite | 5 of 5 injected bugs caught |
| Static analysis | Slither 0.11.6 in CI, gated by `slither-accepted.json` | 3 High, 10 Medium, 21 Low; all High/Medium triaged in `docs/SLITHER-TRIAGE.md`, none exploitable |
| Source fixes found by testing | `Erc20Paymaster.sol` | A paused token could be re-added; 0-decimals tokens could not be managed. Fixed (new deployments only) |

Not done (be honest with the auditor): no Foundry/Echidna campaign, no formal verification, no mainnet fork test, deployed testnet
paymaster still runs the pre-fix bytecode.

## 4. Known issues and design notes to confirm

1. `postOp` can charge less than gas cost when live prices move outside the `maxNativePriceUsd` / `minTokenPriceUsd` bounds (the paymaster absorbs the loss). Bounds must be reviewed by ops on every price regime change. Question: is the cap on loss per op acceptable, or should postOp revert-protect differently?
2. `postOp` falls back to last-good prices (<= `FALLBACK_PRICE_AGE`) or keeps the pre-charge when feeds are broken, by design (a reverting postOp would charge the worst case and drop the call). Confirm the choice under EntryPoint v0.7 semantics.
3. `tokenConfigs` getter and ABI are unchanged by the Phase B fix; only the `_knownToken` bookkeeping was added.
4. Multisig `execTransaction` allows delegatecall to allowlisted targets only (Slither: accepted, by design).
5. Slither accepted entries and their reasons: `docs/SLITHER-TRIAGE.md`.

## 5. Questions we want answered

- Can any path let a non-owner, non-EntryPoint caller move paymaster tokens or deposit?
- Can an attacker make the paymaster's pre-charge smaller than its true postOp cost repeatedly (price/decimal edge cases, huge `maxCost`, 0-decimal tokens)?
- Recovery: can guardians, in any order or timing, take an account with fewer than the threshold, or can the owner be locked out by a malicious guardian set? Replay across chains/accounts?
- WebAuthn: challenge binding, origin/rpIdHash/flags checks, signature malleability, P-256 precompile/library failure modes.
- Allowlist policy: bypass through batch calls, delegatecall, native value, or encoded-recipient ambiguity.
- CREATE3: address squatting, salt-collision front-running across chains.
- Backend boundary: can a stolen session token or a compromised API server sign beyond on-chain policy?

## 6. Reproduce everything

```bash
npm ci
npx hardhat compile
scripts/run-contract-tests.sh                       # all contract tests incl. fuzz
FUZZ_SEED=123 FUZZ_RUNS=200 scripts/run-contract-tests.sh test/contracts/paymaster.fuzz.test.cjs   # deeper, reproducible
scripts/run-slither.sh && python3 scripts/slither-gate.py slither-out slither-accepted.json
```

## 7. Choosing and running the engagement (My judgment, not verified quotes)

- Pick firms with ERC-4337 / account-abstraction audit history; ask for a fixed scope (the table above), a fix-review round included, and a public report.
- Freeze the commit; no feature merges to `contracts/` during the audit. Fixes go on a branch and are re-reviewed.
- After the audit: publish the report, update `SLITHER-TRIAGE.md`, then open a bug bounty (see `PRODUCTION-PHASE-C.md`).
