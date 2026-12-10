#!/usr/bin/env bash
# Package the workspace after the model has exited. This container has no network or credentials.
set -euo pipefail

runtime="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
branch="$(node "$runtime/scripts/factory/trusted-handoff.ts" branch "$ISSUE")"
test "$(git branch --show-current)" = "$branch"
if [[ ! -e .factory-handoff ]]; then mkdir .factory-handoff; fi
test -d .factory-handoff && test ! -L .factory-handoff

paths="$(mktemp)"
trap 'rm -f -- "$paths"' EXIT
git ls-files -z --modified --deleted --others --exclude-standard |
  while IFS= read -r -d '' file; do
    case "$file" in
      .factory-handoff|.factory-handoff/*|.factory-context|.factory-context/*) ;;
      *) printf '%s\0' "$file" ;;
    esac
  done > "$paths"
if [[ -s "$paths" ]]; then
  git --literal-pathspecs add -A --pathspec-from-file="$paths" --pathspec-file-nul
fi
if ! git diff --cached --quiet; then
  git -c core.hooksPath=/dev/null commit -m "factory: implement issue #$ISSUE"
fi
mkdir -p "$PACKAGE_DIR"
printf '%s\n' "$RUN_OUTCOME" > "$PACKAGE_DIR/agent-outcome"
printf '%s\n' "$branch" > "$PACKAGE_DIR/branch"
if [ "$(git rev-parse "$branch")" != "$(git rev-parse origin/main)" ]; then
  git bundle create "$PACKAGE_DIR/change.bundle" "origin/main..$branch"
fi
