#!/usr/bin/env bash
# Dependency audit of the Bun lockfile with a pinned osv-scanner.
# Findings never reach stdout or stderr: the scanner output goes to a private temp file and only a count is printed.
#   osv-audit.sh audit            exit 1 when any vulnerable package is found; prints pass/fail and a count
#   osv-audit.sh sarif <file>     write SARIF for private code scanning upload; prints nothing about findings
#   osv-audit.sh control          negative control: a bad sample made at run time must fail the audit
set -uo pipefail
VERSION=2.8.1
SHA256=57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f
mode="${1:-audit}"
work="$(mktemp -d)" || exit 2
trap 'rm -rf "$work"' EXIT
bin="$work/osv-scanner"
curl -fsSL --retry 3 -o "$bin" "https://github.com/google/osv-scanner/releases/download/v${VERSION}/osv-scanner_linux_amd64" || { echo "osv-scanner download failed" >&2; exit 2; }
echo "${SHA256}  ${bin}" | sha256sum -c - >/dev/null 2>&1 || { echo "osv-scanner checksum mismatch"; exit 2; }
chmod +x "$bin" || exit 2

# Prints the number of vulnerable packages. Exit code 2 when the scanner itself could not run.
scan() {
  local lockfile="$1" out="$work/result.json" code
  "$bin" scan source --format json --lockfile "$lockfile" >"$out" 2>"$work/err.txt"
  code=$?
  if [ "$code" -ne 0 ] && [ "$code" -ne 1 ]; then echo "osv-scanner could not run (exit $code)" >&2; return 2; fi
  jq -er 'if (.results | type) != "array" then error("invalid results") else [.results[].packages[] | select((.vulnerabilities // []) | length > 0)] | length end' "$out" 2>/dev/null || { echo "osv-scanner returned invalid JSON" >&2; return 2; }
}

case "$mode" in
  delta)
    base="${2:?base lockfile required}"
    scan "$base" >/dev/null || exit 2
    cp "$work/result.json" "$work/base.json" || exit 2
    scan bun.lock >/dev/null || exit 2
    python3 "$(dirname "$0")/security-delta.py" osv "$work/base.json" "$work/result.json"
    ;;
  audit)
    count="$(scan bun.lock)" || exit 2
    if [ "$count" -gt 0 ]; then echo "dependency audit: FAIL ($count vulnerable packages; details are in code scanning alerts)"; exit 1; fi
    echo "dependency audit: pass (0 vulnerable packages)"
    ;;
  sarif)
    dest="${2:?sarif output path required}"
    "$bin" scan source --format sarif --lockfile bun.lock >"$dest" 2>/dev/null
    code=$?
    if [ "$code" -ne 0 ] && [ "$code" -ne 1 ]; then echo "osv-scanner could not run (exit $code)" >&2; exit 2; fi
    echo "sarif written"
    ;;
  control)
    sample="$work/bun.lock"
    cat >"$sample" <<'JSON'
{
  "lockfileVersion": 1,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "control",
      "dependencies": {
        "lodash": "4.17.15",
      },
    },
  },
  "packages": {
    "lodash": ["lodash@4.17.15", "", {}, "sha512-8xOcRHvCjnocdS5cpwXQXVzmmh5e5+saE2QGoeQmbKmRS6J3VQppPOIt0MnmE+4xlZoumy0GPG0D0MVIQbNA1A=="],
  }
}
JSON
    count="$(scan "$sample")" || exit 2
    if [ "$count" -gt 0 ]; then echo "negative control: pass (known bad sample was detected)"; exit 0; fi
    echo "negative control: FAIL (known bad sample was not detected)"; exit 1
    ;;
  *) echo "unknown mode"; exit 2 ;;
esac
