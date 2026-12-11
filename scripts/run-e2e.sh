#!/usr/bin/env bash
# Starts a throwaway Hardhat chain on :8545, runs the agent end-to-end tests against it, stops it.
# Needs the compiled mocks in artifacts/ (npx hardhat compile) and node_modules at the repo root.
#   scripts/run-e2e.sh                       # all suites
#   scripts/run-e2e.sh packages/smart-sessions/test/e2e.scopes.cjs
set -euo pipefail
cd "$(dirname "$0")/.."
SUITES=("$@")
if [ ${#SUITES[@]} -eq 0 ]; then
  SUITES=(packages/smart-sessions/test/e2e.local.cjs packages/smart-sessions/test/e2e.policy.cjs
          packages/smart-sessions/test/e2e.scopes.cjs packages/smart-sessions/test/e2e.modules.cjs
          chatbot-server/test/e2e.simulation.cjs)
fi
npx hardhat --config hardhat.e2e.config.mjs node --port 8545 --chain-id 31337 > "${TMPDIR:-/tmp}/hardhat-e2e.log" 2>&1 &
NODE_PID=$!
trap 'kill $NODE_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do
  curl -s -o /dev/null -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' http://127.0.0.1:8545 && break
  sleep 1
done
status=0
for suite in "${SUITES[@]}"; do
  echo "=== $suite"
  node "$suite" || status=$?
done
exit $status
