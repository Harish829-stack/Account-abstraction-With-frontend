#!/usr/bin/env bash
# Static analysis of the project's own contracts (not vendored libraries or mocks) with Slither.
# Report-only: prints findings and writes JSON to slither-out/. Triage the first run, then gate in CI
# by adding the accepted findings to slither.db.json (`slither --triage-mode`) and dropping --fail-none (without it Slither exits non-zero whenever it reports anything).
#   pip install slither-analyzer==0.11.6 solc-select==1.2.0 && solc-select install 0.8.27 && solc-select use 0.8.27
set -uo pipefail
cd "$(dirname "$0")/.."
OUT=slither-out; mkdir -p "$OUT"
# No trailing space: crytic-compile splits this string on " " and would pass an empty argument to solc.
# remappings.txt covers the vendored libraries; Hardhat resolves these two scoped npm packages on its own, Slither needs them spelled out.
REMAPS="$(grep -v '^[[:space:]]*$' remappings.txt | paste -sd' ' -) @chainlink/=node_modules/@chainlink/ @account-abstraction/=node_modules/@account-abstraction/"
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

# Readable summary for the job page (and for the terminal): findings per contract, by impact and detector.
python3 - "$OUT" <<'PY'
import glob, json, os, sys, collections
out = sys.argv[1]
rows, total = [], collections.Counter()
for path in sorted(glob.glob(os.path.join(out, "*.json"))):
    name = os.path.basename(path)[:-5]
    try:
        detectors = (json.load(open(path)).get("results") or {}).get("detectors") or []
    except Exception as e:
        rows.append(f"| {name} | could not read report: {e} |"); continue
    by = collections.Counter((d["impact"], d["check"]) for d in detectors)
    for (impact, check), n in sorted(by.items()): total[impact] += n
    rows.append(f"| {name} | " + (", ".join(f"{c} ({i}) x{n}" for (i, c), n in sorted(by.items())) or "none") + " |")
md = "### Slither (report-only)\n\n| Contract | Findings (detector, impact, count) |\n|---|---|\n" + "\n".join(rows)
md += "\n\nTotals by impact: " + (", ".join(f"{k} {v}" for k, v in sorted(total.items())) or "none") + "\n"
print(md)
if os.environ.get("GITHUB_STEP_SUMMARY"):
    open(os.environ["GITHUB_STEP_SUMMARY"], "a").write(md)
PY
exit $status
