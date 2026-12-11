# Slither triage (CI run 13, commit 28f74ef, Slither 0.11.6, solc 0.8.27)

Status: **complete for CI run 14 (commit 3c06b69)**: 3 High, 10 Medium, 21 Low across 7 reports (MultisigFactory repeats the
Multisig findings because it imports it). No finding is exploitable as written. Every High and Medium finding is accepted
below with a reason and is listed in `slither-accepted.json`; `scripts/slither-gate.py` fails CI when a High or Medium finding
appears that is not listed (or appears more often than listed). Low findings are reported only. Verdicts are a manual review of
the code plus the contract test suite, not a formal audit.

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
| Erc20Paymaster | arbitrary-send-erc20 (High) | **Accepted, by design** | `validatePaymasterUserOp` is `onlyEntryPoint` and pulls the pre-charge from `userOp.sender`. The EntryPoint verifies that sender's signature before calling the paymaster, and the account must have approved the paymaster; any other caller reverts (a mutant that removed the check was caught by the suite). |
| Erc20Paymaster | unused-return x4 | **False positive** | `latestRoundData()` returns five values; price > 0, `answeredInRound >= roundId` and `updatedAt` freshness are all checked. Only `startedAt` is ignored. |
| Erc20Paymaster | timestamp x3 | **Accepted** | Price-staleness windows (`MAX_PRICE_AGE`, `FALLBACK_PRICE_AGE`) are the point of the code; seconds of validator drift do not matter against hours/days windows. Tests cover stale, future-dated and negative feeds. |
| Erc20Paymaster | reentrancy-events (`deposit`) | **Accepted** | The only external call is `EntryPoint.depositTo`, a trusted contract; the event is emitted after it. |

To accept a new finding: fix it if it is real; otherwise add it to `slither-accepted.json` with a reason in the same PR.
