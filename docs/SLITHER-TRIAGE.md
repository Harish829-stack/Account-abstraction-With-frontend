# Slither triage (CI run 13, commit 28f74ef, Slither 0.11.6, solc 0.8.27)

Status: **partial**. `Erc20Paymaster.sol` did not compile under Slither in that run (missing remappings for `@chainlink/` and
`@account-abstraction/`, fixed afterwards in `scripts/run-slither.sh`), so its findings are not triaged yet; read them from the
next CI run's job summary. `RecipientAllowlistPolicy.sol` reported one item (below). Detector impact and confidence come
from Slither; the verdict and reason are a manual review of the code plus the 97-test contract suite.

| Contract | Detector | Verdict | Why |
|---|---|---|---|
| SafeMultiSigUUPS | controlled-delegatecall (`execTransaction`) | **Accepted, by design** | A DelegateCall is allowed only when `delegateCallAllowlist[to]` is true (checked before the call) and only after threshold owner signatures. Tests: delegatecall allowlist, owner-only allowlist changes. Keep the allowlist minimal; every entry can run code in the wallet's context. |
| SafeMultiSigUUPS | reentrancy-events | **Accepted** | `nonce` is incremented and signatures verified before the external call; only the success/failure event is emitted afterwards, so a re-entrant call cannot reuse the signature and the only effect is event ordering. |
| SafeMultiSigUUPS | timestamp (x4) | **Accepted** | These are the 2-day upgrade and guardian timelocks; a miner can move `block.timestamp` by seconds, not days. Two of the four (`vetoUpgrade`, `vetoGuardianChange`) are zero-checks on struct fields, not time comparisons. |
| SafeMultiSigUUPS | incorrect-equality (`p.proposedAt == 0`) | **Accepted** | Sentinel for "no pending change", never a balance or timestamp race. |
| SafeMultiSigUUPS | uninitialized-local (`currentOwner`) | **Accepted** | Intentional zero default; every branch assigns it or reverts, and `currentOwner <= lastOwner` rejects zero. |
| SafeMultiSigUUPS | missing-zero-check (`_guardian`, `newGuardian`) | **Accepted, by design** | `address(0)` means "no upgrade guardian" and is documented; replacing or removing an existing guardian is timelocked with a veto. Tests: guardian lifecycle. |
| SafeMultiSigUUPS | missing-zero-check (`execTransaction.to`) | **Accepted, owners' risk** | Needs threshold owner signatures; a call with value to `address(0)` burns that value. A guard (`to != 0`) would be a safe hardening if the contract is ever redeployed. |
| SocialRecoveryValidator | unused-return (`tryRecover` third value) | **False positive** | The ignored value is the unused error-hash; `recovered` and `err` are both checked on the next line. |
| SocialRecoveryValidator | timestamp (`canRecover`) | **Accepted** | Recovery timelock (`executeAfter`). |
| RecipientAllowlistPolicy | uninitialized-local (`prev`) | **Accepted** | Starts at zero so the first recipient must be above it; the loop enforces strictly ascending recipients (rejects duplicates). |
| WebAuthnValidator, CREATE3Factory | none | n/a | 0 results. |
| MultisigFactory | same results as `Multisig.sol` (it imports it) | see above | |

Open: Erc20Paymaster (not analysed yet). After it is read, `slither.db.json` plus a gate step can make Slither blocking for
High-impact findings.
