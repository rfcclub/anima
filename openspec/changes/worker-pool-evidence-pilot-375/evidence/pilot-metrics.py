#!/usr/bin/env python3
"""Measure the pilot: gate-verdict history and self-check evidence hygiene.

Everything here is derived from committed data so a reviewer can re-run it and get the same
numbers. It reports what it can see and labels what it cannot:

- gate verdicts: counted from `openspec/changes/*/.harness/gate-verdicts/*.json` (tracked).
- review cycles: the number of gate-code verdicts per change stands in for review/rework cycles.
  Lead time to review is NOT derivable from these files (no timestamps in git history for them),
  so it is reported as missing.
- evidence hygiene: how many stored self-checks put a non-zero exit_code in the machine-readable
  evidence array, which seal-gate's EvidenceChecker marks as blocking MISSING_EVIDENCE.

Usage: python3 openspec/changes/worker-pool-evidence-pilot-375/evidence/pilot-metrics.py
"""

import collections
import glob
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[4]
OUT = pathlib.Path(__file__).resolve().parent / "pilot-metrics.json"

PASSLIKE = {"PASS", "PASS_WITH_WARNINGS"}
PILOT = "worker-pool-evidence-pilot-375"


def gate_verdicts() -> dict:
    rows = []
    pilot_rows = []
    for directory in sorted(glob.glob(str(ROOT / "openspec/changes/*/.harness/gate-verdicts"))):
        change = pathlib.Path(directory).parent.parent.name
        verdicts = []
        for path in sorted(glob.glob(directory + "/*.json")):
            try:
                entry = json.loads(pathlib.Path(path).read_text())
            except (json.JSONDecodeError, OSError):
                continue
            if "verdict" in entry:
                verdicts.append(entry["verdict"])
        if not verdicts:
            continue
        row = {"change": change, "verdicts": verdicts, "final": verdicts[-1]}
        # The pilot is measured against the baseline, never inside it: its own verdict history grows
        # with every gate run, so counting it here would let the baseline move as the pilot is edited.
        (pilot_rows if change == PILOT else rows).append(row)

    counts = collections.Counter(v for row in rows for v in row["verdicts"])
    rounds = [len(row["verdicts"]) for row in rows]
    return {
        "source": "openspec/changes/*/.harness/gate-verdicts/*.json",
        "changes_with_verdict_history": len(rows),
        "gate_code_verdicts_total": sum(rounds),
        "verdict_counts": dict(sorted(counts.items())),
        "review_rounds_per_change": {
            "min": min(rounds),
            "max": max(rounds),
            "median": sorted(rounds)[len(rounds) // 2],
        },
        "changes_whose_latest_verdict_is_not_passlike": sorted(
            row["change"] for row in rows if row["final"] not in PASSLIKE
        ),
        "lead_time_to_review": "missing — verdict files carry no collection timestamp, and neither "
        "git log nor the harness records when a review started",
        "pilot_excluded_from_baseline": pilot_rows,
        "rows": rows,
    }


def evidence_hygiene() -> dict:
    parsed = 0
    nonzero = []
    unparsable = []
    for path in sorted(glob.glob(str(ROOT / "openspec/changes/*/self-check.md"))):
        name = pathlib.Path(path).parent.name
        if name == PILOT:
            continue  # the pilot's own self-check is not baseline data
        text = pathlib.Path(path).read_text()
        match = re.search(r"## Evidence\s*```json\s*([\s\S]*?)```", text)
        if not match:
            unparsable.append({"change": name, "reason": "no machine-readable evidence block"})
            continue
        try:
            entries = json.loads(match.group(1).strip())
        except json.JSONDecodeError:
            unparsable.append({"change": name, "reason": "evidence block is not valid JSON"})
            continue
        if not isinstance(entries, list):
            unparsable.append({"change": name, "reason": "evidence block is not a list"})
            continue
        parsed += 1
        failed = [e.get("name") or e.get("command") for e in entries
                  if isinstance(e, dict) and e.get("type") == "command" and e.get("exit_code") not in (0, None)]
        if failed:
            nonzero.append({"change": pathlib.Path(path).parent.name, "entries": failed})
    return {
        "self_checks_with_parsable_evidence": parsed,
        "self_checks_with_nonzero_exit_in_machine_evidence": len(nonzero),
        "self_checks_without_parsable_evidence": unparsable,
        "detail": nonzero,
        "reading": "seal-gate's EvidenceChecker marks any command envelope with a non-zero exit_code "
        "as blocking MISSING_EVIDENCE, so a deliberately red run quoted there lowers the verdict "
        "even when the author explains it in prose.",
    }


def gate_evidence_findings() -> dict:
    """Count gate findings that are purely about a non-zero exit code in quoted evidence."""
    total = 0
    nonzero_findings = 0
    findings = 0
    changes_affected = set()
    pilot = {"verdicts": 0, "verdicts_with_finding": 0, "findings": 0}
    for path in glob.glob(str(ROOT / "openspec/changes/*/.harness/gate-verdicts/*.json")):
        try:
            entry = json.loads(pathlib.Path(path).read_text())
        except (json.JSONDecodeError, OSError):
            continue
        if "verdict" not in entry:
            continue
        change = pathlib.Path(path).parents[2].name
        is_pilot = change == PILOT
        blocking = entry.get("blocking_issues") or []
        hits = [b for b in blocking if b.get("type") == "MISSING_EVIDENCE"
                and re.search(r"exit_code\s+[1-9]", str(b.get("evidence", "")))]
        if is_pilot:
            pilot["verdicts"] += 1
            pilot["findings"] += len(hits)
            pilot["verdicts_with_finding"] += 1 if hits else 0
            continue
        total += 1
        if hits:
            nonzero_findings += 1
            findings += len(hits)
            changes_affected.add(change)
    return {
        "gate_code_verdicts_scanned": total,
        "verdicts_with_nonzero_exit_blocking_finding": nonzero_findings,
        "blocking_findings_for_nonzero_exit": findings,
        "share": round(nonzero_findings / total, 3) if total else None,
        "changes_affected": sorted(changes_affected),
        "pilot_excluded_from_baseline": pilot,
        "reading": "A blocking MISSING_EVIDENCE whose evidence text is 'Command failed with exit_code N' "
        "counts a quoted, explained red run as a missing proof. This is observed from stored verdicts; "
        "it is not an estimate.",
    }


def main() -> int:
    outcome = {
        "gate_verdicts": gate_verdicts(),
        "evidence_hygiene": evidence_hygiene(),
        "gate_evidence_findings": gate_evidence_findings(),
    }
    OUT.write_text(json.dumps(outcome, indent=2) + "\n")
    summary = {
        "changes": outcome["gate_verdicts"]["changes_with_verdict_history"],
        "verdicts": outcome["gate_verdicts"]["gate_code_verdicts_total"],
        "self_checks_parsed": outcome["evidence_hygiene"]["self_checks_with_parsable_evidence"],
        "self_checks_with_nonzero_exit": outcome["evidence_hygiene"][
            "self_checks_with_nonzero_exit_in_machine_evidence"],
        "self_checks_without_parsable_evidence": len(
            outcome["evidence_hygiene"]["self_checks_without_parsable_evidence"]),
    }
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
