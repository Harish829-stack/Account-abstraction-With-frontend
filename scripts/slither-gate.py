#!/usr/bin/env python3
"""Fails when Slither reports a High or Medium finding that is not accepted in slither-accepted.json.

Accepted entries are per (report, detector, impact) with a maximum count, so a NEW instance of an accepted detector
in the same contract also fails and has to be reviewed. Low/Informational findings are reported but never block.
Usage: scripts/slither-gate.py [slither-out] [slither-accepted.json]
"""
import collections, glob, json, os, sys

out = sys.argv[1] if len(sys.argv) > 1 else "slither-out"
accepted_path = sys.argv[2] if len(sys.argv) > 2 else "slither-accepted.json"
accepted = {(a["report"], a["check"], a["impact"]): a for a in json.load(open(accepted_path))}
BLOCKING = {"High", "Medium"}

reports = sorted(glob.glob(os.path.join(out, "*.json")))
if not reports:
    print("slither-gate: no reports found in", out); sys.exit(1)

problems, seen = [], set()
for path in reports:
    name = os.path.basename(path)[:-5]
    results = json.load(open(path)).get("results") or {}
    counts = collections.Counter((d["check"], d["impact"]) for d in results.get("detectors") or [])
    for (check, impact), n in sorted(counts.items()):
        if impact not in BLOCKING:
            continue
        key = (name, check, impact); seen.add(key)
        allowed = accepted.get(key, {}).get("max", 0)
        if n > allowed:
            problems.append(f"{name}: {check} ({impact}) x{n}, accepted up to {allowed}")
for key in sorted(set(accepted) - seen):
    print("slither-gate: note: accepted entry no longer reported (remove it if the finding is gone):", key)

if problems:
    print("slither-gate: FAILED. Review these findings, fix them or add them to slither-accepted.json with a reason:")
    for p in problems: print("  -", p)
    sys.exit(1)
print(f"slither-gate: ok ({len(reports)} reports, all High/Medium findings are accepted)")
