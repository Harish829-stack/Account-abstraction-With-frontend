# Attack-surface testing (extra hardening)

Date: 2026-12-11. Branch: `chore/phase-d-assurance` (extra hardening; not part of the original Phases A–C plan).

## 1. Threats researched (public sources) → component → test

| Threat | Source | Component | Test added |
|---|---|---|---|
| Incorrect access control on admin/privileged functions | Trail of Bits, "Six mistakes in ERC-4337 smart accounts" (2026-03-11) | Paymaster, SocialRecoveryValidator, WebAuthnValidator, CREATE3Factory, RecipientAllowlistPolicy, Multisig factory/UUPS | `access-control.sweep.test.cjs` (every state-changing ABI function called by a stranger; public-by-design functions listed explicitly) |
| Incomplete signature validation / replay / cross-wallet and cross-chain reuse | Trail of Bits (items 2, 4); Cantina signature-surface notes | Multisig | `multisig.fuzz.test.cjs` (random owner sets/thresholds; too few, unordered, duplicate, non-owner, replayed, unknown type; domain separation; owner-set model invariant; admin only via wallet) |
| State modification during validation | Trail of Bits (item 3); ERC-7562 | SocialRecoveryValidator | `social-recovery.fuzz.test.cjs` (model-based state machine, isolation, uninstall, exact-calldata acceptance, deterministic delay-clock edge) |
| Paymaster gas griefing, post-op charging bypass | OSec paymaster review; OpenZeppelin AA audits | Paymaster | Phase C `paymaster.fuzz.test.cjs` (re-run here) |
| Calldata/selector smuggling past policy | general policy-engine practice | RecipientAllowlistPolicy | `allowlist-policy.fuzz.test.cjs` (selector binding, dirty upper bits, other account/config, short calldata, write-once init) |
| Prompt injection + excessive agency (LLM drives funds) | Grok/Bankrbot drain (May 2026, MetaMask report), arXiv 2503.16248, OWASP LLM Top 10 | chatbot-server `validateToolCalls` | `toolValidation.fuzz.test.js` (4000 adversarial outputs per seed vs an independent oracle: nothing outside the agent grant is ever approved; liveness check; regression for the bug below) |

## 2. Findings

1. **Fixed:** `isToolAllowed` threw `TypeError` for scopes such as `constructor` or `__proto__` (prototype lookup). It failed closed, but by crashing rather than refusing. It now returns `false` for any scope that is not an own property of `TOOL_NAMES_BY_SCOPE`. Regression test included.
2. **Observation (intentional):** `SocialRecoveryValidator.validateUserOp` mutates storage during validation (bumps the epoch, one-shot) and returns `executeAfter << 208` as validationData. It is account-keyed and needs the new owner's signature, so it is not a shared-state grief, but it deviates from the ERC-7562 default and must be confirmed against a bundler (section 5).
3. Test-helper fix: `revertText` now surfaces non-RPC JS errors instead of treating them as an empty revert.

## 3. Evidence the tests can fail (mutation checks)

Each mutant was applied, the matching suite failed, and the source was restored:

- Allowlist policy: dirty-upper-bits check removed → caught.
- Multisig: owner ordering check removed → caught.
- Social recovery: `approvalCount + 1 >= threshold` → caught by the deterministic edge test.
- toolValidation: recipient-grant check removed → caught; max-amount check removed → caught.

Full-suite results on this branch (local): backend jest 492 passed / 4 skipped (52 suites), tsc and eslint clean; chatbot-server 100/100 plus eval dry run 23/23; frontend 47/47; smart-sessions unit 15/15; all contract suites pass (paymaster 38, create3 7, webauthn 8, multisig 26 + fuzz, social-recovery 18 + fuzz, allowlist fuzz, access sweep, paymaster fuzz); `npm audit --omit=dev`: 0 vulnerabilities in backend, chatbot-server and frontend. CI (solc 0.8.27) is the final confirmation.

## 4. Reproduce

```
ARTIFACTS_DIR=<compiled artifacts> bash scripts/run-contract-tests.sh test/contracts/<file>.test.cjs
FUZZ_SEED=<n> FUZZ_RUNS=<n> ...        # contract fuzz tests
FUZZ_SEED=<n> npm test                 # in chatbot-server
```

## 5. Not covered / Unverified

- ERC-7562 validation-rule compliance (needs a bundler tracer).
- Foundry/Echidna invariant campaign.
- Live bundler + EntryPoint end-to-end on a testnet.
- LLM-in-the-loop injection testing (the gate is tested, the model is not).
- External audit.
