import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectHandoff, issueBranch } from "../scripts/factory/trusted-handoff.ts";

test("the real delivery command resumes after a partial publication without duplicating a PR", (context) => {
  const temp = mkdtempSync(join(tmpdir(), "mordecai-delivery-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const bare = join(temp, "origin.git");
  const candidate = join(temp, "candidate");
  const trusted = join(temp, "trusted");
  const bin = join(temp, "bin");
  const handoff = join(temp, "handoff");
  const state = join(temp, "state.json");
  mkdirSync(bin);
  mkdirSync(handoff);
  const github = join(bin, "gh");
  copyFileSync(new URL("./fixtures/factory-gh.mjs", import.meta.url), github);
  chmodSync(github, 0o755);
  writeFileSync(state, '{"failLabelOnce": true}');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(temp, "init", "--bare", "--initial-branch=main", bare);
  git(temp, "clone", bare, candidate);
  git(candidate, "config", "user.name", "Factory fixture");
  git(candidate, "config", "user.email", "fixture@example.invalid");
  git(candidate, "config", "commit.gpgsign", "false");
  writeFileSync(join(candidate, "README.md"), "# Fixture\n");
  git(candidate, "add", "README.md");
  git(candidate, "commit", "-m", "Init");
  const base = git(candidate, "rev-parse", "HEAD");
  git(candidate, "push", "origin", "main");
  git(temp, "clone", bare, trusted);
  const branch = issueBranch("21");
  git(candidate, "switch", "-c", branch);
  writeFileSync(join(candidate, "README.md"), "# Updated fixture\n");
  git(candidate, "commit", "-am", "Implement fixture");
  const head = git(candidate, "rev-parse", "HEAD");
  git(candidate, "bundle", "create", join(handoff, "change.bundle"), `${base}..${branch}`);
  for (const [file, value] of Object.entries({
    status: "review", branch, title: "Test change", "pr-body.md": "Closes #21",
    "comment.md": "Deterministic fixture",
  })) writeFileSync(join(handoff, file), value);
  assert.equal(inspectHandoff(handoff, trusted, "21", base), head);

  const runtime = fileURLToPath(new URL("../scripts/factory/deliver.ts", import.meta.url));
  const deploy = (env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [runtime], {
    cwd: trusted, encoding: "utf8", env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, FACTORY_FIXTURE_STATE: state,
      GITHUB_REPOSITORY: "fixture/factory", ISSUE: "21", HANDOFF_DIR: handoff,
      GH_TOKEN: "", GITHUB_TOKEN: "", ...env,
    },
  });
  const first = deploy();
  assert.equal(first.status, 1, first.stderr);
  assert.equal(git(bare, "rev-parse", `refs/heads/${branch}`), head);
  const replacement = deploy();
  assert.equal(replacement.status, 0, replacement.stderr);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), {
    failLabelOnce: false,
    pull: { number: 33, url: "https://github.invalid/fixture/factory/pull/33" },
    reviewable: true,
  });
});

function sliceFixture(context: { after: (fn: () => void) => void }, labels: string[], validationFailed = false) {
  const temp = mkdtempSync(join(tmpdir(), "mordecai-slice-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const bare = join(temp, "origin.git");
  const candidate = join(temp, "candidate");
  const trusted = join(temp, "trusted");
  const bin = join(temp, "bin");
  const handoff = join(temp, "handoff");
  const state = join(temp, "state.json");
  mkdirSync(bin);
  mkdirSync(handoff);
  const github = join(bin, "gh");
  copyFileSync(new URL("./fixtures/factory-gh.mjs", import.meta.url), github);
  chmodSync(github, 0o755);
  writeFileSync(state, JSON.stringify({ labels, record: true }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(temp, "init", "--bare", "--initial-branch=main", bare);
  git(temp, "clone", bare, candidate);
  git(candidate, "config", "user.name", "Factory fixture");
  git(candidate, "config", "user.email", "fixture@example.invalid");
  git(candidate, "config", "commit.gpgsign", "false");
  writeFileSync(join(candidate, "README.md"), "# Fixture\n");
  git(candidate, "add", "README.md");
  git(candidate, "commit", "-m", "Init");
  const base = git(candidate, "rev-parse", "HEAD");
  git(candidate, "push", "origin", "main");
  git(temp, "clone", bare, trusted);
  const branch = issueBranch("21");
  git(candidate, "switch", "-c", branch);
  writeFileSync(join(candidate, "README.md"), "# Slice\n");
  git(candidate, "commit", "-am", "Slice");
  git(candidate, "bundle", "create", join(handoff, "change.bundle"), `${base}..${branch}`);
  for (const [file, value] of Object.entries({
    status: "blocked", branch, title: "Slice change",
    "pr-body.md": "## Summary\n\nFixed #21\n\nSlice body.\n", "comment.md": "Slice",
    "agent-outcome": "success",
  })) writeFileSync(join(handoff, file), value);
  if (validationFailed) writeFileSync(join(handoff, "validation-failed"), "Gate 1 did not validate the candidate.\n");
  const runtime = fileURLToPath(new URL("../scripts/factory/deliver.ts", import.meta.url));
  const deploy = (env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [runtime], {
    cwd: trusted, encoding: "utf8", env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, FACTORY_FIXTURE_STATE: state,
      GITHUB_REPOSITORY: "fixture/factory", ISSUE: "21", HANDOFF_DIR: handoff,
      GH_TOKEN: "", GITHUB_TOKEN: "", ...env,
    },
  });
  return { deploy, temp, state: () => JSON.parse(readFileSync(state, "utf8")) };
}

test("a validated protected handoff posts an owner decision and bypasses slice publication", (context) => {
  const fixture = sliceFixture(context, ["ready-for-agent", "no-issue"]);
  const head = "b".repeat(40);
  const base = "a".repeat(40);
  const manifest = join(fixture.temp, "owner-publication.json");
  writeFileSync(manifest, JSON.stringify({ head, protectedPaths: [".github/workflows/trusted.yml"] }));
  const result = fixture.deploy({
    OWNER_PUBLICATION_FILE: manifest, GITHUB_RUN_ID: "40", HANDOFF_ATTEMPT: "2",
    BASE_SHA: base, RUNTIME_SHA: "c".repeat(40), MORDECAI_RUNTIME_REPOSITORY: "runtime/mordecai",
  });
  assert.equal(result.status, 0, result.stderr);
  const state = fixture.state();
  assert.match(state.issueComment, /^<!-- factory:block:decision -->\n/);
  assert.match(state.issueComment, /\.github\/workflows\/trusted\.yml/);
  assert.ok(state.issueComment.includes("github:runtime/mordecai#"));
  assert.ok(state.issueComment.includes(`publish-bundle fixture/factory 40 2 21 ${base} ${head}`));
  assert.equal(state.issueLabel, "factory:blocked");
  assert.equal(state.pull, undefined);
});

test("owner publication rejects malformed runtime repositories and pins", (context) => {
  const validPin = "c".repeat(40);
  for (const [repository, pin] of [
    ["runtime/mordecai; echo unexpected", validPin],
    ["runtime/mordecai", "short-pin"],
  ]) {
    const fixture = sliceFixture(context, ["ready-for-agent", "no-issue"]);
    const manifest = join(fixture.temp, "owner-publication.json");
    writeFileSync(manifest, JSON.stringify({
      head: "b".repeat(40), protectedPaths: [".github/workflows/trusted.yml"],
    }));
    const result = fixture.deploy({
      OWNER_PUBLICATION_FILE: manifest, GITHUB_RUN_ID: "40", HANDOFF_ATTEMPT: "2",
      BASE_SHA: "a".repeat(40), RUNTIME_SHA: pin, MORDECAI_RUNTIME_REPOSITORY: repository,
    });
    assert.equal(result.status, 0, result.stderr);
    const state = fixture.state();
    assert.match(state.issueComment, /^<!-- factory:block:technical -->/);
    assert.doesNotMatch(state.issueComment, /publish-bundle/);
    assert.equal(state.issueLabel, "factory:blocked");
    assert.equal(state.pull, undefined);
  }
});

test("a no-issue labelled blocked slice opens a Change with a stripped body; unlabelled stays preserved", (context) => {
  const labelled = sliceFixture(context, ["ready-for-agent", "no-issue"]);
  const opened = labelled.deploy();
  assert.equal(opened.status, 0, opened.stderr);
  const openedState = labelled.state();
  assert.equal(openedState.pull?.number, 33);
  assert.doesNotMatch(openedState.createdBody, /Fixed #21/);
  assert.match(openedState.createdBody, /Slice of #21/);
  assert.deepEqual(openedState.prLabels, ["factory:review,no-issue"]);

  const unlabelled = sliceFixture(context, ["ready-for-agent"]);
  const preserved = unlabelled.deploy();
  assert.equal(preserved.status, 0, preserved.stderr);
  assert.equal(unlabelled.state().pull, undefined);

  // A Bind-downgraded handoff (validation-failed marker) is not a green
  // slice, even on a no-issue Issue: it opens a *draft* for the Fixer, never
  // a reviewable Change.
  const downgraded = sliceFixture(context, ["ready-for-agent", "no-issue"], true);
  const downgradedRun = downgraded.deploy();
  assert.equal(downgradedRun.status, 0, downgradedRun.stderr);
  const downgradedState = downgraded.state();
  assert.equal(downgradedState.pull?.number, 33);
  assert.equal(downgradedState.createdDraft, true);
  // The report names the draft it opened, and never claims nothing was opened.
  assert.match(downgradedState.issueComment, /draft Change/);
  assert.match(downgradedState.issueComment, /pull\/33/);
  assert.doesNotMatch(downgradedState.issueComment, /No Change was opened/);
  assert.doesNotMatch(downgradedState.createdBody, /Fixed #21/);

  // An owner decision on a red Gate stays the owner's: no machine-repaired draft.
  const decision = sliceFixture(context, ["ready-for-agent"], true);
  writeFileSync(join(decision.temp, "handoff", "owner-question.json"), JSON.stringify({ question: "Merge the migration?", recommendation: "Yes" }));
  const decisionRun = decision.deploy();
  assert.equal(decisionRun.status, 0, decisionRun.stderr);
  assert.equal(decision.state().pull, undefined);
});

test("delivery with no handoff evidence releases this run's lease instead of blocking", (context) => {
  // A consumer run: the factory job was skipped, no artifact was
  // uploaded, and delivery still labelled eight ready issues factory:blocked.
  // It must instead leave the Issue ready and free the lease it took (#57).
  const temp = mkdtempSync(join(tmpdir(), "mordecai-delivery-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, "bin");
  const handoff = join(temp, "handoff");
  const calls = join(temp, "calls.log");
  mkdirSync(bin);
  mkdirSync(handoff);
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const [one, two] = process.argv.slice(2);
appendFileSync(process.env.GH_CALLS, process.argv.slice(2).join(" ") + "\\n");
if (one === "issue" && two === "list") process.stdout.write(readFileSync(process.env.FIXTURE_ISSUES, "utf8"));
if (one === "pr" && two === "list") process.stdout.write("[]");
`, { mode: 0o755 });
  chmodSync(gh, 0o755);
  const runtime = fileURLToPath(new URL("../scripts/factory/deliver.ts", import.meta.url));
  const deliver = (runId: string, leaser: string) => {
    writeFileSync(join(temp, "issues.json"), JSON.stringify([{
      number: 21, createdAt: "2026-12-11T19:20:27Z", labels: [{ name: "ready-for-agent" }],
      comments: [{
        body: `<!-- factory:lease:${leaser}:${new Date().toISOString()} -->`,
        createdAt: new Date().toISOString(),
        author: { login: "github-actions[bot]" },
      }],
    }]));
    return spawnSync(process.execPath, [runtime], {
      cwd: temp, encoding: "utf8", env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_CALLS: calls,
        FIXTURE_ISSUES: join(temp, "issues.json"),
        GITHUB_REPOSITORY: "fixture/factory", ISSUE: "21", HANDOFF_DIR: handoff,
        GITHUB_RUN_ID: runId,
      },
    });
  };

  const own = deliver("4001", "4001");
  assert.equal(own.status, 0, own.stderr);
  const log = readFileSync(calls, "utf8");
  assert.match(log, /issue comment 21 --body <!-- factory:lease:released:1970-01-01T00:00:00\.000Z -->/,
    "the run frees the lease it took");
  assert.doesNotMatch(log, /--add-label factory:blocked/, "and blocks nothing");

  // A fresher run holds the Issue: ending must not free it.
  writeFileSync(calls, "");
  const foreign = deliver("4002", "4999");
  assert.equal(foreign.status, 0, foreign.stderr);
  const after = readFileSync(calls, "utf8");
  assert.doesNotMatch(after, /issue comment 21 /);
  assert.doesNotMatch(after, /--add-label factory:blocked/);
});

test("the standard issue entry point serializes attempts through publication", () => {
  const workflow = readFileSync(new URL("../.github/workflows/factory-issue.yml", import.meta.url), "utf8");
  // One run per Issue: different Issues may work at once, so the global
  // concurrentChanges cap (not a single workflow group) is the limit.
  assert.match(workflow, /^concurrency:\n[\s\S]*?factory-issue-[\s\S]*?github\.event\.issue\.number \|\| inputs\.issue[\s\S]*?queue: max\n/m);
  // Admit decide+claim is serialised across issues (job-level group), or two
  // admits for different issues can both pass the cap/lane snapshot.
  assert.match(workflow, /concurrency:\n      group: factory-admit\n      cancel-in-progress: false\n      queue: max/);
  // Admission reads the configured cap; a hardcoded --max 1 made it decorative.
  assert.doesNotMatch(workflow, /admission\.ts --issue "\$ISSUE" --max 1/);
  assert.match(workflow, /run: \$\{\{ steps\.reserve\.outputs\.run \}\}/);
  assert.match(workflow, /deliver:\n    needs: \[admit, factory, validate\]/);
});
