#!/usr/bin/env bash
# check-consistency.sh — validate SCENT residues against MEMORY.md.
#
# SCENT residues are the short "# topic: text" lines in BLADE/SCENT/*.md.
# MEMORY.md records the same topics as "- topic: text" entries. This script
# reads both and reports, for every residue:
#
#   missing  — MEMORY.md has no entry for that topic at all
#   diverged — MEMORY.md has entries for that topic, but none of them starts
#              with the residue text (matched at a whole-word boundary: the
#              residue may be extended by MEMORY.md, so "held em stance" is
#              consistent with "held em stance through the review", while
#              "done" is not consistent with "not done")
#
# Every MEMORY.md entry for the topic is considered, so a residue that matches
# a later duplicate entry is not reported. Divergences list all of the topic's
# entries so each one can be checked by hand.
#
# Both sides split the entry on the first colon and trim whitespace around the
# topic, so "- a : done" is an entry for topic "a"; an earlier literal
# "- a:" parse rejected that form. The looser parse is the documented rule.
#
# A residue followed by '?' (after optional whitespace) or by an immediate
# negation word (no, not, or never, case-insensitive, at a word boundary) does
# not match. Residue "deploy: approved" diverges from "deploy: approved? no,
# rejected", and "done" diverges from "done not", while longer words such as
# "noted" or "notably" still match.
#
# Detection and report only: MEMORY.md and the SCENT residues are never
# written by this script. REPORT_FILE is rejected (exit 2) when it resolves to
# MEMORY_FILE or inside SCENT_DIR, and when it is the same file as MEMORY.md or
# a residue (symlink or hardlink).
#
# Requires bash 3.2 or newer (the macOS default /bin/bash). The script uses
# `local`, `[[ ]]`, `shopt` and `${array[@]+...}`; run it with bash, not sh:
# under /bin/sh on Debian/Ubuntu (dash) it fails to parse.
#
# Usage: bash check-consistency.sh
#   BLADE_DIR    BLADE root (default ~/agora/familia/abel/BLADE)
#   MEMORY_FILE  MEMORY.md to validate against (default ~/agora/familia/abel/MEMORY.md)
#   SCENT_DIR    residue directory (default $BLADE_DIR/SCENT)
#   REPORT_FILE  report destination (default $BLADE_DIR/consistency-report.md)
#
# Exit codes: 0 clean, 1 mismatches found, 2 input error.
# The report is overwritten on every run. A run that fails after the alias
# guards have passed empties the report rather than leaving the previous run's
# verdict, so a nonzero exit does not leave a stale "No mismatches" behind. That
# clear is best effort: if the report file is read-only and its directory is
# read-only too, neither a rename nor a truncation is possible and the old
# verdict remains.

set -euo pipefail

BLADE_DIR="${BLADE_DIR:-$HOME/agora/familia/abel/BLADE}"
MEMORY_FILE="${MEMORY_FILE:-$HOME/agora/familia/abel/MEMORY.md}"
SCENT_DIR="${SCENT_DIR:-$BLADE_DIR/SCENT}"
REPORT_FILE="${REPORT_FILE:-$BLADE_DIR/consistency-report.md}"

# Set once the alias guards below have proven the report is not one of the
# inputs. From that point on a failed run clears the previous report, so a
# stale "No mismatches" verdict cannot survive a nonzero exit. Until the guards
# pass, the report file must not be touched at all.
report_guarded=0

# Replace the report with an empty file by creating a temporary file next to it
# and renaming that into place. Opening the report for writing is not enough:
# the file left by a previous run may be read-only, and then a plain "> $REPORT_FILE"
# fails after the run has already decided to fail, leaving the old verdict
# behind. A rename only needs a writable directory, so it replaces the file
# whatever its own mode. Both paths use the canonical destination, so a report
# spelled through a symlink is replaced at the target and the link survives,
# exactly as an append-free ">" used to truncate the target. Best effort by
# design: if the directory is missing or unwritable, nothing can be written and
# no stale report can be cleared either. Only reached once report_guarded is 1,
# which is after report_canon has been resolved.
clear_report() {
  local dir tmp
  # A destination that is a directory cannot hold a report, so there is no
  # verdict to clear; renaming onto it would move the empty file inside it and
  # leave the stale verdict in place. The write path dies on this shape.
  # Known edge: the path can still become a directory after this check and before
  # the mv below, which would then move the empty file inside it. The run
  # then ends without a report. Not reachable in normal use.
  [[ ! -d "$report_canon" ]] || return 0
  dir="$(dirname "$report_canon")"
  if [[ -d "$dir" && -w "$dir" ]]; then
    tmp="$dir/.check-consistency-clear.$$"
    if : > "$tmp" 2>/dev/null; then
      mv -f "$tmp" "$report_canon" 2>/dev/null && return 0
      rm -f "$tmp" 2>/dev/null || true
    fi
  fi
  # The directory is missing or read-only, so the temp-and-rename cannot work.
  # Truncating the report file in place still clears a stale verdict whenever
  # the file itself is writable: a read-only directory forbids creating or
  # renaming entries, not writing the bytes of an existing file.
  if [[ -f "$report_canon" ]]; then
    : > "$report_canon" 2>/dev/null || true
  fi
  return 0
}

die() {
  echo "check-consistency: $*" >&2
  if [[ "$report_guarded" -eq 1 ]]; then
    clear_report
  fi
  exit 2
}

# Set REPLY to the argument with leading and trailing whitespace removed. Using a
# global avoids forking a command substitution for every line; callers copy
# REPLY before the next call.
trim_into() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  REPLY="${s%"${s##*[![:space:]]}"}"
}

# Follow a chain of symlinks without depending on GNU/BSD realpath flags.
resolve_symlinks() {
  local p="$1" target hops=0
  while [[ -L "$p" ]]; do
    hops=$((hops + 1))
    [[ "$hops" -le 40 ]] || return 1
    target="$(readlink "$p")"
    case "$target" in
      /*) p="$target" ;;
      *) p="$(dirname "$p")/$target" ;;
    esac
  done
  printf '%s' "$p"
}

# Absolute, symlink-free path for a file that may not exist yet: resolve the
# file's symlinks, then resolve its nearest existing ancestor directory.
canonical_path() {
  local path dir base suffix=""
  path="$(resolve_symlinks "$1")" || return 1
  dir="$(dirname "$path")"
  base="$(basename "$path")"
  while [[ ! -d "$dir" ]]; do
    [[ -z "$dir" || "$dir" == "." || "$dir" == "/" ]] && break
    suffix="/$(basename "$dir")$suffix"
    dir="$(dirname "$dir")"
  done
  dir="$(cd "$dir" 2>/dev/null && pwd -P)" || return 1
  printf '%s%s/%s' "${dir%/}" "$suffix" "$base"
}

memory_canon="$(canonical_path "$MEMORY_FILE")" || die "cannot resolve MEMORY.md: $MEMORY_FILE"
scent_canon="$(canonical_path "$SCENT_DIR")" || die "cannot resolve SCENT: $SCENT_DIR"
report_canon="$(canonical_path "$REPORT_FILE")" ||
  die "cannot resolve report destination: $REPORT_FILE"

# A ".." component that sits behind a path component which does not exist yet
# would be resolved by the kernel after mkdir, changing what the path names.
# canonical_path leaves such a ".." in its result, which is exactly the form to
# reject: it is present only when the component in front of it is missing, so
# the kernel would apply it later and name something the alias guards never
# compared. Legitimate ".." paths (a relative "../MEMORY.md", or a path through
# directories that all exist) are resolved by canonical_path and never reach
# these checks. This applies to every path variable, not only REPORT_FILE: a
# MEMORY_FILE or SCENT_DIR carrying the phantom shape produces a canonical form
# the alias guards cannot match against the real inputs, so the report
# truncation below could then empty the real input file.
case "/$memory_canon/" in
  */../*) die "MEMORY_FILE must not contain '..': $MEMORY_FILE" ;;
esac
case "/$scent_canon/" in
  */../*) die "SCENT_DIR must not contain '..': $SCENT_DIR" ;;
esac
case "/$report_canon/" in
  */../*) die "REPORT_FILE must not contain '..': $REPORT_FILE" ;;
esac

[[ "$report_canon" != "$memory_canon" ]] ||
  die "REPORT_FILE must not be MEMORY.md: $REPORT_FILE"

if [[ "$report_canon" == "$scent_canon" || "$report_canon" == "$scent_canon"/* ]]; then
  die "REPORT_FILE must not be inside the SCENT directory: $REPORT_FILE"
fi

# The string comparison above is case-sensitive; on a case-insensitive
# filesystem (APFS, NTFS) a report directory spelled with different letter case
# is the same directory to the kernel, so a new file would be created inside the
# real SCENT directory. That file is silent litter rather than a false mismatch:
# nothing cleans it up, but the residue parser needs a "# topic:" line and a
# report body does not have one, so the next run ignores it. Compare the
# report's nearest existing ancestor directories by inode as well, to keep the
# litter out: -ef is a filesystem identity check and catches the case variant.
# Only existing directories can be compared, which is exactly the set that
# matters: a component that does not exist yet cannot be the SCENT directory.
# Walk the canonical form, not the raw value: a legitimate ".." (a report at
# SCENT/../out, or ../out run from inside the residues directory) is applied by
# the kernel when the file is created, so the raw path still names the residues
# directory as an ancestor and would be rejected even though the file lands
# beside it.
report_ancestor="$(dirname "$report_canon")"
while :; do
  if [[ -d "$report_ancestor" && "$report_ancestor" -ef "$scent_canon" ]]; then
    die "REPORT_FILE must not be inside the SCENT directory: $REPORT_FILE"
  fi
  case "$report_ancestor" in
    "" | "." | "/" ) break ;;
  esac
  report_ancestor="$(dirname "$report_ancestor")"
done
unset report_ancestor

# Path comparison misses hardlinks and case-insensitive aliases, which are the
# same file with different names. Compare inodes instead, and only when the
# report already exists: -ef is a filesystem identity check. Case variants of
# the SCENT directory that already exist are caught by the ancestor walk above;
# a residue reached through a case variant is caught here.
if [[ -e "$REPORT_FILE" ]]; then
  [[ ! "$REPORT_FILE" -ef "$MEMORY_FILE" ]] ||
    die "REPORT_FILE must not be the same file as MEMORY.md: $REPORT_FILE"
  shopt -s nullglob
  existing_residues=("$SCENT_DIR"/*.md)
  shopt -u nullglob
  for residue_file in ${existing_residues[@]+"${existing_residues[@]}"}; do
    [[ -f "$residue_file" ]] || continue
    [[ ! "$REPORT_FILE" -ef "$residue_file" ]] ||
      die "REPORT_FILE must not be the same file as SCENT residue: $residue_file"
  done
  unset existing_residues residue_file
fi

# The alias guards above prove the report is not an input, so from here on a
# failed run may safely clear the previous report: a stale "No mismatches"
# verdict must not survive a nonzero exit. die() truncates once this flag is
# set, so every remaining failure path (input checks, an unreadable residue, an
# unwritable destination) leaves an empty report rather than an old clean one.
report_guarded=1
report_dir="$(dirname "$report_canon")"

# A destination that is an existing directory (or a symlink to one) cannot hold
# a report, and neither can a file be created at that path: renaming a temp file
# onto a directory moves it *inside* the directory and succeeds, so the run
# would print a report path that holds no report. Fail before writing anything;
# clear_report() skips this shape too, so no temp file is left inside it.
[[ ! -d "$report_canon" ]] ||
  die "REPORT_FILE must not be a directory: $REPORT_FILE"

# Input errors use exit 2. Check readability, not just existence: a file that
# exists but cannot be opened must not be mistaken for a mismatch run (exit 1).
# This runs after the alias guards so a failed input check cannot leave a stale
# clean report behind (die() clears it once report_guarded is set).
[[ -f "$MEMORY_FILE" ]] || die "MEMORY.md not found: $MEMORY_FILE"
[[ -r "$MEMORY_FILE" ]] || die "MEMORY.md not readable: $MEMORY_FILE"
[[ -d "$SCENT_DIR" && -r "$SCENT_DIR" && -x "$SCENT_DIR" ]] ||
  die "SCENT directory not found or unreadable: $SCENT_DIR"

# Parse MEMORY.md once into parallel arrays: MEM_TOPICS, MEM_LINES (1-based line
# number) and MEM_TEXTS (entry text after "topic:"). Topics are looked up by
# scanning MEM_TOPICS, which keeps the script bash 3.2 compatible (no
# associative arrays) while reading the file only once and forking nothing per
# line: trim_into writes REPLY instead of a command substitution.
MEM_TOPICS=()
MEM_LINES=()
MEM_TEXTS=()
mem_lineno=0
while IFS= read -r line || [[ -n "$line" ]]; do
  mem_lineno=$((mem_lineno + 1))
  trim_into "$line"
  body="$REPLY"
  [[ "$body" == [-*]\ * ]] || continue
  trim_into "${body:2}"
  body="$REPLY"
  [[ "$body" == *:* ]] || continue
  trim_into "${body%%:*}"
  topic="$REPLY"
  [[ -n "$topic" ]] || continue
  trim_into "${body#*:}"
  MEM_TOPICS+=("$topic")
  MEM_LINES+=("$mem_lineno")
  MEM_TEXTS+=("$REPLY")
done < "$MEMORY_FILE"
unset line body topic mem_lineno

# A residue is consistent with a MEMORY.md entry when it equals the entry text
# or is a whole-word prefix of it, unless the remainder starts with '?' (after
# optional whitespace) or the immediate next word is no, not, or never
# (case-insensitive). Substring containment is deliberately not enough:
# residue "done" must not pass against "not done", "done not", or "done? unclear".
residue_matches() {
  local mem="$1" residue="$2" tail token
  mem="${mem#"${mem%%[![:space:]]*}"}"
  mem="${mem%"${mem##*[![:space:]]}"}"
  [[ "$mem" == "$residue" ]] && return 0
  [[ "$mem" == "$residue"* ]] || return 1
  tail="${mem#"$residue"}"
  [[ "$tail" == [[:space:][:punct:]]* ]] || return 1
  tail="${tail#"${tail%%[![:space:]]*}"}"
  [[ "$tail" == \?* ]] && return 1
  tail="${tail#"${tail%%[![:space:][:punct:]]*}"}"
  token="${tail%%[[:space:][:punct:]]*}"
  case "$token" in
    [nN][oO]|[nN][oO][tT]|[nN][eE][vV][eE][rR]) return 1 ;;
  esac
  return 0
}

mismatch_count=0
details=()

shopt -s nullglob
residue_files=("$SCENT_DIR"/*.md)
shopt -u nullglob

for file in ${residue_files[@]+"${residue_files[@]}"}; do
  [[ -f "$file" ]] || continue
  [[ -r "$file" ]] || die "SCENT residue not readable: $file"
  base="$(basename "$file")"
  n=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    n=$((n + 1))
    trim_into "$line"
    body="$REPLY"
    [[ "$body" == "# "* ]] || continue
    trim_into "${body:2}"
    body="$REPLY"
    [[ "$body" == *:* ]] || continue
    trim_into "${body%%:*}"
    topic="$REPLY"
    trim_into "${body#*:}"
    residue="$REPLY"
    [[ -n "$topic" && -n "$residue" ]] || continue

    # Every entry for the topic, in MEMORY.md order.
    MEM_MATCH_LINES=()
    MEM_MATCH_TEXTS=()
    for i in ${MEM_TOPICS[@]+"${!MEM_TOPICS[@]}"}; do
      if [[ "${MEM_TOPICS[$i]}" == "$topic" ]]; then
        MEM_MATCH_LINES+=("${MEM_LINES[$i]}")
        MEM_MATCH_TEXTS+=("${MEM_TEXTS[$i]}")
      fi
    done

    kind=""
    if [[ "${#MEM_MATCH_LINES[@]}" -eq 0 ]]; then
      kind="missing"
    else
      matched=""
      for mem_text in ${MEM_MATCH_TEXTS[@]+"${MEM_MATCH_TEXTS[@]}"}; do
        if residue_matches "$mem_text" "$residue"; then
          matched=1
          break
        fi
      done
      [[ -n "$matched" ]] || kind="diverged"
    fi
    [[ -n "$kind" ]] || continue

    mismatch_count=$((mismatch_count + 1))
    details+=("- [$kind] \`$topic\` — SCENT/$base:$n")
    details+=("  - residue: $residue")
    if [[ "$kind" == "missing" ]]; then
      details+=("  - memory: no \`$topic\` entry in MEMORY.md")
    else
      for i in ${MEM_MATCH_LINES[@]+"${!MEM_MATCH_LINES[@]}"}; do
        details+=("  - memory: $(basename "$MEMORY_FILE"):${MEM_MATCH_LINES[$i]}: ${MEM_MATCH_TEXTS[$i]}")
      done
    fi
    details+=("")
  done < "$file"
done
unset MEM_MATCH_LINES MEM_MATCH_TEXTS line body topic residue mem_text

report_body() {
  echo "# SCENT consistency report"
  echo
  echo "- Generated: $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  echo "- SCENT: $SCENT_DIR"
  echo "- MEMORY.md: $MEMORY_FILE"
  echo
  echo "Mismatches: $mismatch_count"
  echo
  if [[ "$mismatch_count" -eq 0 ]]; then
    echo "No mismatches: every SCENT residue is recorded in MEMORY.md."
  else
    printf '%s\n' "${details[@]}"
  fi
}

[[ -d "$report_dir" ]] || mkdir -p "$report_dir" ||
  die "cannot create report directory: $report_dir"

if [[ -w "$report_dir" ]]; then
  # Write to a temporary file beside the report and rename it into place, so a
  # failed write never leaves a half-written report and a report left read-only
  # by a previous run is replaced rather than being an unwritable destination.
  # The rename is the last step: either the complete report appears or the
  # previous one is cleared, never a partial body. The destination is the
  # canonical path so a symlinked report keeps its link and the target receives
  # the content.
  report_tmp="$report_dir/.check-consistency-report.$$"
  trap 'rm -f "$report_tmp" 2>/dev/null || true' EXIT

  report_body > "$report_tmp" || die "cannot write report: $REPORT_FILE"
  mv -f "$report_tmp" "$report_canon" || die "cannot write report: $REPORT_FILE"
  trap - EXIT
  # An existing directory was rejected above, so the rename can only have landed
  # on the report path itself; check anyway, so a destination that turned into a
  # directory underneath us cannot be reported as success.
  if [[ -d "$report_canon" ]]; then
    # The destination became a directory after the early check, so mv moved the
    # temp file inside it. Remove that stray file and fail.
    rm -f "$report_canon/${report_tmp##*/}" 2>/dev/null || true
    die "REPORT_FILE became a directory during write: $REPORT_FILE"
  fi
  [[ -f "$report_canon" ]] || die "cannot write report: $REPORT_FILE"
else
  # A read-only directory cannot hold a new entry, so the temp-and-rename is
  # impossible; truncating the report file in place still writes it whenever the
  # file itself is writable, which is the configuration a plain ">" supported.
  # This only helps an existing report: a file that does not exist yet cannot be
  # created in a directory that forbids new entries, so a first run writes
  # nothing and exits 2. That asymmetry is deliberate — the read-only directory
  # is an operator's choice about the directory, not a promise that a report can
  # be created there.
  report_body > "$report_canon" || die "cannot write report: $REPORT_FILE"
fi

echo "Mismatches: $mismatch_count — report: $REPORT_FILE"
[[ "$mismatch_count" -eq 0 ]] || exit 1
exit 0
