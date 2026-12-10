#!/usr/bin/env bash
set -euo pipefail

branch="$(node --input-type=module -e '
  import { issueBranch } from "/runtime/scripts/factory/trusted-handoff.ts";
  console.log(issueBranch(process.env.ISSUE));
')"

git switch --create "$branch" origin/main
mkdir .factory-handoff
set +e
node /runtime/scripts/factory/opencode.mjs run --agent factory --model "$FACTORY_MODEL" \
  "Implement issue #$ISSUE on $branch. Read the issue snapshot at .factory-context/issue.json. Follow the factory agent's handoff instructions.

Trusted repository instructions:
$(cat /runtime/AGENTS.md)

$(cat /runtime/VISION.md)"
result=$?
set -e

test -d .factory-handoff && test ! -L .factory-handoff
if [ "$result" = 0 ]; then
  printf 'success\n' > .factory-handoff/agent-outcome
else
  printf 'failure\n' > .factory-handoff/agent-outcome
  printf 'blocked\n' > .factory-handoff/status
fi
printf '%s\n' "$branch" > .factory-handoff/branch
if [ "$(git rev-parse "$branch")" != "$(git rev-parse origin/main)" ]; then
  git bundle create .factory-handoff/change.bundle "origin/main..$branch"
fi
