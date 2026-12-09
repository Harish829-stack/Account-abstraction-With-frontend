#!/usr/bin/env bash
# Static analysis of the project's own contracts (not vendored libraries or mocks) with Slither.
# Report-only: prints findings and writes JSON to slither-out/. Triage the first run, then gate in CI
# by adding the accepted findings to slither.db.json (`slither --triage-mode`) and dropping --fail-none (without it Slither exits non-zero whenever it reports anything).
#   pip install slither-analyzer==0.11.6 solc-select==1.2.0 && solc-select install 0.8.27 && solc-select use 0.8.27
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=slither-out; mkdir -p "$OUT"
# No trailing space: crytic-compile splits this string on " " and would pass an empty argument to solc.
REMAPS="$(grep -v '^[[:space:]]*$' remappings.txt | paste -sd' ' -)"
FILES=(
  contracts/Erc20Paymaster.sol
  contracts/SocialRecoveryValidator.sol
  contracts/WebAuthnValidator.sol
  contracts/CREATE3Factory.sol
  contracts/multisig/Multisig.sol
  contracts/multisig/MultisigFactory.sol
  contracts/policies/RecipientAllowlistPolicy.sol
)
status=0
for f in "${FILES[@]}"; do
  name="$(basename "$f" .sol)"
  echo "=== slither $f"
  slither "$f" --compile-force-framework solc --solc-remaps "$REMAPS" \
    --solc-args "--via-ir --optimize --evm-version cancun" \
    --filter-paths "node_modules|contracts/mocks|contracts/lib|contracts/defi" \
    --exclude-informational --exclude-optimization --fail-none \
    --json "$OUT/$name.json" || status=$?
done
exit $status
