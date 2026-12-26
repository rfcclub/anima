"""Compare private scanner output; emit only a status and aggregate counts."""
import collections
import datetime
import json
import os
import re
import sys

ADVISORY = re.compile(r"^(GHSA(-[0-9a-z]{4}){3}|CVE-\d{4}-\d{4,})$", re.IGNORECASE)
FIELDS = ("advisory", "package", "version", "reason", "expires")


def load_exceptions(path, today):
    """Return the exception entries that apply today (through the end of their UTC date).

    A missing file means no exceptions. Anything malformed raises ValueError."""
    if not os.path.exists(path):
        return []
    try:
        with open(path) as file:
            entries = json.load(file)["exceptions"]
        if not isinstance(entries, list):
            raise ValueError("exceptions must be a list")
        current = []
        for entry in entries:
            if not isinstance(entry, dict) or any(not isinstance(entry.get(f), str) or not entry[f].strip() for f in FIELDS):
                raise ValueError("incomplete entry")
            if not ADVISORY.match(entry["advisory"]) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", entry["expires"]):
                raise ValueError("bad advisory id or date")
            if datetime.date.fromisoformat(entry["expires"]) >= today:
                current.append((entry["advisory"], entry["package"], entry["version"]))
        return current
    except (KeyError, TypeError, json.JSONDecodeError) as error:
        raise ValueError("malformed exceptions file") from error


def today_utc():
    override = os.environ.get("SECURITY_EXCEPTIONS_TODAY")
    if override:
        return datetime.date.fromisoformat(override)
    return datetime.datetime.now(datetime.timezone.utc).date()


def split(findings, exceptions):
    """findings: set of (ecosystem, name, version, id). Returns (excepted, remaining, stale_count)."""
    allowed = set(exceptions)
    excepted = {k for k in findings if (k[3], k[1], k[2]) in allowed}
    seen = {(k[3], k[1], k[2]) for k in findings}
    return excepted, findings - excepted, len(allowed - seen)


def audit(document):
    keys = set()
    for result in document["results"]:
        for item in result["packages"]:
            package = item["package"]
            for vulnerability in item.get("vulnerabilities", []):
                keys.add((package["ecosystem"], package["name"], package["version"], vulnerability["id"]))
    return collections.Counter(keys)


def static_analysis(document):
    if document["version"] != "2.1.0" or not document["runs"]:
        raise ValueError("invalid SARIF")
    keys = collections.Counter()
    for run in document["runs"]:
        if run["tool"]["driver"]["name"] != "CodeQL":
            raise ValueError("unexpected scanner")
        for result in run["results"]:
            location = result["locations"][0]["physicalLocation"]
            fingerprint = result["partialFingerprints"]["primaryLocationLineHash"]
            if not fingerprint:
                raise ValueError("missing fingerprint")
            keys[(result["ruleId"], location["artifactLocation"]["uri"], fingerprint)] += 1
    return keys


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "osv-audit":
        return audit_main()
    try:
        mode, base_path, head_path, *rest = sys.argv[1:]
        parser = {"osv": audit, "sarif": static_analysis}[mode]
        with open(base_path) as file:
            base = parser(json.load(file))
        with open(head_path) as file:
            head = parser(json.load(file))
        if rest and mode == "osv":
            exceptions = load_exceptions(rest[0], today_utc())
            new = {k for k in head if k not in base}
            excepted, remaining, stale = split(new, exceptions)
            print(f"security exceptions: {len(excepted)} excepted, {len(remaining)} remaining, {stale} stale")
            count = len(remaining)
        else:
            count = sum((head - base).values())
    except Exception:
        print("security comparison: FAIL (invalid or unavailable scan)")
        return 2
    print(f"security comparison: {'FAIL' if count else 'pass'} ({count} new findings)")
    return int(count > 0)


def audit_main():
    try:
        _, exceptions_path, result_path = sys.argv[1:]
        with open(result_path) as file:
            findings = set(audit(json.load(file)))
        excepted, remaining, stale = split(findings, load_exceptions(exceptions_path, today_utc()))
        packages = len({k[:3] for k in remaining})
    except Exception:
        print("dependency audit: FAIL (invalid or unavailable scan or exceptions file)")
        return 2
    print(f"dependency audit: {'FAIL' if remaining else 'pass'} ({packages} vulnerable packages; "
          f"{len(excepted)} excepted, {len(remaining)} remaining, {stale} stale findings)")
    return int(bool(remaining))


if __name__ == "__main__":
    sys.exit(main())
