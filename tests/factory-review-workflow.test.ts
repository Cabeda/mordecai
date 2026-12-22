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

test("the oversized-diff cap is replaced by trusted bounded batching", () => {
  assert.doesNotMatch(workflow, /wc -c < context\/diff\.patch\) -le 524288/);
  assert.match(workflow, /review-batches\.ts plan context\/pr\.json context\/diff\.patch context\/batches/);
  assert.match(workflow, /review-batches\.ts bind context\/batches\/manifest\.json "\$sha"/);
  // One bounded session per batch, then a separate read-only reconciliation.
  assert.match(workflow, /for id in \$\(jq -r '\.batches\[\]\.id' context\/batches\/manifest\.json\)/);
  assert.match(workflow, /--agent reviewer --model "\$FACTORY_MODEL" \\\n\s+"Review batch \$id of PR/);
  assert.match(workflow, /--agent reconciler --model "\$FACTORY_MODEL"/);
  assert.match(workflow, /\.factory-batches\/\$id\.patch/);
  assert.match(workflow, /\.factory-review\/batch-\$id\.json/);
  assert.match(workflow, /\/reconcile\/\.factory-reconcile/);
  // Runner-bound evidence is staged and collected outside the model mount.
  assert.match(workflow, /trusted-handoff\.ts stage-review review\/\.factory-review review-artifact/);
  assert.match(workflow, /review-batches\.ts collect review-artifact\/binding\.json review-artifact/);
  assert.match(workflow, /name: factory-review-context-\$\{\{ matrix\.pr \}\}/);
});

test("publication recomputes the plan and gates the signature on batch validation", () => {
  const publish = workflow.split(/^  publish:\s*$/m)[1] ?? "";
  assert.match(publish, /review-batches\.ts plan review-context\/pr\.json review-context\/diff\.patch recomputed/);
  assert.match(publish, /review-batches\.ts validate recomputed\/manifest\.json review-artifact\/binding\.json/);
  assert.match(publish, /review-artifact\/batch-result\.json/);
  const publication = readFileSync(
    new URL("../scripts/factory/review-publication.ts", import.meta.url), "utf8");
  assert.match(publication, /read\("batch-result\.json"\)/);
  assert.match(publication, /read\("reconcile\.md"\)/);
});
