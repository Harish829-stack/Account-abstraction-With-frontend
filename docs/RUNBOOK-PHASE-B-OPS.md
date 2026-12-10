# Operations runbook: key custody, database recovery, error tracking (Phase B)

These are procedures to run, not features that were exercised here. Nothing below was executed against production or
against a real AWS account; steps marked **Unverified** depend on a platform feature or credential that was not available.

## 1. Agent key custody (`AGENT_KEY_PROVIDER`)

Supported values (checked at startup, see `apps/backend/src/config/env.validation.ts`): `local` (default), `aws-kms-envelope`
(session-key secrets encrypted with a KMS data key; needs `AWS_REGION`, `AGENT_KMS_KEY_ID`), `aws-kms-sign` (the key lives in KMS and
signs; needs `AWS_REGION`). Unit tests with an in-memory KMS cover unlock, encryption context and low-s normalisation
(`apps/backend/test/agent-keys.kms.spec.ts`).

Before switching a live environment:
1. Create the KMS key (secp256k1 sign-and-verify for `aws-kms-sign`; symmetric for `aws-kms-envelope`) in the same region, with a key policy that allows only the backend role. Enable CloudTrail logging for the key.
2. Decide what happens to existing `SessionKey` rows: keys created under `local` stay readable only while `AGENT_KEY_ENCRYPTION_KEY` is kept. **Unverified:** there is no re-wrap tool in the repo, so the safe route is to let old agent keys expire or be revoked on-chain, and create new ones under KMS.
3. Staging drill (do this before production): switch provider, create an agent, send one user operation, revoke it, then roll back the variable and confirm old keys still work. Record the outcome in the incident log.
4. Rotation: for envelope mode, rotate the KMS key (automatic yearly rotation keeps old versions decryptable). For sign mode a new key means a new agent address and a new on-chain session.

## 2. Postgres backup, point-in-time recovery and restore drill

Facts that decide the design: the backend uses Postgres for the ledger (user operations, sessions, webhook queue); Redis holds
only cache, leases and the event stream and can be lost without losing state.

Target (my judgment, adjust to your tolerance): RPO <= 5 minutes, RTO <= 1 hour.
1. Use a managed Postgres with point-in-time recovery enabled (WAL archiving). **Unverified for Railway:** check that your plan's Postgres offers PITR or scheduled backups and how long they are retained; if it only offers daily snapshots, the RPO is up to 24 hours and a managed provider with PITR is the stronger choice before mainnet.
2. Independent logical backup, nightly: `pg_dump --format=custom --no-owner "$DATABASE_URL" > backup-$(date +%F).dump`, stored in a different account or region, encrypted, retention 30 days.
3. Restore drill, quarterly and after any major migration:
   - Create an empty scratch database (never restore over production).
   - `pg_restore --no-owner --dbname "$SCRATCH_URL" backup.dump`
   - From `apps/backend`: `DATABASE_URL="$SCRATCH_URL" npx prisma migrate status` must report no pending or failed migrations.
   - Compare row counts of `UserOperation`, `SmartAccount`, `SessionKey`, `WebhookEvent` with production (counts should be within the backup window).
   - Boot a backend against the scratch database with `PROCESS_ROLE=api` and check `/health`.
   - Record the time taken; that is your measured RTO.
4. After a restore, expect the receipt tracker and indexer to re-scan from `Chain.lastIndexedBlock`; the user-operation upsert is idempotent by design.

## 3. Error tracking and traces

Errors: set `SENTRY_DSN` (https), `SENTRY_ENVIRONMENT`. Off when unset. The SDK is configured to collect no headers, cookies,
bodies or query strings, and events are scrubbed of 32-byte hex values and bearer tokens. Verify with a deliberate test error in
staging before relying on it: trigger a 500, open the event in Sentry, and confirm there is no request section.
Traces: `SENTRY_TRACES_SAMPLE_RATE` defaults to 0; start at 0.05 on staging. Distributed tracing across the backend, chatbot and
frontend was not implemented.

## 4. Alerts to create from `/metrics`

See `docs/PRODUCTION-PHASE-B.md` for the scrape config. Database-derived signals added in this phase:
`domain_metrics_up == 0` for 5m (metrics cannot read the database); `webhook_oldest_pending_age_seconds > 300` for 5m (webhook
queue stuck); `userops_oldest_pending_age_seconds > 900` (operations not resolving: bundler or tracker problem);
`chain_sync_error == 1` for 10m; `chain_last_sync_age_seconds > 600`; `service_heartbeat_age_seconds > 300` for the webhook manager.
Not covered because they need chain RPC (the project's scarcest resource): paymaster EntryPoint deposit and price-feed age.
If you want them, add a low-frequency job (every 5 minutes, one `getDeposit` and one feed `latestRoundData` per chain) that
writes to the database, and expose it through the same gauges.
