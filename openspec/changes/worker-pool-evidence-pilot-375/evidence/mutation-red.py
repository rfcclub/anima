#!/usr/bin/env python3
"""Replay the worker-pool checks against deliberately broken pool implementations.

The pilot claims its checks detect slot sharing, side effects on refusal, slot reuse without
cessation proof, and snapshot trust across a restart. This script proves that: for each mutation it
patches one line of `src/work/pool.ts`, runs the real suite, records the exit code and the failing
test names, then restores the file in `finally` and verifies it is byte-identical to the original.

A mutation that survives is reported as missed rather than hidden; the summary says how many were
caught so a reviewer does not have to read four logs to find out.

Usage: python3 openspec/changes/worker-pool-evidence-pilot-375/evidence/mutation-red.py
"""

import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[4]
POOL = ROOT / "src/work/pool.ts"
TEST = "__tests__/work/worker-pool.test.ts"
OUT = pathlib.Path(__file__).resolve().parent / "mutation-red.json"

FAIL = re.compile(r"\(fail\)\s+(.*?)\s+\[[\d.]+ms\]")

# name -> (needle, replacement, property the mutation should break)
MUTATIONS = {
    "share-slot-one": (
        "      const taken = used();",
        "      const taken = new Set<number>();",
        "SC-1 no slot is concurrently assigned to two sessions",
    ),
    "side-effect-on-refusal": (
        '      return { ok: false, reason: "full" };\n    },\n\n    release',
        '      held.set(sessionId, capacity);\n      return { ok: false, reason: "full" };\n    },\n\n    release',
        "SC-1 a refused reservation leaves the pool and the waiting work untouched",
    ),
    "reuse-quarantined-slot": (
        "    for (const entry of quarantined.values()) slots.add(entry.slot);",
        "    for (const entry of quarantined.values()) void entry;",
        "SC-2 a slot is not reused without positive cessation proof",
    ),
    "trust-restored-snapshot": (
        '      quarantined.set(entry.sessionId, { slot: entry.slot, reason: "host exited without a cessation record" });',
        "      occupied.set(entry.slot, entry.sessionId); held.set(entry.sessionId, entry.slot);",
        "SC-2 a restart does not reuse a slot whose cessation was never reported",
    ),
}


def failing_tests(output: str) -> list[str]:
    # Bun prints failures on stderr; search both streams.
    return sorted({match.strip() for match in FAIL.findall(output)})


def run() -> dict:
    original = POOL.read_bytes()
    results: dict[str, dict] = {}
    try:
        for name, (needle, replacement, property_) in MUTATIONS.items():
            text = original.decode()
            if text.count(needle) != 1:
                results[name] = {"applied": False, "note": "needle not found exactly once"}
                continue
            POOL.write_bytes(text.replace(needle, replacement).encode())
            proc = subprocess.run(["bun", "test", TEST], cwd=ROOT, capture_output=True, text=True)
            results[name] = {
                "applied": True,
                "property": property_,
                "exit_code": proc.returncode,
                "failing_tests": failing_tests(proc.stdout + proc.stderr),
                "caught": proc.returncode != 0,
            }
    finally:
        POOL.write_bytes(original)
    restored = POOL.read_bytes() == original
    return {"restored": restored, "mutations": results}


def main() -> int:
    outcome = run()
    mutations = outcome["mutations"]
    missed = [name for name, result in mutations.items() if not result.get("caught")]
    summary = {
        "mutations": len(mutations),
        "caught": len(mutations) - len(missed),
        "missed": missed,
        "source_restored": outcome["restored"],
    }
    OUT.write_text(json.dumps({**outcome, "summary": summary}, indent=2) + "\n")
    print(json.dumps(summary))
    return 0 if outcome["restored"] and not missed else 1


if __name__ == "__main__":
    raise SystemExit(main())
