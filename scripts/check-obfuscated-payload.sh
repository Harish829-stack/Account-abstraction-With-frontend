#!/usr/bin/env bash
# Fails if any tracked source file carries the obfuscated payload that infected this repository (Nov 2026):
# code hidden after a long run of spaces on one line, the `global.o='…'` / `_$_xxxx=(function` markers, or the
# injected createRequire shim. Heuristic, text-only: nothing in the repository is executed.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

mapfile -d '' files < <(git ls-files -z -- '*.js' '*.cjs' '*.mjs' '*.jsx' '*.ts' '*.tsx' '*.json' '*.sol' '*.sh' '*.yml' '*.yaml' \
  ':!:**/package-lock.json' ':!:package-lock.json' ':!:scripts/check-obfuscated-payload.sh')

found=0
check() {
  local label="$1" pattern="$2"
  local hits
  hits=$(printf '%s\0' "${files[@]}" | xargs -0 grep -lE -- "$pattern" 2>/dev/null || true)
  if [ -n "$hits" ]; then
    echo "::error::$label in:"
    echo "$hits" | sed 's/^/  /'
    found=1
  fi
}

check "Code hidden after 200+ spaces" ' {200,}[^ ]'
# This script is excluded above: its own patterns would otherwise match themselves.
check "Payload marker (global.o assignment)" "global\.o *= *['\"]"
check "Payload marker (_\$_ decoder)" '_\$_[0-9a-f]{4} *= *\(function'
check "Injected createRequire shim" 'global\.(require|module) *= *createRequire'

if [ "$found" -ne 0 ]; then
  echo "Possible repository infection. Do not run npm/vite/jest/hardhat/docker on this ref; see docs/RUNBOOK.md."
  exit 1
fi
echo "No obfuscated payload patterns in ${#files[@]} tracked files."
