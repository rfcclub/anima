#!/usr/bin/env python3
"""Check that the evidence bundle can be followed by a reviewer.

The claim this pilot makes is that a reviewer can trace each check to a commit, a command and an
artifact without reconstructing anything. That claim is itself checkable, so it is checked here:

- every `artifact` path named in `self-check.md` exists next to this change directory;
- every `artifact`/`evidence/...` path mentioned in the prose tables also exists;
- the commit under test is a real commit and an ancestor of HEAD;
- no placeholder (`COMMIT_UNDER_TEST` or similar) is left in the bundle.

It does not judge whether the checks are any good — the mutation replay does that. It only fails
when a claim points at something that is not there.

Usage: python3 openspec/changes/worker-pool-evidence-pilot-375/evidence/verify-bundle.py
"""

import json
import pathlib
import re
import subprocess
import sys

CHANGE = pathlib.Path(__file__).resolve().parents[1]
SELF_CHECK = CHANGE / "self-check.md"
PLACEHOLDER = re.compile(r"COMMIT_UNDER_TEST|<sha>|TBD")

# Paths the prose references without the `evidence/` prefix being implied by a table column.
PROSE_ARTIFACT = re.compile(r"`(evidence/[^`]+)`")
JSON_ARTIFACT = re.compile(r'"artifact":\s*"([^"]+)"')


def git(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=CHANGE, capture_output=True, text=True)


def main() -> int:
    text = SELF_CHECK.read_text()
    problems: list[str] = []

    # The heading may be followed by prose before the block; find the first JSON fence after it.
    block = re.search(r"## Evidence[\s\S]*?```json\s*([\s\S]*?)```", text)
    if not block:
        print(json.dumps({"ok": False, "problems": ["no machine-readable evidence block"]}))
        return 1
    entries = json.loads(block.group(1).strip())

    declared = [entry["artifact"] for entry in entries if entry.get("artifact")]
    prose = sorted(set(PROSE_ARTIFACT.findall(text)))
    referenced = sorted(set(declared) | set(prose))
    missing = [path for path in referenced if not (CHANGE / path).exists()]
    problems.extend(f"referenced artifact is missing: {path}" for path in missing)

    # Machine evidence may only quote passing commands; a non-zero exit there reads as a missing proof
    # to seal-gate's EvidenceChecker, and the red runs belong in the prose table instead.
    failing = [entry.get("name") for entry in entries if entry.get("exit_code") not in (0, None)]
    problems.extend(f"non-zero exit in machine evidence: {name}" for name in failing)

    # A stored output that no longer matches its artifact is worse than no artifact: it reads as
    # verbatim and is not.
    for entry in entries:
        artifact = entry.get("artifact")
        if not artifact or not (CHANGE / artifact).exists():
            continue
        stored = (CHANGE / artifact).read_text().rstrip("\n")
        quoted = str(entry.get("output", "")).rstrip("\n")
        if quoted != stored:
            problems.append(f"quoted output does not match {artifact}")

    dangling = re.findall(r'"artifact":\s*"([^"]+)"', text)
    problems.extend(f"json artifact is missing on disk: {path}" for path in dangling
                    if not (CHANGE / path).exists())

    left_placeholders = sorted(set(PLACEHOLDER.findall(text)))
    problems.extend(f"placeholder left in bundle: {value}" for value in left_placeholders)

    commit = re.search(r"Commit under test:\s*`([0-9a-f]{40})`", text)
    commit_ok = False
    if not commit:
        problems.append("no 40-character commit under test is stated")
    else:
        sha = commit.group(1)
        exists = git("cat-file", "-e", f"{sha}^{{commit}}").returncode == 0
        ancestor = git("merge-base", "--is-ancestor", sha, "HEAD").returncode == 0
        commit_ok = exists and ancestor
        if not exists:
            problems.append(f"commit under test does not exist: {sha}")
        elif not ancestor:
            problems.append(f"commit under test is not an ancestor of HEAD: {sha}")

    outcome = {
        "ok": not problems,
        "artifacts_checked": len(referenced),
        "machine_evidence_entries": len(entries),
        "commit_under_test_checked": commit_ok,
        "problems": problems,
    }
    print(json.dumps(outcome))
    return 0 if not problems else 1


if __name__ == "__main__":
    raise SystemExit(main())
