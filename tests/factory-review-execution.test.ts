import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createHarness } from "../scripts/evals/journeys/harness.mjs";
import { currentFailures } from "../scripts/factory/check-evidence.ts";

const head = "1".repeat(40);
const publisher = fileURLToPath(new URL("../scripts/factory/review-publication.ts", import.meta.url));

function scratch(context: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-review-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("review capture names a missing file and reports the actual and allowed byte counts", (context) => {
  const dir = scratch(context);
  mkdirSync(join(dir, "context"));
  writeFileSync(join(dir, "context", "diff.patch"), Buffer.alloc(524289));
  const workflow = readFileSync(new URL("../.github/workflows/factory-reviewer.yml", import.meta.url), "utf8");
  const guard = /^          check_input\(\) \{\n[\s\S]+?^          \}/m.exec(workflow)?.[0];
  assert.ok(guard, "the capture step defines the input guard");
  const output = join(dir, "output");
  for (const [file, limit, message] of [
    ["diff.patch", "524288", "Review input diff.patch is 524289 bytes. Limit: 524288 bytes."],
    ["review-plan.json", "32768", "Missing review input: review-plan.json."],
  ]) {
    writeFileSync(output, "");
    const result: SpawnSyncReturns<string> = spawnSync("bash", ["-e", "-c", `${guard}\ncheck_input "$1" "$2"`, "capture", file, limit], {
      cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(readFileSync(output, "utf8"), `capture-error=${message}\n`);
  }
});

test("an execution failure only updates the exact-head check and can be retried", (context) => {
  const harness = createHarness(scratch(context), {
    state: { repo: "eval/repo", pr: { number: 7, headRefOid: head, state: "OPEN", isDraft: false, isCrossRepository: false, comments: [], reviews: [] } },
    author: "example-app[bot]",
    env: { PR: "7", EXPECTED_HEAD: head, GITHUB_REPOSITORY: "eval/repo", GITHUB_RUN_ID: "28",
      FACTORY_REVIEW_KEY: "test-fixture-value-for-review-evidence-1234" },
  });
  const artifact = join(harness.work, ".factory-review");
  mkdirSync(artifact);
  writeFileSync(join(artifact, "verdict"), "refuse");
  writeFileSync(join(artifact, "review.md"), "A partial review.");
  for (const [outcome, captureError, reason] of [
    ["capture-failed", "Missing review input: review-plan.json.", /Missing review input/],
    ["failure", "", /reviewer process failed/],
    ["cancelled", "", /reviewer process was cancelled/],
    ["invalid-handoff", "", /runner rejected the review output/],
  ] as const) {
    writeFileSync(join(artifact, "agent-outcome"), outcome);
    writeFileSync(join(artifact, "capture-error"), captureError);
    const result = harness.exec(publisher);
    assert.equal(result.status, 1, result.stderr);
    const state = harness.state();
    assert.deepEqual(state.pr.comments, []);
    const check = state.checkRuns.at(-1);
    assert.equal(check.head_sha, head);
    assert.equal(check.conclusion, "action_required");
    assert.equal(check["output[title]"], "Review did not complete");
    assert.match(check["output[summary]"], reason);
    assert.match(check.details_url, /actions\/runs\/28$/);
  }

  writeFileSync(join(artifact, "agent-outcome"), "success");
  writeFileSync(join(artifact, "verdict"), "approve");
  assert.equal(harness.exec(publisher).status, 0);
  const state = harness.state();
  assert.match(state.pr.comments[0].body, /factory:verdict:approve/);
  assert.equal(state.checkRuns.at(-1).conclusion, "success");
});

test("review infrastructure failure does not consume a code repair, but failed CI still does", () => {
  const failures = currentFailures([
    { __typename: "CheckRun", name: "Factory Review", conclusion: "ACTION_REQUIRED", checkSuite: { app: { id: "1", slug: "example-app" } } },
    { __typename: "CheckRun", name: "Factory Review", conclusion: "ACTION_REQUIRED", checkSuite: { app: { id: "2", slug: "other-app" } } },
    { __typename: "CheckRun", name: "CI", conclusion: "FAILURE" },
  ], "example-app");
  assert.equal(failures.length, 2);
  assert.match(failures[0], /^Factory Review \[other-app\//);
  assert.match(failures[1], /^CI /);
});
