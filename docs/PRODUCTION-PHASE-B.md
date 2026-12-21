# Production readiness — Phase B, part 1 (2026-12-09)

Branch `chore/phase-b-contracts-observability`, stacked on `chore/phase-a-prod-readiness`. Nothing here changes the
default behaviour of the deployed services: `PROCESS_ROLE` defaults to `all`, `/metrics` is off without a token, and
the new contract tests and Slither job touch no deployed code.

## What changed

| Area | Change |
|---|---|
| Contract tests | `test/contracts/*.test.cjs` (node:test + ethers on a throwaway Hardhat chain): paymaster 37, social recovery 18, multisig + factory 26, CREATE3 7, WebAuthn 8 = **97 tests**. Run: `npx hardhat compile && scripts/run-contract-tests.sh`. CI job `contracts` (blocking). |
| Static analysis | `scripts/run-slither.sh`, CI job `slither` (Slither 0.11.6, report-only, uploads `slither-out/`). **Not run locally** (the sandbox cannot download solc): triage the first CI report, then gate. |
| Worker split | `PROCESS_ROLE=all\|api\|worker`. `api` starts no polling loops or event consumers; `worker` runs them (Redis leases make several replicas safe). Webhook HTTP ingestion stays on every role. Needs `REDIS_URL` (the event bus is Redis Streams; SSE clients on `api` replicas see events published by `worker`). |
| Metrics | `GET /metrics`, **404 unless `METRICS_TOKEN` (>= 32 chars) is set**, then `Authorization: Bearer <token>`. `http_request_duration_seconds{method,route,status_class}`, `http_rate_limited_total`, `dependency_up{dependency}`, `dependency_consecutive_failures{dependency}`, `process_role_info{role}`, Node runtime metrics. Library: `@prometheus-io/client` 0.16.1 (`prom-client` 15.x is deprecated in its favour). |
| Env checks | `PROCESS_ROLE` in {all, api, worker}; `METRICS_TOKEN` >= 32 chars. |

## Contract findings (from reading the code and from the tests)

Nothing here lets a third party take funds. Items 1, 2 and 7 were fixed afterwards (see "Follow-up commits"); the rest are open.

| # | Contract | Severity | Finding |
|---|---|---|---|
| 1 | `MultiTokenPaymaster` | Low | A paused token can be `addToken()`-ed again (`already added` only guards enabled tokens): `supportedTokens` lists it twice. |
| 2 | `MultiTokenPaymaster` | Low | A 0-decimals token can be added but never paused or re-fed: `setTokenEnabled`/`updateTokenFeed` treat `decimals > 0` as "known". Fix: store an explicit `exists` flag. |
| 3 | `MultiTokenPaymaster` | Info | `validatePaymasterUserOp` reverts (SafeERC20) instead of returning a validation failure when allowance/balance is short. Bundlers see a simulation revert; acceptable but not "soft". |
| 4 | `SocialRecoveryValidator` | Info | A second `onInstall` without `onUninstall` leaves the first guardian set flagged `isGuardian`. Nexus refuses double installs, so it needs a non-Nexus host to matter. Fix: clear the old list in `onInstall`. |
| 5 | `WebAuthnValidator` | Info | ERC-1271 with a malformed or un-wrapped signature **reverts** (ERC-7739 base) instead of returning `0xffffffff`. Callers using `staticcall` treat both as "invalid". |
| 6 | `SafeMultiSigFactory` | Info | Invalid owners/threshold surface as `DeploymentFailed()`, hiding the inner reason. A stale doc-comment mentions a removed CREATE path. |
| 7 | `SafeMultiSigUUPS` | Info | Depends on `@openzeppelin/contracts-upgradeable` 4.9.6 but it is **not declared** in `package.json` (resolves transitively next to OZ 5.6.1). Declare it (or move to 5.x) before relying on reproducible builds. |

Checked and fine: multisig signature ordering/replay (nonce, chain id, wallet address), high-s rejection, delegatecall
allowlist, 2-day upgrade timelock with guardian veto, the v1.1.0 timelock-bypass regression, guardian-change timelock,
CREATE3 address independence from creation code, caller-namespaced salts, recovery one-shot consumption and ERC-7562
`validAfter` encoding, paymaster solvency (user is never charged below gas value, never above the pre-charge) over 40
seeded random price/gas combinations.

**Test quality check:** five deliberate bugs injected into `Erc20Paymaster.sol` (markup 110->100, stale-price check
removed, disabled-token check bypassed, refund of the whole pre-charge, EntryPoint-only check removed) were each caught
by the suite (1-18 failing tests per mutant). Not done for the other contracts.

## Running the worker split (not applied on Railway)

```
api    service:  PROCESS_ROLE=api     (scale to 2+, public domain)
worker service:  PROCESS_ROLE=worker  (1-2 replicas, private networking only, same DATABASE_URL/REDIS_URL/secrets)
```
Both need the same variables as today. Keep the existing single service on `PROCESS_ROLE` unset until the split has
run on staging. New accounts still get their first sync from the `api` replica that created them (the in-process
listener stays on every role); the worker handles the periodic passes.

## Prometheus

```
scrape_configs:
  - job_name: aa-backend
    metrics_path: /metrics
    authorization: { type: Bearer, credentials_file: /etc/prometheus/aa-metrics-token }
    static_configs: [{ targets: ["backend.internal:3001"] }]
```
Starter alerts: `dependency_up == 0` for 2m (page); `sum(rate(http_request_duration_seconds_count{status_class="5xx"}[5m])) / sum(rate(http_request_duration_seconds_count[5m])) > 0.02` for 10m; `histogram_quantile(0.95, sum by (le,route) (rate(http_request_duration_seconds_bucket[5m]))) > 2` for 10m; `rate(http_rate_limited_total[5m]) > 5`; `nodejs_eventloop_lag_p99_seconds > 0.5` for 5m.

## Not done in this part (and why)

| Item | Status |
|---|---|
| KMS key custody switch (`AGENT_KEY_PROVIDER=aws-kms-*`) | Needs an AWS account/key and a data migration for existing `SessionKey` rows; the code path and its unit test exist, no failover/rotation drill was run. |
| Managed Postgres with PITR, restore drill | Infrastructure change on Railway/another host; needs your decision and a maintenance window. |
| Domain metrics | Database-derived ones done (follow-up). Paymaster deposit and price-feed age still open: they need chain RPC, see `docs/RUNBOOK-PHASE-B-OPS.md` section 4. |
| Traces | Error tracking done (opt-in Sentry). Distributed tracing across services not done. |
| Prisma 7 + single schema, CSP enforce | Phase B part 3. |
| Slither triage, Foundry fuzz/invariant tests, external audit | Slither after the first CI report; audit before mainnet (Phase C). |

## Follow-up commits (same branch, after the first PR run)

| Change | Detail |
|---|---|
| Paymaster findings 1 and 2 fixed | `Erc20Paymaster.sol` tracks every token ever added in a private `_knownToken` mapping. A paused token can no longer be added twice, and a 0-decimals token can be paused, re-fed and re-priced. Public ABI unchanged. **Source change only:** an already deployed paymaster is not affected; the fix applies on the next deployment. The two KNOWN ISSUE tests became regression tests (97 tests; both new tests fail against the old contract). |
| Finding 7 fixed | `@openzeppelin/contracts-upgradeable` 4.9.6 declared in `package.json` and the lockfile. |
| Domain metrics | `webhook_events{status}`, `webhook_oldest_pending_age_seconds`, `userops_pending`, `userops_oldest_pending_age_seconds`, `chain_last_indexed_block`/`chain_last_sync_age_seconds`/`chain_sync_error{chain_id}`, `service_heartbeat_age_seconds{name}`, `domain_metrics_up`. Read from the database (no RPC), cached 15 s. |
| Error tracking | Opt-in `SENTRY_DSN` with `@sentry/node` 11.25.0; request data collection off and events scrubbed; `.env.example` documents `PROCESS_ROLE`, `METRICS_TOKEN`, `SENTRY_*`. |
| Slither | Fixed two script bugs (trailing-space remap, scoped npm packages), added a findings summary, `docs/SLITHER-TRIAGE.md` (all 3 High / 10 Medium triaged, none exploitable) and a blocking gate: `scripts/slither-gate.py` fails CI on any High/Medium finding not listed in `slither-accepted.json`. |
| Runbook | `docs/RUNBOOK-PHASE-B-OPS.md`: KMS switch, Postgres PITR and restore drill, error tracking, alert rules. Procedures only; not executed. |

Test totals at this point: 97 contract tests, 486 backend tests (1 suite skipped as before).
