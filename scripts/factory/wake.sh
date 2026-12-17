#!/usr/bin/env bash
# The heartbeat's one job: start the roles that have work, as workflow_dispatch.
#
# GitHub fires this repository's crons about three times a day, so the janitor
# also runs on events that mean "something just changed" (a CI run finished, an
# Issue was queued, a Change closed) and calls this. It must therefore be safe
# to run twenty times an hour:
#
#   * it only DISPATCHES — it edits, comments on and labels nothing;
#   * it dispatches only the four workflows listed below, never itself;
#   * it skips a workflow that already has a run waiting to start, so a burst of
#     events leaves at most one queued run per workflow;
#   * the dispatched workflow picks its own work and exits when there is none.
#
# Why `workflow_dispatch` and not `repository_dispatch`: the agent action
# supports six events and `repository_dispatch` is not one of them. A run it
# started claimed an Issue, then died in the agent step ("Unsupported event
# type") and was delivered as Blocked.
#
# Needs: GH_TOKEN with actions:write and issues:read, GITHUB_REPOSITORY.
# Env:   FACTORY_PAUSED (stop everything), FACTORY_REF (default: main).
set -euo pipefail

repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
ref="${FACTORY_REF:-main}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "${FACTORY_PAUSED:-}" = "true" ]; then
  echo "FACTORY_PAUSED=true — the factory is stopped. Nothing dispatched." >&2
  exit 0
fi

# dispatch_target <workflow-file>: what to dispatch for it ("workflow<TAB>args..."). An
# empty answer is a hard error: `gh workflow run ""` must never be the fallback.
dispatch_target() {
  local target
  target="$(node "$here/dispatch.mjs" target "$1")" || return 1
  if [ -z "${target%%$'\t'*}" ]; then
    echo "no dispatch target for $1 (dispatch.mjs printed nothing); refusing to call gh" >&2
    return 1
  fi
  printf '%s' "$target"
}

# Every workflow this script may dispatch resolves, before anything talks to GitHub.
for known in factory-issue.yml factory-reviewer.yml factory-fix-loop.yml factory-merge.yml; do
  dispatch_target "$known" > /dev/null || exit 1
done

# Runs that exist but have not started: a dispatch now would only queue behind them.
waiting() {
  local target workflow run_name
  target="$(dispatch_target "$1")" || exit 1
  workflow="${target%%$'\t'*}"
  run_name="$(node "$here/dispatch.mjs" run-filter "$1")"
  if [ -z "$run_name" ]; then
    gh run list --repo "$repo" --workflow "$workflow" --limit 30 --json status \
      --jq '[.[] | select(.status == "queued" or .status == "pending" or .status == "waiting" or .status == "requested")] | length'
  else
    # One caller serves every job: tell them apart by the run title.
    FACTORY_RUN_TITLE="$run_name" gh run list --repo "$repo" --workflow "$workflow" --limit 100 --json status,displayTitle \
      --jq '[.[] | select(.displayTitle == $ENV.FACTORY_RUN_TITLE) | select(.status == "queued" or .status == "pending" or .status == "waiting" or .status == "requested")] | length'
  fi
}

# gh_dispatch <workflow-file> [gh workflow run -f ...]: native file, or the caller plus job=<id>.
gh_dispatch() {
  local file="$1" target workflow
  shift
  local -a extra=()
  target="$(dispatch_target "$file")" || exit 1
  workflow="${target%%$'\t'*}"
  if [ "$target" != "$workflow" ]; then
    IFS=$'\t' read -r -a extra <<< "${target#*$'\t'}"
  fi
  gh workflow run "$workflow" --repo "$repo" --ref "$ref" ${extra[@]+"${extra[@]}"} "$@"
}

# dispatch <workflow-file> <max-waiting> [gh workflow run -f ...]
dispatch() {
  local file="$1" cap="$2"
  shift 2
  local queued
  queued="$(waiting "$file")"
  if [ "$queued" -ge "$cap" ]; then
    echo "- \`$file\`: $queued run(s) already waiting — skipped" | tee -a "$summary"
    return 0
  fi
  gh_dispatch "$file" "$@"
  echo "- \`$file\`${*:+ ($*)}: dispatched" | tee -a "$summary"
}

echo "### Heartbeat" >> "$summary"

# Ready Issues: the label is the offer, but a queue must keep moving after a
# Change closes and the runners are free. The picker is admission.ts (--pick),
# the same predicate the admission check uses: the oldest ready Issues within
# the free slots, not waiting on a human, no Change yet — one Issue per line,
# up to the concurrent cap. Two implementations here would drift and the
# heartbeat would offer an Issue admission then refuses.
picker_failed=0
if ! ready_issues="$(node scripts/factory/admission.ts --pick)"; then
  # A failed picker is not an empty queue: say so, keep the other roles
  # dispatching, and leave the heartbeat red so the dead retry path is visible.
  ready_issues=""
  picker_failed=1
  echo "- \`factory-issue.yml\`: the picker failed — the ready queue was not advanced" | tee -a "$summary"
fi
if [ -n "$ready_issues" ]; then
  # Room = picks minus runs already waiting BEFORE this loop. Counting only
  # the loop's own dispatches re-dispatches issues whose runs are already
  # queued (each dispatch queues visibly, so a naive per-call cap of the pick
  # count lets issue 1 through again whenever waiting < picked_count).
  picked_count="$(printf '%s\n' "$ready_issues" | grep -c .)"
  issue_waiting="$(waiting factory-issue.yml)"
  room=$((picked_count - issue_waiting))
  [ "$room" -lt 0 ] && room=0
  dispatched_now=0
  while IFS= read -r ready_issue; do
    [ -n "$ready_issue" ] || continue
    [ "$dispatched_now" -lt "$room" ] || break
    gh_dispatch factory-issue.yml -f issue="$ready_issue"
    echo "- \`factory-issue.yml\` (issue=$ready_issue): dispatched" | tee -a "$summary"
    dispatched_now=$((dispatched_now + 1))
  done <<< "$ready_issues"
  if [ "$dispatched_now" -lt "$picked_count" ]; then
    echo "- \`factory-issue.yml\`: $issue_waiting run(s) already waiting — dispatched $dispatched_now of $picked_count picked" | tee -a "$summary"
  fi
else
  echo "- \`factory-issue.yml\`: no ready Issue — skipped" | tee -a "$summary"
fi

# One of each, serialised, because their concurrency groups hold one pending run:
# a second dispatch would replace the first, not double the throughput.
dispatch factory-reviewer.yml 1
dispatch factory-fix-loop.yml 1
# `dry-run` defaults to true on a dispatch; a heartbeat that never merged anything
# would be a heartbeat in name only. The merge gate itself decides what lands.
dispatch factory-merge.yml 1 -f dry-run=false

if [ "$picker_failed" -eq 1 ]; then
  echo "the ready-queue picker failed; see the log above" >&2
  exit 1
fi
