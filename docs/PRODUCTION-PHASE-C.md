# Phase C: pre-launch hardening

Branch `chore/phase-c-prelaunch` (from `chore/phase-a-prod-readiness`). Never merged into `feat/rpc-gateway-webhook-indexer`; Railway untouched.
Defaults preserve today's deployment.

## What the code now gives you

| Item | Where | Notes |
|---|---|---|
| Paymaster deposit + feed-age metrics | `apps/backend/src/metrics/paymaster-metrics.service.ts` | Read only when `/metrics` is scraped, cached 5 min, single-flight, via the RPC gateway, max 2+2+3 x 5 eth_calls per chain with a paymaster. `PAYMASTER_METRICS_ENABLED=false` turns it off. No scrape (no `METRICS_TOKEN`) = no RPC |
| Paymaster property / invariant tests | `test/contracts/paymaster.fuzz.test.cjs` | Seeded; `FUZZ_SEED`, `FUZZ_RUNS`; CI runs it with the other contract tests |
| Pre-audit package | `docs/PRE-AUDIT-PACKAGE.md` | Scope, trust model, evidence, questions |

New metrics: `paymaster_metrics_up{chain_id}`, `paymaster_deposit_eth{chain_id}`, `paymaster_native_feed_age_seconds{chain_id}`, `paymaster_token_feed_age_seconds{chain_id,token}`.

### Alert rules to add (Prometheus syntax; tune thresholds per chain)

```yaml
- alert: PaymasterDepositLow
  expr: paymaster_deposit_eth < 0.05          # about 20 sponsored ops of headroom; set from your gas profile
  for: 10m
- alert: PaymasterFeedStale
  expr: paymaster_native_feed_age_seconds > 3000 or paymaster_token_feed_age_seconds > 3000   # contract rejects at 3600 (MAX_PRICE_AGE)
  for: 5m
- alert: PaymasterUnreadable
  expr: paymaster_metrics_up == 0
  for: 15m
```

## What code cannot do for you (checklist before real funds)

1. **External audit** of the contracts and the signing/session boundary: `PRE-AUDIT-PACKAGE.md`. Freeze the commit, fix, re-review, publish.
2. **Redeploy the fixed paymaster** on a testnet, run the e2e, then mainnet. The deployed testnet bytecode is the pre-fix one.
3. **Ownership**: transfer paymaster ownership to a multisig (the repo's `SafeMultiSigUUPS` or a Safe) behind a timelock (e.g. 24-48 h on feed/floor/withdraw changes). Keep an emergency pause (disable tokens) that is faster than the timelock. Test the transfer on testnet first. Never keep the deployer key as owner.
4. **Mainnet chain catalog entry**: new chain row with its own RPC pool and bundler, `viewOnly` first, then enabled with conservative values: low per-agent daily budgets, low paymaster caps (`maxNativePriceUsd`, per-op gas), small `SponsorPolicy` budget, allowlisted recipients only. Raise caps in steps after observed good behavior.
5. **Key custody**: switch `AGENT_KEY_PROVIDER` to KMS (`RUNBOOK-PHASE-B-OPS.md` section 1) and run the failover drill before mainnet.
6. **Bug bounty**: after the audit report is public. Scope = contracts + API; set severity tiers and a payout for critical issues that is credible against funds at risk; publish a `SECURITY.md` contact first.
7. **Secrets**: rotate everything listed in `PRODUCTION-PHASE-A.md` (found in old git history). Not done by me.

## Incident runbook (first 15 minutes)

| Symptom | First action | Then |
|---|---|---|
| Suspected key or session compromise | Pause all agents (`POST /agents/.../pause` or flip the global pause), revoke sessions in SmartSessions, rotate the KMS key / `AGENT_KEY_PROVIDER` secret | Preserve logs, tell users, post-mortem |
| Paymaster drained or mispriced | Disable tokens (`setTokenEnabled(token,false)`) from the emergency path, stop sponsoring in `SponsorPolicy` | Withdraw remaining deposit to the multisig, review feeds and floors |
| Feed stale / wrong | Disable the affected token; do not raise bounds to "make it work" | Wait for Chainlink recovery, then re-enable |
| Bundler down | Fail over the bundler URL (second provider), watch `userops_pending` and oldest age | Reconcile pending ops after recovery |
| RPC provider down/rate-limited | Gateway fails over automatically; confirm second provider in the pool | Add capacity, never raise polling |
| Redis down | API stays up (degraded: no SSE push, DependencyGate pauses workers); restore Redis | Check stream backlog drains |
| Postgres primary down | Failover/restore per `RUNBOOK-PHASE-B-OPS.md` | Verify `chain_last_sync_age_seconds` returns to normal |

On-call: one named primary and one backup, alerts to a pager (not only email), a written escalation to whoever holds the multisig keys.

## Chaos drills (run on staging, each once before mainnet, then quarterly)

Pass criterion for each: the alert fires within its `for:` window, the documented action restores service, and no funds move unexpectedly.

1. Block the primary RPC (gateway fails over; no user-visible error beyond latency).
2. Block the bundler (sends fail clearly; pending ops reconcile after).
3. Stop Redis for 5 min (API serves reads; workers pause; recovery drains the backlog).
4. Kill the Postgres primary / restore from PITR to a new instance (RUNBOOK-PHASE-B-OPS section 3).
5. Make a feed stale (testnet mock): paymaster alert fires, op validation falls back or rejects as designed.
6. Revoke the KMS key permission for one minute: signing fails closed, alert fires, nothing is signed locally.

## Not done in Phase C (needs you or a third party)

External audit, ownership transfer, mainnet catalog entry and caps, bounty, on-call setup, running the drills, KMS failover drill, managed Postgres.
Also not done: Foundry/Echidna campaign (solc download is blocked in this sandbox; CI could run one later), fuzz tests for social recovery, multisig and the allowlist policy (the paymaster, which holds funds, comes first).
