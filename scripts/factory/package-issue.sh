#!/usr/bin/env bash
# Package the workspace after the model has exited. This container has no network or credentials.
set -euo pipefail

branch="$(node --input-type=module -e '
  import { issueBranch } from "/runtime/scripts/factory/trusted-handoff.ts";
  console.log(issueBranch(process.env.ISSUE));
')"
test "$(git branch --show-current)" = "$branch"
if [[ ! -e .factory-handoff ]]; then mkdir .factory-handoff; fi
test -d .factory-handoff && test ! -L .factory-handoff

git add -A -- . ':!.factory-handoff/**' ':!.factory-context/**'
if ! git diff --cached --quiet; then
  git -c core.hooksPath=/dev/null commit -m "factory: implement issue #$ISSUE"
fi
mkdir -p "$PACKAGE_DIR"
printf '%s\n' "$RUN_OUTCOME" > "$PACKAGE_DIR/agent-outcome"
printf '%s\n' "$branch" > "$PACKAGE_DIR/branch"
if [ "$(git rev-parse "$branch")" != "$(git rev-parse origin/main)" ]; then
  git bundle create "$PACKAGE_DIR/change.bundle" "origin/main..$branch"
fi
