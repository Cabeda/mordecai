import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createHarness } from "../scripts/evals/journeys/harness.mjs";
import { currentFailures } from "../scripts/factory/check-evidence.ts";

const head = "1".repeat(40);
const publisher = fileURLToPath(new URL("../scripts/factory/review-publication.ts", import.meta.url));
const workflow = readFileSync(new URL("../.github/workflows/factory-reviewer.yml", import.meta.url), "utf8");

function scratch(context: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-review-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("review capture accepts the exact limit and reports oversized or missing inputs", (context) => {
  const dir = scratch(context);
  mkdirSync(join(dir, "context"));
  writeFileSync(join(dir, "context", "diff.patch"), "é".repeat(262144));
  writeFileSync(join(dir, "context", "oversize.patch"), Buffer.alloc(524289));
  const guard = /^          check_input\(\) \{\n[\s\S]+?^          \}/m.exec(workflow)?.[0];
  assert.ok(guard, "the capture step defines the input guard");
  const output = join(dir, "output");
  for (const [file, limit, status, message] of [
    ["diff.patch", "524288", 0, ""],
    ["oversize.patch", "524288", 1, "Review input oversize.patch is 524289 bytes. Limit: 524288 bytes."],
    ["review-plan.json", "32768", 1, "Missing review input: review-plan.json."],
  ] as const) {
    writeFileSync(output, "");
    const result: SpawnSyncReturns<string> = spawnSync("bash", ["-e", "-c", `${guard}\ncheck_input "$1" "$2"`, "capture", file, limit], {
      cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: "utf8",
    });
    assert.equal(result.status, status, result.stderr);
    assert.equal(readFileSync(output, "utf8"), message ? `capture-error=${message}\n` : "");
  }
});

test("an execution failure only updates the exact-head check and can be retried", (context) => {
  const harness = createHarness(scratch(context), {
    state: { repo: "eval/repo", commentAuthor: "example-app[bot]", pr: {
      number: 7, headRefOid: head, state: "OPEN", isDraft: false, isCrossRepository: false, comments: [], reviews: [],
    } },
    author: "example-app[bot]",
    env: { PR: "7", EXPECTED_HEAD: head, GITHUB_REPOSITORY: "eval/repo", GITHUB_RUN_ID: "28", FACTORY_APP_SLUG: "example-app",
      FACTORY_REVIEW_KEY: "test-fixture-value-for-review-evidence-1234" },
  });
  const artifact = join(harness.work, ".factory-review");
  mkdirSync(artifact);
  writeFileSync(join(artifact, "verdict"), "refuse");
  writeFileSync(join(artifact, "review.md"), "A partial review.");
  for (const [outcome, captureError, reason] of [
    ["capture-failed", "Missing review input: review-plan.json.", /Missing review input/],
    ["capture-failed", "Review input diff.patch is 2097152 bytes. Limit: 524288 bytes.", /2097152 bytes\. Limit: 524288 bytes/],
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

  // A transient failure after the same head was approved cannot replace
  // still-valid evidence. A superseded head cannot publish anything.
  writeFileSync(join(artifact, "agent-outcome"), "failure");
  assert.equal(harness.exec(publisher).status, 0);
  assert.equal(harness.state().pr.comments.length, 1);
  assert.equal(harness.state().checkRuns.at(-1).conclusion, "success");
  const writes = harness.writes().length;
  assert.equal(harness.exec(publisher, [], { extraEnv: { EXPECTED_HEAD: "2".repeat(40) } }).status, 0);
  assert.equal(harness.writes().length, writes);
});

test("native approvals publish signed evidence on the reviewed commit and preserve the fallback", (context) => {
  const bot = "example-app[bot]";
  for (const [author, rejectApproval, expectsReview] of [
    ["maintainer", false, true], [bot, false, false], ["maintainer", true, false],
  ] as const) {
    const harness = createHarness(scratch(context), {
      state: {
        repo: "eval/repo", commentAuthor: bot, rejectApproval,
        pr: { number: 7, headRefOid: head, state: "OPEN", isDraft: false, isCrossRepository: false,
          author: { login: author }, comments: [], reviews: [] },
      },
      author: bot,
      env: { PR: "7", EXPECTED_HEAD: head, GITHUB_REPOSITORY: "eval/repo", GITHUB_RUN_ID: "28",
        FACTORY_APP_SLUG: "example-app", REVIEWER_LOGIN: bot, FACTORY_NATIVE_APPROVALS: "true",
        FACTORY_REVIEW_KEY: "test-fixture-value-for-review-evidence-1234" },
    });
    const artifact = join(harness.work, ".factory-review");
    mkdirSync(artifact);
    writeFileSync(join(artifact, "review.md"), "Reviewed the complete diff.");
    writeFileSync(join(artifact, "verdict"), "approve");
    writeFileSync(join(artifact, "agent-outcome"), "success");
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = harness.exec(publisher);
      assert.equal(result.status, 0, result.stderr);
    }
    const state = harness.state();
    assert.equal(state.pr.reviews.length, expectsReview ? 1 : 0);
    assert.equal(state.pr.comments.length, expectsReview ? 0 : 1);
    const evidence = expectsReview ? state.pr.reviews[0] : state.pr.comments[0];
    assert.match(evidence.body, new RegExp(`factory:reviewed:${head}:`));
    if (expectsReview) assert.equal(evidence.commit.oid, head);
    assert.ok(state.checkRuns.every((check: { conclusion: string }) => check.conclusion === "success"));
  }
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

test("the callable publisher uses a new entry point from the pinned runtime before the consumer adds it", (context) => {
  const dir = scratch(context);
  const base = join(dir, "consumer-base");
  const candidate = join(dir, "consumer-head");
  const policyFile = join(base, "factory.yaml");
  mkdirSync(base);
  writeFileSync(policyFile, "version: 1\nmodules:\n  review: {}\n");
  mkdirSync(join(candidate, "scripts/factory"), { recursive: true });
  writeFileSync(join(candidate, "scripts/factory/review-publication.ts"), 'throw new Error("Candidate entry point ran");\n');

  const harness = createHarness(dir, {
    state: { repo: "eval/repo", commentAuthor: "example-app[bot]", pr: {
      number: 7, headRefOid: head, state: "OPEN", isDraft: false, isCrossRepository: false, comments: [], reviews: [],
    } },
    author: "example-app[bot]",
    env: { PR: "7", EXPECTED_HEAD: head, GITHUB_REPOSITORY: "eval/repo", GITHUB_RUN_ID: "28",
      FACTORY_CONFIG: policyFile, FACTORY_APP_SLUG: "example-app",
      FACTORY_REVIEW_KEY: "test-fixture-value-for-review-evidence-1234" },
  });
  cpSync(new URL("../scripts/factory", import.meta.url), join(harness.work, "scripts/factory"), { recursive: true });
  const artifact = join(harness.work, "review-artifact");
  mkdirSync(join(artifact, "single"), { recursive: true });
  writeFileSync(join(artifact, "single", "review.md"), "Reviewed the complete diff.");
  writeFileSync(join(artifact, "single", "verdict"), "approve");
  writeFileSync(join(artifact, "mode"), "single");
  writeFileSync(join(artifact, "agent-outcome"), "success");
  writeFileSync(join(artifact, "capture-error"), "");

  // Use the publish job's actual commands and checkout roots. The entry
  // point exists in the pinned runtime and is absent on the consumer base.
  const publish = workflow.split("\n  publish:\n")[1] ?? "";
  assert.match(publish, /repository: \$\{\{ env\.RUNTIME_REPOSITORY \}\}\s+ref: \$\{\{ env\.RUNTIME_SHA \}\}/);
  assert.match(publish, /path: \.factory-policy/);
  assert.equal(existsSync(join(base, "scripts/factory/review-publication.ts")), false);
  const stageStep = publish.split("      - name: Recompute the bounded plan and validate batch evidence\n")[1]?.split("\n      - name:")[0];
  const stageCommand = stageStep?.split("        run: |\n")[1];
  const [, publisherScript] = /^        run: node (\S*\/review-publication\.ts)$/m.exec(publish) ?? [];
  assert.ok(stageCommand && publisherScript);
  const staged = spawnSync("bash", ["-e", "-c", stageCommand], { cwd: harness.work, encoding: "utf8" });
  assert.equal(staged.status, 0, staged.stderr);
  const result = harness.exec(join(harness.work, publisherScript));
  assert.equal(result.status, 0, result.stderr);
  const state = harness.state();
  assert.equal(state.pr.comments.length, 1);
  assert.equal(state.checkRuns.length, 1);
  assert.equal(state.checkRuns[0].head_sha, head);
  assert.equal(state.checkRuns[0].conclusion, "success");
});
