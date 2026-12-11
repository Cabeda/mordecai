import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../scripts/factory/config.mjs";
import { runtimeDefect } from "../scripts/factory/deliver.ts";
import { setupProblems } from "../scripts/factory/doctor.mjs";
import {
  buildReport, CATEGORY, decideReport, MAX_PER_DAY, publishReport, reportBody, reportDefect,
  reportedCount, reportedFingerprint, reportTitle, runtimeRevision, upstreamFeedbackEnabled,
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
  const first = buildReport("no-deliverable", facts)!;
  const same = buildReport("no-deliverable", { ...facts, run: "https://elsewhere" })!;
  const next = buildReport("no-deliverable", { ...facts, sha: otherSha })!;
  assert.equal(first.fingerprint, same.fingerprint);
  assert.notEqual(first.fingerprint, next.fingerprint);
  assert.notEqual(first.fingerprint, buildReport("delivery-failed", facts)!.fingerprint);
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

test("the daily cap holds and resets", () => {
  const report = buildReport("delivery-failed", facts)!;
  const full = Array.from({ length: MAX_PER_DAY }, (_, index) =>
    discussion({ number: 100 + index, title: `[factory] draft-${index}` }));
  assert.equal(decideReport(report, full, today).action, "skip");
  assert.equal(decideReport(report, full, "2026-12-10").action, "create");
});

test("only a technical block is a runtime defect", () => {
  assert.equal(runtimeDefect("technical", "no-deliverable"), "no-deliverable");
  assert.equal(runtimeDefect("decision", "no-deliverable"), null);
  assert.equal(runtimeDefect("unknown", "no-deliverable"), null);
  assert.equal(runtimeDefect("decision", "delivery-failed"), "delivery-failed");
  assert.equal(runtimeDefect("technical", undefined), null);
});

test("the flag is a committed boolean and absent means off", () => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-feedback-"));
  const path = join(dir, "factory.yaml");
  writeFileSync(path, "identity: master\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), false);
  writeFileSync(path, "feedback:\n  reportFactoryDefects: true\n");
  assert.equal(upstreamFeedbackEnabled(loadConfig(path)), true);
  writeFileSync(path, "feedback:\n  reportFactoryDefects: yes-please\n");
  assert.throws(() => loadConfig(path), /reportFactoryDefects/);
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
  const report = buildReport("no-deliverable", facts)!;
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

test("the runtime revision is read from the runtime checkout, not the consumer", () => {
  const runtime = mkdtempSync(join(tmpdir(), "mordecai-runtime-"));
  const g = (...args: string[]) => execFileSync("git", ["-C", runtime, ...args], { encoding: "utf8" });
  g("init", "-q");
  writeFileSync(join(runtime, "marker"), "runtime\n");
  g("add", ".");
  g("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "runtime");
  const sha = g("rev-parse", "HEAD").trim();

  const revision = runtimeRevision(runtime);
  assert.equal(revision.sha, sha);
  assert.match(revision.ref, /^[a-f0-9]{7,}$/);
  // The default root is this module's own checkout, never the process cwd.
  assert.match(runtimeRevision().sha, /^[a-f0-9]{40}$/);
});
