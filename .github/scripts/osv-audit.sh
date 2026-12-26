#!/usr/bin/env bash
# Dependency audit of the Bun lockfile with a pinned osv-scanner.
# Findings never reach stdout or stderr: the scanner output goes to a private temp file and only a count is printed.
#   osv-audit.sh audit            exit 1 when any vulnerable package is found; prints pass/fail and a count
#   osv-audit.sh sarif <file>     write SARIF for private code scanning upload; prints nothing about findings
#   osv-audit.sh control          negative control: a bad sample made at run time must fail the audit
set -uo pipefail
VERSION=1.9.2
SHA256=d6af4b67fa5de658598bd2d445efb99e90d1734b3146962418719c4350ecb74b
mode="${1:-audit}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
bin="$work/osv-scanner"
curl -fsSL --retry 3 -o "$bin" "https://github.com/google/osv-scanner/releases/download/v${VERSION}/osv-scanner_linux_amd64"
echo "${SHA256}  ${bin}" | sha256sum -c - >/dev/null 2>&1 || { echo "osv-scanner checksum mismatch"; exit 2; }
chmod +x "$bin"

# Prints the number of vulnerable packages. Exit code 2 when the scanner itself could not run.
scan() {
  local lockfile="$1" out="$work/result.json" code
  "$bin" --format json --lockfile "$lockfile" >"$out" 2>"$work/err.txt"
  code=$?
  if [ "$code" -ne 0 ] && [ "$code" -ne 1 ]; then echo "osv-scanner could not run (exit $code)"; return 2; fi
  jq '[.results[]?.packages[]? | select((.vulnerabilities // []) | length > 0)] | length' "$out"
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
    "$bin" --format sarif --lockfile bun.lock >"$dest" 2>/dev/null
    code=$?
    if [ "$code" -ne 0 ] && [ "$code" -ne 1 ]; then echo "osv-scanner could not run (exit $code)"; exit 2; fi
    echo "sarif written"
    ;;
  control)
    sample="$work/package-lock.json"
    cat >"$sample" <<'JSON'
{"name":"control","lockfileVersion":3,"requires":true,"packages":{"":{"name":"control","dependencies":{"lodash":"4.17.15"}},"node_modules/lodash":{"version":"4.17.15"}}}
JSON
    count="$(scan "$sample")" || exit 2
    if [ "$count" -gt 0 ]; then echo "negative control: pass (known bad sample was detected)"; exit 0; fi
    echo "negative control: FAIL (known bad sample was not detected)"; exit 1
    ;;
  *) echo "unknown mode"; exit 2 ;;
esac
