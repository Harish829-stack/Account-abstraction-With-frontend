# Production readiness — Phase A (2026-12-09)

Branch `chore/phase-a-prod-readiness`. Scope: runtime, dependencies, startup checks, rate limits, CI gates, static
hosting headers. No contract, migration or API-shape changes.

## What changed

| Area | Change |
|---|---|
| Runtime | Docker images `node:24-alpine` (Node 20 reached end of life 2026-04-30). `engines: >=22.12.0 <25` in every package; `.nvmrc` = 24 (Railpack uses it for the frontend). |
| Dependencies | `npm audit --omit=dev` is 0 in backend, chatbot, frontend, smart-sessions (was 10 / 7 / 53 / 2). Unused Dynamic Labs SDK removed from the frontend (never imported). `ws` overridden to ^8.23 (ethers pins an old one). Backend overrides `effect` ^3.22.6 and `deepmerge-ts` ^8.0.2 (Prisma 6 CLI config loader). |
| Startup checks | Backend `src/config/env.validation.ts`, chatbot `httpLimits.js`. In `NODE_ENV=production` the process exits on bad config (names only, never values); elsewhere it warns. |
| Rate limits | Redis fixed window shared by all replicas, **on by default**: backend 300/min per client, chatbot 120/min per client and `CHAT_RATE_LIMIT_PER_MINUTE` (20) per wallet. `RATE_LIMIT_MAX=0` turns the general limit off. Falls back to per-process if Redis is down (fail open). Health probes, signed webhooks and calls with the signing-service token are exempt. Existing fail-closed sign-in limits are unchanged. |
| Process | `unhandledRejection` logged; `uncaughtException` logged and exits for a restart. Request log drops query strings. |
| Frontend hosting | `serve@14.2.8` pinned as a dependency (no npm fetch at boot) + `public/serve.json`: nosniff, frame deny, HSTS, referrer and permissions policy, **CSP in report-only mode**, immutable caching for `/assets`, no-cache for HTML. |
| CI (files under `.github/`, apply by hand) | Node 24; frontend tests now run; `security` job (payload check, `npm audit` gate, gitleaks over full history); `docker` job builds both images and checks non-root + Node 24; CodeQL v4 workflow; Dependabot (npm, docker, actions). |

## Before deploying to Railway

1. **Chatbot variables** (the service now refuses to start without them in production): `REDIS_URL`, `DATABASE_URL`,
   `GROQ_API_KEY`, `AGENT_STORE_API_URL`, `SIGNING_SERVICE_TOKEN` (>= 32 bytes), `CHATBOT_CORS_ORIGINS` (bare https origin).
2. **Backend variables**: `DATABASE_URL`, `REDIS_URL`, `AUTH_ORIGIN` (bare https origin, no trailing slash),
   `AUTH_JWT_SECRET`, `SIGNING_SERVICE_TOKEN`, `AGENT_KEY_ENCRYPTION_KEY` (base64 of 32 bytes) or KMS settings,
   `CORS_ORIGINS` (https only). The generated secrets in `railway-secrets/` already pass these rules.
3. Set `TRUST_PROXY=1` on backend and chatbot (Railway's edge proxy), otherwise every client shares one rate-limit bucket.
4. Remove `RATE_LIMIT_MAX=0` if it was copied from an old `.env.example`.
5. Frontend start command: `npm run start --prefix frontend` (was `npx --yes serve@14.2.8 -s frontend/dist ...`).
6. If a deploy fails its health check, Railway keeps the previous deployment; read the first log lines for
   `Invalid configuration, refusing to start` and the variable names listed.

## Repository settings (GitHub, by hand)

- Default branch `main`; protect it: pull request required, status checks `backend`, `agent-services`, `e2e`,
  `frontend`, `security`, `docker` required, no force pushes, no deletions.
- Railway: deploy production from `main` only; add a `staging` environment that deploys this branch line.
- CodeQL on a private repository needs GitHub Code Security; otherwise delete `codeql.yml` or make the repo public.

## Known and deferred

- Prisma 6 is past its support window (security-only for 12 months after Prisma 7). Upgrade to Prisma 7 and merge the
  chatbot's Prisma 5 client into one schema: Phase B.
- `contracts/multisig/Multisig.sol` imports `@openzeppelin/contracts-upgradeable`, which is not a declared dependency
  and resolves to 4.9.6 (hoisted from Chainlink) next to `@openzeppelin/contracts` 5.6.1. Phase B (contract work).
- Root (contract tooling) `npm audit` has advisories in nested dev tooling (hardhat 2 via account-abstraction,
  old OpenZeppelin copies via Chainlink and Uniswap); reported in CI, not blocking.
- A Groq API key was committed in `chatbot.txt` (commit fb1bc2d, 2026-07-09; no current branch contains it). Revoke it.
- CSP is report-only; switch to enforcing after checking the browser console on staging for violations.

## Secrets found in old git history (rotate; not in current code)

The first full-history gitleaks run (CI run #9, 2026-12-09) reported 104 findings over 200 commits. Most come from a
`chatbot-server/node_modules` that was committed in early history and from public test keys. CI now scans only the
commits each PR or push adds. These real secrets remain in history and must be rotated (rewriting history is not planned):

| Secret | Where (history only) | Action |
|---|---|---|
| Infura project IDs `a710…`, `423f…`, `51aa…`, `86b7…` | `patch_envs.cjs`, `testRecovery.cjs`, old `frontend/src/context/AppContext.jsx` | Delete these keys in the Infura dashboard (the app now uses Alchemy/backend RPC). |
| Private key `5aaf…` (address `0x878344AF84A404439Ea37cFB9b30DeFd7938741C`) | `testRecovery.cjs` (deleted 2026-09) | Treat as public: move any funds on any chain, never reuse it as an owner, guardian, deployer or paymaster key. |
| Groq API key | `chatbot.txt` (commit fb1bc2d, not on current branches) | Revoke in the Groq console; if it is the live key, set a new one in Railway first. |
