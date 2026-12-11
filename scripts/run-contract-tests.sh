#!/usr/bin/env bash
# Starts a throwaway Hardhat chain on :8545 and runs the custom-contract tests (test/contracts) against it.
# Needs compiled artifacts (npx hardhat compile) and node_modules at the repo root.
#   scripts/run-contract-tests.sh                              # all suites
#   scripts/run-contract-tests.sh test/contracts/paymaster.test.cjs
set -euo pipefail
cd "$(dirname "$0")/.."
if [ $# -eq 0 ]; then set -- test/contracts/*.test.cjs; fi
npx hardhat --config hardhat.e2e.config.mjs node --port 8545 --chain-id 31337 > "${TMPDIR:-/tmp}/hardhat-contracts.log" 2>&1 &
NODE_PID=$!
trap 'kill $NODE_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do
  curl -s -o /dev/null -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' http://127.0.0.1:8545 && break
  sleep 1
done
node --test --test-concurrency=1 "$@"
