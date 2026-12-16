import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/factory-reviewer.yml", import.meta.url), "utf8");

test("review publication skips empty picks before matrix expansion", () => {
  const publish = workflow.split(/^  publish:\s*$/m)[1]?.split(/^  \w+:\s*$/m)[0] ?? "";
  const condition = publish.match(/^    if: >-\n((?: {6}[^\n]*\n)+)/m)?.[1] ?? "";
  assert.match(condition, /needs\.pick\.outputs\.prs != ''/);
  assert.match(condition, /needs\.pick\.outputs\.prs != '\[\]'/);
  assert.match(condition, /always\(\) && !cancelled\(\)/);
  assert.doesNotMatch(condition, /needs\.reviewer\.result|success\(\)/);
});
