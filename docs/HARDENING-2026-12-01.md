# Platform hardening pass (2026-12-01)

## Fixed

### Backend (apps/backend)
- **Agent signer did not bound gas or paymaster.** A compromised caller could make an agent sign an op with an absurd fee (draining the account's ETH to the bundler) or route it through any paymaster. Now: every gas limit <= 10M, `maxFeePerGas` <= `AGENT_MAX_FEE_PER_GAS_WEI` (500 gwei), worst-case cost <= `AGENT_MAX_GAS_COST_WEI` (0.05 ETH), paymaster must be the chain's own or allow-listed.
- **Agent swaps with no slippage protection.** The signer now refuses `swapExactETHForTokens` with `amountOutMin = 0`.
- **Chain reader bypassed the RPC gateway** (new ethers provider per read, several per sync, WebSocket providers never closed, no failover). All reads now go through `jsonRpcCall`.
- **Stale Chainlink prices shown as current.** Prices older than `PRICE_FEED_MAX_AGE_SECONDS` (3 h) or from incomplete rounds are ignored.
- **Account sync could be used to flood the RPC** (fire-and-forget, unthrottled). Identical syncs now share one run, with a 3 s cooldown.
- **Address case broke lookups and created duplicates** (financial agent and chatbot lowercase addresses; rows are stored as first received). All smart-account lookups are case-insensitive and upserts no longer duplicate.
- **`/health/ready` required a session** (orchestrator probes got 401) and echoed raw driver errors. Now public, 503 when not ready, generic messages, 3 s per-dependency timeout.
- **CORS reflected any origin** when `CORS_ORIGINS` was unset. Now defaults to `AUTH_ORIGIN` only.
- Security headers (nosniff, frame deny, no-referrer, no-store, HSTS in production), `x-powered-by` removed, `TRUST_PROXY`, rate-limiter memory cleanup, graceful shutdown hooks (workers stop and leases release on SIGTERM), HTTP keep-alive/request timeouts.
- Admin chain endpoints accepted any string as RPC/bundler/explorer URL; now http(s) only, no embedded credentials.
- Receipt verification (`POST /actions/events`) returned 500 for operations the app had not reported; now updates only if present.

### chatbot-server
- **Paymaster routing crashed** (`isSmartSessionAgent` was undefined): with a paymaster configured every chat failed with "not enough funds for gas".
- **Model output trusted as-is:** `repeat` ("abc" -> NaN ops, negative), unvalidated recipients (zero address, the account itself), zero/negative amounts, malformed JSON arguments. All validated now; token and protocol addresses only from config.
- **Swaps used `amountOutMin = 0`.** Minimum output now from the router's price feed minus `SWAP_SLIPPAGE_BPS` (1%); no fresh price, no swap.
- **Concurrent chats for one account reused the same nonce**; retried requests could send twice. Per-account lock and `Idempotency-Key` support (concurrent duplicates get 409).
- Hard-coded ETH price ($2500) for paymaster routing; now the backend's cached Chainlink price.
- New provider (and WebSocket) per request; `/config` fetched per request with no timeout; Groq and bundler calls without timeouts. All bounded/cached now.
- Unvalidated path/query values forwarded into backend URLs (`status/:address`, `txHashRevoke`); unhandled errors in the status route; CORS `*` default; default port 3001 clashed with the backend; per-wallet chat rate limit (`CHAT_RATE_LIMIT_PER_MINUTE`); message size cap; graceful shutdown.

### financial-agent
- **Identity from the model:** `chainId`, `walletAddress` and the proposal's `smartAccountAddress` were taken from LLM arguments first. Now always from the session.
- **Prompt injection via the request body:** client `liveContext` was injected as "absolute truth"; client history could contain forged `system`/`tool` turns. Live context is now read server-side; history keeps only plain user/assistant text, bounded.
- Proposal `calls`/`action`/summary unvalidated; quote params unvalidated; price "stale" flag ignored age; Groq without timeout; container ran `npm run dev` (node --watch); CORS `*` default; graceful shutdown.

### Contracts
- **MultiTokenPaymaster `postOp` could revert on a stale/broken feed.** Under EntryPoint v0.7 that reverts the user's call while the worst-case pre-charge is kept. postOp now never reverts on price problems: it uses the last good prices (<= 1 day) or keeps the pre-charge, and emits `PriceFallback`. Header comment offsets corrected. **Needs redeploy** to take effect.

### Frontend
- Etherscan API key was shipped in the public bundle (`VITE_ETHERSCAN_API_KEY`); explorer fallback removed (history comes from the backend indexer).
- Bundler calls send the wallet session token when `/config` hands out the backend proxy (enables `CONFIG_BUNDLER_VIA_PROXY=true`).

### Config / infra
- `.env.example` files set the Sepolia **Uniswap router to the WETH address** (swaps would silently wrap ETH). Cleared, with a warning.
- Containers ran as root; `npm` as PID 1 swallowed SIGTERM; no health checks; Postgres/Redis published on all interfaces with default passwords; Redis without persistence (sessions/events lost on restart); `depends_on` without health conditions. All fixed in Dockerfiles and `docker-compose.yml`.

## Verification
Backend: tsc, eslint, `nest build`; 239 Jest tests (incl. Redis Streams integration) + 10 Postgres integration tests; 19-check end-to-end run of the built app. chatbot-server: 43 node tests + 9-check end-to-end run of the real server against mock backend/RPC/bundler/LLM. financial-agent: 3 tests. Frontend: eslint (0 errors), 12 tests, `vite build`. Paymaster: compiled with solc 0.8.27 and 6 EVM tests (fresh, stale, reverting feed, no price, access control).
