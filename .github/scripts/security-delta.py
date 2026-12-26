"""Compare private scanner output; emit only a status and aggregate counts."""
import collections
import json
import sys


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
    try:
        mode, base_path, head_path = sys.argv[1:]
        parser = {"osv": audit, "sarif": static_analysis}[mode]
        with open(base_path) as file:
            base = parser(json.load(file))
        with open(head_path) as file:
            head = parser(json.load(file))
        count = sum((head - base).values())
    except Exception:
        print("security comparison: FAIL (invalid or unavailable scan)")
        return 2
    print(f"security comparison: {'FAIL' if count else 'pass'} ({count} new findings)")
    return int(count > 0)


if __name__ == "__main__":
    sys.exit(main())
