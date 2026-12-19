#!/usr/bin/env bash
# Dependency-free candidate validation. CI additionally lints workflow syntax.
set -euo pipefail

runtime="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
root="$(git rev-parse --show-toplevel)"
cd "$root"

while IFS= read -r -d '' source; do
  [[ -f "$source" ]] || continue
  if [[ "$source" == *.ts ]]; then
    node --disable-warning=ExperimentalWarning --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { stripTypeScriptTypes } from "node:module";
      process.stdout.write(stripTypeScriptTypes(readFileSync(process.argv[1], "utf8")));
    ' -- "$source" | node --input-type=module --check
  else
    node --check -- "$source"
  fi
done < <(git ls-files --cached --others --exclude-standard -z -- '*.ts' '*.mjs' '*.js')

while IFS= read -r -d '' source; do
  [[ -f "$source" ]] || continue
  bash -n "$source"
done < <(git ls-files --cached --others --exclude-standard -z -- '*.sh')

node "$runtime/scripts/smoke-config.mjs" factory.yaml
for config in examples/v1/*.factory.yaml; do
  node "$runtime/scripts/smoke-config.mjs" "$config"
done

# Workflow files GitHub can actually load: YAML-valid is not loadable (a
# childless `with:` is null locally and a load-time rejection remotely).
node "$runtime/scripts/factory/check-workflows.mjs"

# Mordecai's own repository names no person, employer or other project. A
# consumer's tree is its own business, so this runs only when the runtime is
# the repository under test.
if [[ "$runtime" == "$root" ]]; then
  node "$runtime/scripts/factory/check-neutral.mjs"
fi

(cd "$runtime" && node --test tests/*.test.ts)
if [[ "$runtime" != "$root" ]]; then
  node --test tests/*.test.ts
fi

echo "Gate 1 passed"
