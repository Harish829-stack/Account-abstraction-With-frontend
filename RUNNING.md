# Running the project

This repository is a multi-chain smart-wallet platform. Each service enables its own chains in its `.env` (`ENABLED_CHAIN_IDS`, default Base Sepolia `84532`). It has a React frontend, NestJS API, PostgreSQL/Prisma persistence, Redis, one agent service (`chatbot-server`: chat assistant and financial assistant), and Hardhat contracts/scripts.

## Prerequisites

- Node.js 20+
- npm
- Docker Desktop with Docker Compose
- An RPC URL, bundler URL and paymaster for each enabled chain (`CHAIN_<id>_*` variables)

Never commit `.env` files, private keys, API keys, or session keys.

## First-time setup

From the repository root:

```bash
npm ci                         # Hardhat/contracts
cp .env.example .env
cp frontend/.env.example frontend/.env
cp apps/backend/.env.example apps/backend/.env
cp chatbot-server/.env.example chatbot-server/.env   # agent service: chat + financial assistant
```

Fill in the required values in each `.env`. To switch chain, change `ENABLED_CHAIN_IDS` (`VITE_ENABLED_CHAIN_IDS` in the frontend) in every service and fill that chain's `CHAIN_<id>_*` values; no code changes are needed. After editing `packages/chains/chain-catalog.json`, run `node scripts/syncChainCatalog.mjs` (`--check` to verify). The frontend uses `VITE_*` variables; server-only secrets belong in the relevant service `.env`.

## Recommended: Docker services

Docker Compose starts PostgreSQL, Redis, the backend, chatbot server, and financial agent. It does not start the frontend.

```bash
docker compose up --build
```

The backend container waits for PostgreSQL, runs `prisma migrate deploy`, bootstraps seed data, and then starts on `http://localhost:3001`. Other services listen on `3002` and `3003`.

Stop services while keeping the database volume:

```bash
docker compose down
```

To remove the local database volume too (destructive):

```bash
docker compose down -v
```

## Frontend

With the Docker services running, in a second terminal:

```bash
cd frontend
npm ci
npm run dev
```

Open the Vite URL shown in the terminal, normally `http://localhost:5173`. Useful checks:

```bash
npm run lint
npm run build
```

## Run services without Docker

Start PostgreSQL and Redis locally first, then use the connection values in `apps/backend/.env` and `chatbot-server/.env`.

Backend:

```bash
cd apps/backend
npm ci
npm run prisma:generate
npx prisma migrate deploy
npm run prisma:seed
npm run start:dev
```

Agent service (chat assistant + financial assistant, one process; the old `financial-agent` service is merged into it):

```bash
cd chatbot-server
npm ci
npm run db:generate   # Prisma client for the financial assistant's tables (the backend owns migrations)
npm start
```

## Prisma and database

- Backend schema: `apps/backend/prisma/schema.prisma`
- Backend migrations: `apps/backend/prisma/migrations/`
- Agent service client schema: `chatbot-server/financial/prisma/schema.prisma` (three financial tables only, client generation only; never `db push`/`migrate` with it)
- Validate/generate backend Prisma Client:

  ```bash
  cd apps/backend
  npm run prisma:validate
  npm run prisma:generate
  ```

- For a development schema change, use a new migration rather than editing an applied migration:

  ```bash
  npx prisma migrate dev --name <migration-name>
  ```

## Contracts and Hardhat

Install root dependencies, configure the root `.env`, then run the narrow checks from the root:

```bash
npx hardhat compile
npx hardhat test
```

Deployment scripts under `scripts/` can affect live contracts and require configured keys and addresses. Review the script and target network before running one.

## Verification

```bash
cd apps/backend && npm run lint && npm test && npm run prisma:validate && npm run build
cd ../../chatbot-server && npm test
cd ../frontend && npm run lint && npm run build
```

Health endpoints include `http://localhost:3001/health` (backend) and `http://localhost:3002/health` (agent service) when they are running. The agent end-to-end tests run with `scripts/run-e2e.sh`.
