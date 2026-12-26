#!/usr/bin/env bash
# Both trees use the same locally installed CodeQL bundle and query suite.
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/base" "$work/head"
if ! (
  git archive "$BASE_SHA" | tar -xf - -C "$work/base"
  git archive HEAD | tar -xf - -C "$work/head"
) >"$work/setup.log" 2>&1; then
  echo "static analysis: FAIL (base checkout unavailable)"
  exit 2
fi
for tree in base head; do
  source="$work/$tree"
  if ! "$CODEQL" database create "$work/$tree-db" --language=javascript-typescript --source-root="$source" --build-mode=none >"$work/$tree.log" 2>&1 ||
     ! "$CODEQL" database analyze "$work/$tree-db" 'codeql/javascript-queries:codeql-suites/javascript-code-scanning.qls' --threads=0 --format=sarif-latest --output="$work/$tree.sarif" >>"$work/$tree.log" 2>&1; then
    echo "static analysis: FAIL (scan unavailable)"
    exit 2
  fi
done
python3 "$(dirname "$0")/security-delta.py" sarif "$work/base.sarif" "$work/head.sarif"
