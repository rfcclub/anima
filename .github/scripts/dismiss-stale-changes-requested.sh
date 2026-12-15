#!/usr/bin/env bash
# Dismisses CHANGES_REQUESTED reviews that were left on an older head of a pull request.
# A review's latest state per reviewer decides: a reviewer who approved or commented-then-approved after the request is not touched.
# GitHub already dismisses stale approvals on a push (ruleset); this closes the same gap for change requests, because
# approval of the last push is required to merge anyway.
# Usage: REPO=owner/name PR=<number> HEAD_SHA=<sha> [DRY_RUN=1] dismiss-stale-changes-requested.sh
set -euo pipefail
: "${REPO:?REPO is required}" "${PR:?PR is required}" "${HEAD_SHA:?HEAD_SHA is required}"

stale=$(gh api --paginate "repos/${REPO}/pulls/${PR}/reviews?per_page=100" \
  | jq -rs --arg head "$HEAD_SHA" '
      add
      | map(select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED"))
      | group_by(.user.login)
      | map(max_by(.submitted_at))
      | map(select(.state == "CHANGES_REQUESTED" and .commit_id != $head))
      | .[] | "\(.id) \(.user.login) \(.commit_id[0:9])"')

if [ -z "$stale" ]; then
  echo "no stale change requests on ${REPO}#${PR}"
  exit 0
fi

# The head was read before the reviews were listed, so a push in between would make a review on the new head look stale.
# Read the head again right before each dismissal and stop if it moved: the CI run for the new head decides next.
failed=0
while read -r id login sha; do
  [ -n "$id" ] || continue
  if [ "${DRY_RUN:-}" = "1" ]; then
    echo "would dismiss review $id by $login (left on $sha)"
    continue
  fi
  if ! now=$(gh api "repos/${REPO}/pulls/${PR}" --jq .head.sha 2>&1); then
    echo "could not re-read the head of ${REPO}#${PR}; not dismissing: $now" >&2
    exit 1
  fi
  if [ "$now" != "$HEAD_SHA" ]; then
    echo "the head of ${REPO}#${PR} moved from ${HEAD_SHA:0:9} to ${now:0:9} while reviews were selected; stopping so the run for the new head decides"
    exit 0
  fi
  # One review failing must not skip the rest. A review someone already dismissed by hand answers 422: skip it, anything else fails the job at the end.
  if err=$(gh api -X PUT "repos/${REPO}/pulls/${PR}/reviews/${id}/dismissals" \
    -f message="Dismissed automatically: new commits were pushed after this review (left on $sha, head is ${HEAD_SHA:0:9}). Review the new head again; approval of the last push is required to merge." \
    --silent 2>&1); then
    echo "dismissed review $id by $login (left on $sha)"
  elif printf '%s' "$err" | grep -q 'HTTP 422'; then
    echo "review $id by $login was already dismissed; skipping"
  else
    echo "could not dismiss review $id by $login: $err" >&2
    failed=1
  fi
done <<< "$stale"
exit "$failed"
