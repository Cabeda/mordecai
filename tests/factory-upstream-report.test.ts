import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../scripts/factory/config.mjs";
import { feedbackProblems, setupProblems } from "../scripts/factory/doctor.mjs";
import {
  buildReport, CATEGORY, decideReport, MAX_PER_DAY, publishReport, reportBody, reportDefect,
  reportedCount, reportedFingerprint, reportTitle, upstreamFeedbackEnabled,
  type ExistingDiscussion,
} from "../scripts/factory/upstream-report.ts";

const sha = "9f2c1a7b3d4e5f60718293a4b5c6d7e8f9012345";
const otherSha = "a".repeat(40);
const today = "2026-12-11";
process.env.GITHUB_REPOSITORY ??= "o/r";

const facts = { sha, run: "https://github.com/o/r/actions/runs/1", workflow: "factory-issue", step: "deliver" };

function discussion(overrides: Partial<ExistingDiscussion> = {}): ExistingDiscussion {
  return { id: "D_1", number: 7, title: "", body: "", closed: false, createdAt: `${today}T08:00:00Z`, ...overrides };
}

test("the payload carries exactly the allowlisted fields", () => {
  const report = buildReport("delivery-failed", facts);
  assert.ok(report);
  assert.deepEqual(Object.keys(report).sort(),
    ["count", "fingerprint", "kind", "observed", "point", "runtime"]);
  assert.deepEqual(Object.keys(report.observed).sort(), ["run", "step", "workflow"]);
  assert.equal(report.point.path, "scripts/factory/deliver.ts");
  assert.equal(report.count, 1);
});

test("no runtime revision means no report", () => {
  assert.equal(buildReport("delivery-failed", { ...facts, sha: "not-a-sha" }), null);
  assert.equal(buildReport("delivery-failed", { ...facts, sha: "" }), null);
});

test("the fingerprint ignores the consumer and changes with the runtime", () => {
  const first = buildReport("delivery-failed", facts)!;
  const same = buildReport("delivery-failed", { ...facts, run: "https://elsewhere" })!;
  const next = buildReport("delivery-failed", { ...facts, sha: otherSha })!;
  assert.equal(first.fingerprint, same.fingerprint);
  assert.notEqual(first.fingerprint, next.fingerprint);
});

test("the body is one sentence and the JSON, and the count round-trips", () => {
  const report = { ...buildReport("delivery-failed", facts)!, count: 4 };
  const body = reportBody(report);
  assert.equal(body.split("\n\n").length, 2);
  assert.equal(reportedCount(body), 4);
  assert.equal(reportedFingerprint(body), report.fingerprint);
  assert.equal(reportedCount("no json here"), 0);
  assert.equal(reportedFingerprint("no json here"), null);
  assert.equal(reportTitle(report), `[factory] delivery-failed: scripts/factory/deliver.ts`);
});

test("an open report aggregates and matching reads the fingerprint, not the title", () => {
  const report = buildReport("delivery-failed", facts)!;
  const open = discussion({ title: reportTitle(report), body: reportBody({ ...report, count: 2 }) });
  const update = decideReport(report, [open], today);
  assert.equal(update.action, "update");
  assert.equal(update.action === "update" && update.report.count, 3);

  // A human's Discussion with our title but no fingerprint is never matched.
  const human = discussion({ title: reportTitle(report) });
  assert.equal(decideReport(report, [human], today).action, "create");
});

test("a closed revision is a human no without suppressing another revision", () => {
  const old = buildReport("delivery-failed", { ...facts, sha: otherSha })!;
  const current = buildReport("delivery-failed", facts)!;
  const closedOld = discussion({ title: reportTitle(old), body: reportBody(old), closed: true });
  assert.equal(decideReport(current, [closedOld], today).action, "create");
  assert.equal(decideReport(old, [closedOld], today).action, "skip");
});

test("the daily cap counts only reports, not every discussion", () => {
  const report = buildReport("delivery-failed", facts)!;
  const human = Array.from({ length: MAX_PER_DAY }, (_, index) =>
    discussion({ number: 100 + index, title: `human thread ${index}` }));
  assert.equal(decideReport(report, human, today).action, "create");
  const reports = Array.from({ length: MAX_PER_DAY }, (_, index) =>
    discussion({ number: 200 + index, body: reportBody({ ...report, fingerprint: `${report.fingerprint}:${index}` }) }));
  assert.equal(decideReport(report, reports, today).action, "skip");
  assert.equal(decideReport(report, reports, "2026-12-10").action, "create");
});

test("the flag is a committed boolean and anything else is off", () => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-feedback-"));
  const path = join(dir, "factory.yaml");
  writeFileSync(path, "identity: master\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), false);
  writeFileSync(path, "feedback:\n  reportFactoryDefects: true\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), true);
  // A quoted value stays invalid rather than throwing: the shared loader also
  // mints tokens, and a bad opt-in must not break delivery.
  writeFileSync(path, "feedback:\n  reportFactoryDefects: yes-please\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), false);
});

test("doctor fails setup when the flag is on and the role cannot write Discussions", () => {
  const rules = [
    { type: "pull_request", parameters: { required_approving_review_count: 0 } },
    { type: "update" },
    { type: "required_status_checks", parameters: { required_status_checks: [
      { context: "CI", integration_id: 15368 },
      { context: "Factory Review", integration_id: 123 },
    ] } },
  ];
  const config = {
    identity: "master",
    identities: { master: { login: "factory[bot]" } },
    roles: { implementer: { permissions: { issues: "write" } }, reviewer: { permissions: {} } },
    autonomy: { mergeTwoWayDoors: false },
    limits: { concurrentChanges: 1 },
    feedback: { reportFactoryDefects: true },
  };
  assert.match(setupProblems(config, rules, 123).join("\n"), /discussions: write/);
  const granted = { ...config, roles: { ...config.roles, implementer: { permissions: { discussions: "write" } } } };
  assert.doesNotMatch(setupProblems(granted, rules, 123).join("\n"), /discussions: write/);
});

test("doctor fails when the installation cannot write Discussions and warns on repository setup", () => {
  const config = { feedback: { reportFactoryDefects: true } };
  const ready = { discussions: "write" };
  const repository = { hasDiscussionsEnabled: true, discussionCategories: { nodes: [{ name: CATEGORY }] } };

  assert.match(feedbackProblems(config, {}, repository).problems.join("\n"), /installation discussions: write/);
  assert.deepEqual(feedbackProblems(config, ready, repository).problems, []);
  assert.match(feedbackProblems(config, ready, { hasDiscussionsEnabled: false }).warnings.join("\n"), /disabled/);
  assert.match(feedbackProblems(config, ready,
    { hasDiscussionsEnabled: true, discussionCategories: { nodes: [] } }).warnings.join("\n"), /category/);
  // Off means no checks and no noise.
  assert.deepEqual(feedbackProblems({}, {}, null), { problems: [], warnings: [] });
});

test("reporting is inert when the flag is off and never throws when it fails", () => {
  let calls = 0;
  const run = (args: string[]) => { calls += 1; return JSON.stringify({ data: {} }); };
  assert.deepEqual(reportDefect("delivery-failed", { enabled: false, facts, today, run }), {});
  assert.equal(calls, 0);

  const disabled = reportDefect("delivery-failed", { enabled: true, facts, today, run });
  assert.match(disabled.warning ?? "", /Discussions are disabled/);

  const broken = reportDefect("delivery-failed", {
    enabled: true, facts, today, run: () => { throw new Error("gh: permission denied"); },
  });
  assert.match(broken.warning ?? "", /permission denied/);
});

test("a first report creates the discussion, a repeat edits its count", () => {
  const report = buildReport("delivery-failed", facts)!;
  const repoResponse = JSON.stringify({ data: { repository: {
    id: "R_1",
    hasDiscussionsEnabled: true,
    discussionCategories: { nodes: [{ id: "C_1", name: CATEGORY }] },
  } } });
  const run = (args: string[]) => {
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (query.includes("discussionCategories")) return repoResponse;
    if (query.includes("discussions(first")) {
      return JSON.stringify({ data: { repository: { discussions: { nodes: [{
        id: "D_9", number: 9, title: reportTitle(report), body: reportBody({ ...report, count: 1 }),
        closed: false, createdAt: `${today}T09:00:00Z`,
      }] } } } });
    }
    return JSON.stringify({ data: { updateDiscussion: { discussion: { url: "https://github.com/o/r/discussions/9" } } } });
  };
  const result = publishReport(report, today, run);
  assert.equal(result.url, "https://github.com/o/r/discussions/9");

  const empty = (args: string[]) => {
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (query.includes("discussionCategories")) return repoResponse;
    if (query.includes("discussions(first")) return JSON.stringify({ data: { repository: { discussions: { nodes: [] } } } });
    return JSON.stringify({ data: { createDiscussion: { discussion: { url: "https://github.com/o/r/discussions/10" } } } });
  };
  assert.equal(publishReport(report, today, empty).url, "https://github.com/o/r/discussions/10");
});

test("a consumer HEAD never enters the runtime revision", () => {
  const consumer = mkdtempSync(join(tmpdir(), "mordecai-consumer-"));
  const runtime = join(consumer, ".factory-runtime");
  mkdirSync(join(runtime, "scripts/factory"), { recursive: true });
  copyFileSync(join(process.cwd(), "scripts/factory/upstream-report.ts"),
    join(runtime, "scripts/factory/upstream-report.ts"));

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  for (const repo of [runtime, consumer]) {
    git(repo, "init", "-q");
    writeFileSync(join(repo, "marker"), "x\n");
    git(repo, "add", "marker");
    git(repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init");
  }
  const consumerFirst = git(consumer, "rev-parse", "HEAD");
  const runtimeSha = git(runtime, "rev-parse", "HEAD");
  mkdirSync(join(consumer, "scripts"), { recursive: true });
  symlinkSync("../.factory-runtime/scripts/factory", join(consumer, "scripts/factory"));

  const read = () => JSON.parse(execFileSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", "--input-type=module", "-e",
    'import { runtimeRevision } from "./scripts/factory/upstream-report.ts"; console.log(JSON.stringify(runtimeRevision()));',
  ], { cwd: consumer, encoding: "utf8" }));

  assert.equal(read().sha, runtimeSha);
  writeFileSync(join(consumer, "marker"), "y\n");
  git(consumer, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qam", "consumer moves");
  assert.notEqual(git(consumer, "rev-parse", "HEAD"), consumerFirst);
  assert.equal(read().sha, runtimeSha);
  assert.notEqual(read().sha, git(consumer, "rev-parse", "HEAD"));
});


const FAKE_GH = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const query = args.find((arg) => arg.startsWith("query=")) ?? "";
appendFileSync(process.env.GH_CALLS, args.join(" ") + "\\n");
if (args[0] === "api" && args[1] === "graphql") {
  if (query.includes("discussionCategories")) {
    console.log(JSON.stringify({ data: { repository: { id: "R_1", hasDiscussionsEnabled: true,
      discussionCategories: { nodes: [{ id: "C_1", name: "Factory feedback" }] } } } }));
  } else if (query.includes("discussions(first")) {
    console.log(JSON.stringify({ data: { repository: { discussions: { nodes: [] } } } }));
  } else {
    console.log(JSON.stringify({ data: { createDiscussion: { discussion: {
      url: "https://github.invalid/discussions/1" } } } }));
  }
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") { console.log("https://github.invalid/pr/33"); process.exit(0); }
if (args[0] === "pr" && args[1] === "edit") process.exit(1);
process.exit(0);
`;

/** Run the real deliver.ts with the flag on, a fake gh and a chosen handoff. */
function deliverFixture(files: Record<string, string>, withBundle = false) {
  const temp = mkdtempSync(join(tmpdir(), "mordecai-feedback-delivery-"));
  const bin = join(temp, "bin");
  const handoff = join(temp, "handoff");
  const calls = join(temp, "calls.log");
  mkdirSync(bin);
  mkdirSync(handoff);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const bare = join(temp, "origin.git");
  const candidate = join(temp, "candidate");
  const trusted = join(temp, "trusted");
  git(temp, "init", "--bare", "--initial-branch=main", bare);
  git(temp, "clone", bare, candidate);
  git(candidate, "config", "user.name", "Fixture");
  git(candidate, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(candidate, "README.md"), "# Fixture\n");
  git(candidate, "add", "README.md");
  git(candidate, "commit", "-m", "Init");
  const base = git(candidate, "rev-parse", "HEAD");
  git(candidate, "push", "origin", "main");
  git(temp, "clone", bare, trusted);
  writeFileSync(join(trusted, "factory.yaml"), "owner: fixture\nfeedback:\n  reportFactoryDefects: true\n");

  if (withBundle) {
    const branch = "factory/21-fixture";
    git(candidate, "switch", "-c", branch);
    writeFileSync(join(candidate, "README.md"), "# Updated\n");
    git(candidate, "commit", "-am", "Implement");
    git(candidate, "bundle", "create", join(handoff, "change.bundle"), `${base}..${branch}`);
  }
  for (const [file, value] of Object.entries(files)) writeFileSync(join(handoff, file), value);

  const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/factory/deliver.ts")], {
    cwd: trusted, encoding: "utf8", env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_CALLS: calls,
      GITHUB_REPOSITORY: "fixture/factory", ISSUE: "21", HANDOFF_DIR: handoff, GH_TOKEN: "",
    },
  });
  const log = () => { try { return readFileSync(calls, "utf8"); } catch { return ""; } };
  return { result, log };
}

test("an owner-decision block posts the notice and files no report", () => {
  const { result, log } = deliverFixture({
    status: "blocked", "agent-outcome": "success",
    "owner-question.json": JSON.stringify({ question: "Which adapter?", recommendation: "The first" }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(log(), /issue comment 21 /);
  assert.match(log(), /issue edit 21 .*factory:blocked/s);
  assert.doesNotMatch(log(), /api graphql/);
});

test("a cancelled agent files no report", () => {
  const { result, log } = deliverFixture({ status: "blocked", "agent-outcome": "cancelled" });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(log(), /api graphql/);
});

test("a failed PR label reports delivery-failed when the flag is on", () => {
  const { result, log } = deliverFixture({
    status: "review", branch: "factory/21-fixture", "pr-body.md": "Closes #21",
  }, true);
  assert.equal(result.status, 1, result.stderr);
  assert.match(log(), /api graphql/);
  assert.match(log(), /issue comment 21 .*Factory feedback: https:\/\/github\.invalid\/discussions\/1/s);
});
