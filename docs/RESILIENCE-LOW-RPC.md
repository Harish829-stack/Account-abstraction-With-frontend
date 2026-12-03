# Resilience, staleness and low-RPC design (2026-12-03)

## What changed
**Backend (apps/backend)**
- `common/multicall.ts` + `chain-reader.readLedgerBatch`: a FULL_SYNC is one Multicall3 `aggregate3` call (eth, usdc, allowance, aave, validators, market + block number) instead of ~11 RPC calls. Chains without Multicall3 fall back to per-resource reads (cached 10 min).
- `SmartAccount.ledgerBlocks` (JSONB, migration `20261203090000_ledger_blocks`): block + write time per field group. `updateLedgerGuarded` (row lock) refuses to overwrite newer data with an older read (lagging node, racing syncs). Guard expires after 120s so dev-chain resets / reorgs self-heal.
- `sync/sync.service.ts`: per-(chain, account) coalescing. Bursts merge into one read (debounce 50ms, cooldown 3s). A txHash is only a "need block >= N" hint with bounded retries, never a cooldown bypass.
- `common/log-throttle.ts`: Redis / receipt-worker outage logs are rate-limited (30s per key).

**Chatbot (chatbot-server)**
- `chatHistory.js`: server-side conversation memory in the shared kv store (Redis when `REDIS_URL` set). Key = verified wallet + chain + account. 1h idle TTL, 8h absolute cap, 20 turns x 2000 chars, plain text only.
- Answers older than 5 min, or given before a money-moving action / settings change, are labelled "[earlier answer, may be outdated]" before the model sees them. History is context only, never a source of truth.
- `GET /api/chat/history/:account` rehydrates the UI after browser storage is cleared or on another device; `DELETE` = new chat. History is cleared on authorize / revoke / remove.

**Frontend (AppContext.jsx)**
- Removed `usdc.on(Transfer/Approval)` (eth_getLogs polling per tab) and the browser bundler/EntryPoint receipt fallback. State comes from DB-backed endpoints: refresh on focus/online, plus 60s while the tab is visible.

## Deploy notes
`prisma migrate deploy && prisma generate`. New env (all optional): SYNC_DEBOUNCE_MS, ACCOUNT_SYNC_COOLDOWN_MS, SYNC_CHAIN_CACHE_MS, SYNC_LAG_RETRIES, SYNC_LAG_DELAY_MS, LEDGER_BLOCK_GUARD_TTL_MS, MULTICALL3_ADDRESS, MULTICALL_UNSUPPORTED_TTL_MS, REDIS_LOG_THROTTLE_MS. Confirm Multicall3 exists on each target chain (`cast code 0xcA11bde05977b3631167028862bE2a173976CA11`).

## Verified / not verified
Verified: backend `tsc` clean; jest 352 pass (new suites: multicall, log-throttle, ledger-guard, ledger-batch, sync.service); chatbot `npm test` 66/66 (new chatHistory suite); frontend eslint 0 errors.
Not verified: real Postgres migration, live RPC/Multicall3, browser behaviour, vite build (mounted node_modules is macOS-built). One pre-existing failure in `test/webhooks.spec.ts` ("stays closed unless explicitly enabled", webhook WIP files, not touched here).

## Remaining roadmap
Frontend UI call to GET chat history on load; push (SSE) instead of 60s poll; SmartSessions event poll; AgentUsage/AgentRecipient tables; separate non-persistent Redis for chat; route chatbot RPC through the backend gateway; sync endpoint ownership + rate limiting; allowlist policy audit/deploy.
