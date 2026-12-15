import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LENS_PRIORITY, MAX_LENSES, pickLenses } from "../scripts/factory/pick-lenses.mjs";

test("tester and devops are first-class lens options", () => {
  assert.deepEqual(LENS_PRIORITY, ["ux", "security", "qa", "tester", "devops", "architecture", "sre", "product"]);
  assert.equal(MAX_LENSES, 3);
});

test("test and workflow changes pick the tester and devops lenses", () => {
  assert.deepEqual(pickLenses(["src/test/workflows.test.ts"]), ["qa", "tester"]);
  assert.deepEqual(
    pickLenses([".github/workflows/factory-fix-loop.yml", "src/test/workflows.test.ts"]),
    ["qa", "tester", "devops"],
  );
  assert.deepEqual(pickLenses(["scripts/install-hooks.sh"]), ["devops"]);
  assert.deepEqual(pickLenses(["scripts/bootstrap.sh"]), ["devops"]);
  assert.deepEqual(pickLenses(["src/components/GameCard.tsx"]), ["ux"]);
});

test("orchestrator allows and reviewer containment pins cover every lens", () => {
  const orchestrator = readFileSync(new URL("../.opencode/agents/daily-review.md", import.meta.url), "utf8");
  const allowed = [...orchestrator.matchAll(/resource: "daily\/([a-z-]+)"\s*\n\s+effect: allow/g)].map(match => match[1]);
  const dispatched = [...orchestrator.matchAll(/^- `daily\/([a-z-]+)` —/gm)].map(match => match[1]);
  assert.deepEqual([...allowed].sort(), [...dispatched].sort());
  assert.deepEqual([...dispatched].sort(), [...LENS_PRIORITY].sort());
  const permissions = readFileSync(new URL("../scripts/factory/opencode-permissions.mjs", import.meta.url), "utf8");
  for (const lens of LENS_PRIORITY) assert.match(permissions, new RegExp(`"daily/${lens}"`));
});
