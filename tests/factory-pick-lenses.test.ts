import assert from "node:assert/strict";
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
  assert.deepEqual(pickLenses(["src/components/GameCard.tsx"]), ["ux"]);
});
