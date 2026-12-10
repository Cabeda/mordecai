#!/usr/bin/env bash
# Dependency-free candidate validation. CI additionally lints workflow syntax.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

while IFS= read -r -d '' source; do
  if [[ "$source" == *.ts ]]; then
    node --disable-warning=ExperimentalWarning --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { stripTypeScriptTypes } from "node:module";
      process.stdout.write(stripTypeScriptTypes(readFileSync(process.argv[1], "utf8")));
    ' -- "$source" | node --input-type=module --check
  else
    node --check -- "$source"
  fi
done < <(git ls-files -z -- '*.ts' '*.mjs' '*.js')

while IFS= read -r -d '' source; do
  bash -n "$source"
done < <(git ls-files -z -- '*.sh')

node scripts/smoke-config.mjs factory.yaml
for config in examples/*.factory.yaml; do
  node scripts/smoke-config.mjs "$config"
done

echo "Gate 1 passed"
