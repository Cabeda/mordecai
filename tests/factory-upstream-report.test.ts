import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../scripts/factory/config.mjs";
import { feedbackProblems, setupProblems } from "../scripts/factory/doctor.mjs";
import { githubWorkflow } from "../scripts/factory/sync/generate.mjs";
import {
  buildReport, CATEGORY, decideReport, publishReport, reportBody, reportDefect,
  reportedCount, reportedFingerprint, reportTitle, upstreamFeedbackEnabled,
  type ExistingDiscussion,
} from "../scripts/factory/upstream-report.ts";

process.env.GITHUB_REPOSITORY ??= "o/r";

const facts = { run: "https://github.com/o/r/actions/runs/1", workflow: "factory-issue", step: "deliver" };

function discussion(overrides: Partial<ExistingDiscussion> = {}): ExistingDiscussion {
  return { id: "D_1", number: 7, title: "", body: "", closed: false, createdAt: "2026-12-11T08:00:00Z", ...overrides };
}

test("the payload carries exactly the allowlisted fields", () => {
  const report = buildReport("delivery-failed", facts);
  assert.ok(report);
  assert.deepEqual(Object.keys(report).sort(),
    ["count", "fingerprint", "kind", "observed", "point"]);
  assert.deepEqual(Object.keys(report.observed).sort(), ["run", "step", "workflow"]);
  assert.equal(report.point.path, "scripts/factory/deliver.ts");
  assert.equal(report.count, 1);
});

test("a defect is one fingerprint, whatever the consumer or run", () => {
  const first = buildReport("delivery-failed", facts)!;
  const same = buildReport("delivery-failed", { ...facts, run: "https://elsewhere" })!;
  assert.equal(first.fingerprint, same.fingerprint);
  assert.equal(first.fingerprint, "delivery-failed:scripts/factory/deliver.ts");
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
  const update = decideReport(report, [open]);
  assert.equal(update.action, "update");
  assert.equal(update.action === "update" && update.report.count, 3);

  // A human's Discussion with our title but no fingerprint is never matched.
  const human = discussion({ title: reportTitle(report) });
  assert.equal(decideReport(report, [human]).action, "create");
});

test("a closed thread is a human no for the defect", () => {
  const report = buildReport("delivery-failed", facts)!;
  const closed = discussion({ title: reportTitle(report), body: reportBody(report), closed: true });
  assert.equal(decideReport(report, [closed]).action, "skip");
  // A human thread that merely quotes our title is not the defect's thread.
  const quoted = discussion({ title: reportTitle(report), body: "I saw this once" });
  assert.equal(decideReport(report, [quoted]).action, "create");
});

test("the flag is modules.delivery.reportFactoryDefects: off by default, on only for the boolean true", () => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-feedback-"));
  const path = join(dir, "factory.yaml");
  writeFileSync(path, "version: 1\nmodules:\n  delivery: {}\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), false);
  writeFileSync(path, "version: 1\nmodules:\n  delivery:\n    reportFactoryDefects: true\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), true);
  // Delivery off: the flag has nothing to report on.
  writeFileSync(path, "version: 1\nmodules:\n  review: {}\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), false);
  // Any other value is a validation error like every other key.
  writeFileSync(path, "version: 1\nmodules:\n  delivery:\n    reportFactoryDefects: yes-please\n");
  assert.throws(() => loadConfig(path), /modules\.delivery\.reportFactoryDefects: expected true or false/);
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
    modules: { delivery: { enabled: true } },
  };
  assert.match(setupProblems(config, rules, 123).join("\n"), /discussions: write/);
  const granted = { ...config, roles: { ...config.roles, implementer: { permissions: { discussions: "write" } } } };
  assert.doesNotMatch(setupProblems(granted, rules, 123).join("\n"), /discussions: write/);
  // A split-identity consumer: only the reviewer leg holds the reviewer App id.
  assert.match(setupProblems(granted, rules, 999, "reviewer").join("\n"), /Factory Review/);
  assert.doesNotMatch(setupProblems(granted, rules, 999, "implementer").join("\n"), /Factory Review/);
});

test("doctor fails when the installation cannot write Discussions and warns on repository setup", () => {
  const config = { feedback: { reportFactoryDefects: true } };
  const ready = { discussions: "write" };
  const repository = { hasDiscussionsEnabled: true, discussionCategories: { nodes: [{ name: CATEGORY }] } };

  assert.match(feedbackProblems(config, {}, repository).problems.join("\n"), /installation discussions: write/);
  assert.deepEqual(feedbackProblems(config, ready, repository).problems, []);
  // Unreadable is a failure, never a green check.
  assert.match(feedbackProblems(config, null, repository).problems.join("\n"), /Could not read the App installation/);
  assert.match(feedbackProblems(config, ready, null).problems.join("\n"), /Could not read the repository Discussions/);
  assert.match(feedbackProblems(config, ready, { hasDiscussionsEnabled: false }).warnings.join("\n"), /disabled/);
  assert.match(feedbackProblems(config, ready,
    { hasDiscussionsEnabled: true, discussionCategories: { nodes: [] } }).warnings.join("\n"), /category/);
  // Off means no checks and no noise.
  assert.deepEqual(feedbackProblems({}, {}, null), { problems: [], warnings: [] });
});

test("doctor's main path fails when the installation is unreadable or lacks the grant", () => {
  const temp = mkdtempSync(join(tmpdir(), "mordecai-doctor-"));
  const bin = join(temp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const args = process.argv.slice(2).filter((arg) => arg !== "api");
const fixture = JSON.parse(readFileSync(process.env.GH_FIXTURE, "utf8"));
if (args.some((arg) => arg.includes("/rules/branches/"))) console.log(JSON.stringify(fixture.rules));
else if (args.includes("--paginate") || args.some((arg) => arg.endsWith("/labels"))) {
  console.log(JSON.stringify([fixture.labels.map((name) => ({ name }))]));
}
else if (args.includes("installation")) console.log(JSON.stringify(fixture.installation));
else if (args.includes("graphql")) console.log(JSON.stringify({ data: { repository: fixture.repository } }));
else process.exit(1);
`);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(temp, "factory.yaml"), [
    "version: 1",
    "modules:",
    "  delivery:",
    "    limits:",
    "      concurrentChanges: 1",
    "    reportFactoryDefects: true",
    "overrides:",
    "  roles:",
    "    implementer:",
    "      permissions:",
    "        discussions: write",
    "",
  ].join("\n"));
  // The doctor also checks the generated workflow against factory.yaml.
  mkdirSync(join(temp, ".github/workflows"), { recursive: true });
  writeFileSync(join(temp, ".github/workflows/mordecai.yml"),
    githubWorkflow(loadConfig(join(temp, "factory.yaml"), {}).modules, { sha: "a".repeat(40) }));

  const rules = [
    { type: "pull_request", parameters: { required_approving_review_count: 0 } },
    { type: "update" },
    { type: "required_status_checks", parameters: { required_status_checks: [
      { context: "CI", integration_id: 15368 },
      { context: "Factory Review", integration_id: 123 },
    ] } },
  ];
  const labels = ["ready-for-agent", "factory:review", "factory:blocked", "needs-human"];
  const repository = { hasDiscussionsEnabled: true, discussionCategories: { nodes: [{ name: CATEGORY }] } };
  const run = (fixture: unknown, doctorRole = "implementer") => {
    const file = join(temp, "fixture.json");
    writeFileSync(file, JSON.stringify(fixture));
    return spawnSync(process.execPath, [join(process.cwd(), "scripts/factory/doctor.mjs")], {
      cwd: temp, encoding: "utf8", env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_FIXTURE: file,
        GITHUB_REPOSITORY: "fixture/factory", DEFAULT_BRANCH: "main", REVIEWER_APP_ID: "123",
        FACTORY_REVIEW_KEY: "x".repeat(32), FACTORY_DOCTOR_ROLE: doctorRole,
      },
    });
  };

  const missingGrant = run({ rules, labels, installation: { permissions: {} }, repository });
  assert.equal(missingGrant.status, 1);
  assert.match(missingGrant.stderr, /installation discussions: write/);
  assert.doesNotMatch(missingGrant.stdout, /are configured/);

  const unreadable = run({ rules, labels, installation: { permissions: { discussions: "write" } }, repository: null });
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.stderr, /Could not read the repository Discussions/);

  const ok = run({ rules, labels, installation: { permissions: { discussions: "write" } }, repository });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /are configured/);

  // Split identities: Factory Review is bound to the reviewer App, so the
  // implementer leg must not compare it to its own id, and the reviewer leg
  // must still reject a wrong source.
  const split = rules.map((rule) => rule.type === "required_status_checks"
    ? { ...rule, parameters: { required_status_checks: [
        { context: "CI", integration_id: 15368 },
        { context: "Factory Review", integration_id: 999 },
      ] } }
    : rule);
  const splitFixture = { rules: split, labels, installation: { permissions: { discussions: "write" } }, repository };
  assert.equal(run(splitFixture, "implementer").status, 0);
  assert.equal(run(splitFixture, "reviewer").status, 1);
});

test("reporting is inert when the flag is off and never throws when it fails", () => {
  let calls = 0;
  const run = (args: string[]) => { calls += 1; return JSON.stringify({ data: {} }); };
  assert.deepEqual(reportDefect("delivery-failed", { enabled: false, facts, run }), {});
  assert.equal(calls, 0);

  const disabled = reportDefect("delivery-failed", { enabled: true, facts, run });
  assert.match(disabled.warning ?? "", /Discussions are disabled/);

  const broken = reportDefect("delivery-failed", {
    enabled: true, facts, run: () => { throw new Error("gh: permission denied"); },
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
        closed: false, createdAt: "2026-12-11T09:00:00Z",
      }] } } } });
    }
    return JSON.stringify({ data: { updateDiscussion: { discussion: { url: "https://github.com/o/r/discussions/9" } } } });
  };
  const result = publishReport(report, run);
  assert.equal(result.url, "https://github.com/o/r/discussions/9");

  const empty = (args: string[]) => {
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (query.includes("discussionCategories")) return repoResponse;
    if (query.includes("discussions(first")) return JSON.stringify({ data: { repository: { discussions: { nodes: [] } } } });
    return JSON.stringify({ data: { createDiscussion: { discussion: { url: "https://github.com/o/r/discussions/10" } } } });
  };
  assert.equal(publishReport(report, empty).url, "https://github.com/o/r/discussions/10");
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
  writeFileSync(join(trusted, "factory.yaml"), "version: 1\nowner: fixture\nmodules:\n  delivery:\n    reportFactoryDefects: true\n");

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
