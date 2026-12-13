import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildLiveReport, decisionsFromRuns, fetchAssembledIssue, handoffFromPr, renderLiveReport,
  type AssembledIssue, type PrEvidenceRaw,
} from "../scripts/factory/live-evidence.ts";

const T0 = "2026-12-01T00:00:00Z";
const at = (h: number) => new Date(Date.parse(T0) + h * 3_600_000).toISOString();
const labeled = (h: number) => [{ event: "labeled" as const, label: "ready-for-agent", actor: "Cabeda", at: at(h) }];
const assembled = (issue: number, over: Partial<AssembledIssue> = {}): AssembledIssue => ({
  input: {
    repository: "o/r", issue, owner: "Cabeda", timeline: labeled(0),
    attempts: [{ runId: "1", attempt: "1", at: at(1) }],
  },
  runs: [{
    id: "1", createdAt: at(0.5),
    jobs: [
      { name: "admit", conclusion: "success" },
      { name: "factory", conclusion: "success", startedAt: at(1) },
    ],
  }],
  prs: [],
  labels: ["ready-for-agent"],
  ...over,
});

test("decisionsFromRuns: worked runs admitted, skipped factory jobs defer without attempt credit", () => {
  const decisions = decisionsFromRuns([
    { id: "1", createdAt: at(1), jobs: [{ name: "factory", conclusion: "success", startedAt: at(2) }] },
    { id: "2", createdAt: at(3), jobs: [{ name: "factory", conclusion: "skipped" }] },
    { id: "3", createdAt: at(4), jobs: [{ name: "factory", conclusion: "success", startedAt: at(5) }] },
  ], [{ runId: "1", attempt: "1" }, { runId: "2", attempt: "1" }]);
  assert.equal(decisions.length, 2);
  assert.equal(decisions[0].admitted, true);
  assert.equal(decisions[0].workStartedAt, at(2));
  assert.equal(decisions[1].workJob, "skipped");
});

test("assembled report: timely delivery, pending, and blocked-overdue with next actions", () => {
  const delivered = assembled(1, {
    prs: [{
      number: 101, headRefOid: "a".repeat(40), currentHeadRefOid: "a".repeat(40), isDraft: false,
      body: "Closes #1",
      successfulChecks: ["CI", "Factory Review"], requiredChecks: ["CI", "Factory Review"],
      review: { verdict: "approve", signatureValid: true, coversHead: true },
      reviewKnown: true, evidenceAt: at(2), oneWay: false, mergedAt: at(3), humanRescue: false,
    }],
  });
  const pending = assembled(2, {
    input: { repository: "o/r", issue: 2, owner: "Cabeda", timeline: labeled(38), attempts: [] },
    runs: [],
  });
  const overdue = assembled(3, {
    input: { repository: "o/r", issue: 3, owner: "Cabeda", timeline: labeled(-30), attempts: [] },
    runs: [],
    labels: ["ready-for-agent", "factory:blocked"],
  });
  const report = buildLiveReport({
    repository: "o/r", owner: "Cabeda", pin: "abc123", asOf: at(40),
    issues: [delivered, pending, overdue], audit: null,
  });
  const byIssue = Object.fromEntries(report.issues.map((i) => [i.issue, i]));
  assert.equal(byIssue[1].outcome, "delivered-timely");
  assert.equal(byIssue[1].actor, "owner");
  assert.equal(byIssue[2].outcome, "pending");
  assert.equal(byIssue[2].actor, "factory");
  assert.match(byIssue[2].nextAction, /janitor wake/);
  assert.equal(byIssue[3].outcome, "overdue");
  assert.match(byIssue[3].nextAction, /technical recovery/);
  assert.equal(report.policy.runtimePin, "abc123");
  assert.equal(report.coverage.timelinesComplete, 3);
  assert.equal(report.landingAudit, null);
  assert.match(renderLiveReport(report), /timely clean 1/);
});

test("unknown rescue evidence cannot pass as clean (gh-mode honesty)", () => {
  const r = buildLiveReport({
    repository: "o/r", owner: "Cabeda", asOf: at(40), audit: null,
    issues: [assembled(1, {
      prs: [{
        number: 101, headRefOid: "a".repeat(40), currentHeadRefOid: "a".repeat(40), isDraft: false,
        body: "Closes #1", successfulChecks: ["CI"], requiredChecks: ["CI"],
        review: { verdict: "approve", signatureValid: true, coversHead: true },
        reviewKnown: true, evidenceAt: at(2), oneWay: false, mergedAt: at(3),
        // humanRescue omitted: gh reads cannot observe it
      }],
    })],
  });
  assert.equal(r.issues[0].outcome, "unknown");
  assert.equal(r.cohort.timelyClean, 0);
});

const prRaw = (over: Partial<PrEvidenceRaw> = {}): PrEvidenceRaw => ({
  number: 101, headRefOid: "a".repeat(40), currentHeadRefOid: "a".repeat(40), isDraft: false,
  body: "Closes #1", successfulChecks: ["CI", "Factory Review"], checksComplete: true,
  requiredChecks: ["CI", "Factory Review"],
  review: { verdict: "approve", signatureValid: true, coversHead: true },
  reviewKnown: true, evidenceAt: at(2), evidenceKnown: true, oneWay: false, ...over,
});

test("handoff evidence uses the canonical closing keyword and keeps tri-state review/checks", () => {
  assert.equal(handoffFromPr(1, prRaw({ body: "Fixed #1" })).acceptanceEvidence, true);
  assert.equal(handoffFromPr(1, prRaw({ body: "Resolves #1" })).acceptanceEvidence, true);
  assert.equal(handoffFromPr(1, prRaw({ body: "Closes#1" })).acceptanceEvidence, null);
  assert.equal(handoffFromPr(1, prRaw({ body: "Closes #2" })).acceptanceEvidence, false);
  assert.equal(handoffFromPr(1, prRaw({ body: "no keyword here" })).acceptanceEvidence, null);
  // Truncated checks and carried verdicts are unknown, never definite passes/failures.
  assert.equal(handoffFromPr(1, prRaw({ checksComplete: false })).validationPassed, null);
  assert.equal(handoffFromPr(1, prRaw({ review: { verdict: "approve", signatureValid: true, coversHead: null } })).reviewPassed, null);
  assert.equal(handoffFromPr(1, prRaw({ review: null })).reviewPassed, false);
});

test("assembler: evidence time is not merge time; truncation, carry-over, one-way from files", () => {
  const gh = (args: string[]) => {
    const joined = args.join(" ");
    if (joined.includes("/issues/1/events")) return [[{ event: "labeled", label: { name: "ready-for-agent" }, actor: { login: "Cabeda" }, created_at: at(0) }]];
    if (joined.includes("/issues/1/comments")) return [[{ body: "<!-- factory:issue-attempt:1:777:1 -->", created_at: at(1), user: { login: "github-actions" } }]];
    if (args[0] === "pr" && args[1] === "list") return [{ number: 101, headRefName: "factory/1-x", headRefOid: "a".repeat(40), createdAt: at(1) }];
    if (args[0] === "run" && args[1] === "list") return [{ databaseId: 777, createdAt: at(0.5) }];
    if (joined.includes("/actions/runs/777/jobs")) return { jobs: [{ name: "factory", conclusion: "success", started_at: at(1.2) }] };
    if (args[0] === "pr" && args[1] === "view") return {
      number: 101, headRefOid: "a".repeat(40), headRefName: "factory/1-x", isDraft: false,
      body: "Closes #1", mergedAt: at(40),
      reviews: [{ submittedAt: at(2), author: { login: "mordecai-factory" }, body: "" }],
      comments: [], files: [{ path: ".github/workflows/ci.yml" }],
      statusCheckRollup: [{ completedAt: at(2.5), conclusion: "SUCCESS" }],
    };
    if (joined.includes("/check-runs")) return { total_count: 500, check_runs: [{ name: "CI", conclusion: "success", completed_at: at(2.5) }] };
    if (joined.endsWith("/rulesets")) return [{ id: 1, enforcement: "active" }];
    if (joined.includes("/rulesets/1")) return { rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI" }] } }] };
    if (joined.includes("/events")) return [[]];
    if (joined.includes("/comments")) return [[]];
    if (args[0] === "pr" && args[1] === "list") return [];
    return [];
  };
  const assembled = fetchAssembledIssue("o/r", 1, "Cabeda", ["ready-for-agent"], gh);
  const pr = assembled.prs[0];
  // evidenceAt comes from review/check timestamps, never mergedAt.
  assert.equal(pr.mergedAt, at(40));
  assert.equal(pr.evidenceAt, at(2.5)); // latest evidence fact, still not merge time
  // Truncated check evidence stays incomplete → validation unknown.
  assert.equal(pr.checksComplete, false);
  assert.equal(handoffFromPr(1, pr).validationPassed, null);
  // One-way computed from the changed files.
  assert.equal(pr.oneWay, true);
});

test("assembler: failed PR/run reads are named unknown, rows cover issues beyond the cohort", () => {
  const gh = (args: string[]) => {
    const joined = args.join(" ");
    if (joined.includes("/issues/9/events")) return [[{ event: "labeled", label: { name: "ready-for-agent" }, actor: { login: "Cabeda" }, created_at: at(-40) }]];
    if (joined.includes("/issues/9/comments")) return [[]];
    if (args[0] === "pr" && args[1] === "list") throw new Error("gh down");
    if (args[0] === "run" && args[1] === "list") throw new Error("gh down");
    if (joined.endsWith("/rulesets")) return [];
    return [];
  };
  const assembled = fetchAssembledIssue("o/r", 9, "Cabeda", ["ready-for-agent"], gh);
  assert.equal(assembled.input.evidenceComplete, false); // pr/run reads failed: named unknown
  assert.equal(assembled.runsKnown, false);

  // 25 issues: rows exist for all, with true age (not 0) beyond the cohort.
  const many = Array.from({ length: 25 }, (_, i) => assembled2(i + 1, -40 * (i + 1)));
  const report = buildLiveReport({ repository: "o/r", owner: "Cabeda", asOf: at(0), issues: many, audit: null });
  assert.equal(report.issues.length, 25);
  // Rows are oldest-first: the oldest row is beyond any 20-issue cohort and
  // must still report its real age and state, never the default 0/unknown.
  assert.ok(report.issues[0].ageDays > 39);
  assert.notEqual(report.issues[0].outcome, "unknown");
});

function assembled2(issue: number, startHours: number): AssembledIssue {
  const t = new Date(Date.parse(T0) + startHours * 3_600_000).toISOString();
  return {
    input: { repository: "o/r", issue, owner: "Cabeda", timeline: [{ event: "labeled", label: "ready-for-agent", actor: "Cabeda", at: t }], attempts: [] },
    runs: [], prs: [], labels: ["ready-for-agent"],
  };
}

test("CLI --input renders the live report offline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "live-evidence-"));
  try {
    const file = path.join(root, "input.json");
    writeFileSync(file, JSON.stringify({
      repository: "o/r", owner: "Cabeda", pin: "deadbeef", asOf: at(40),
      issues: [assembled(2, { input: { repository: "o/r", issue: 2, owner: "Cabeda", timeline: labeled(38), attempts: [] }, runs: [] })],
      audit: null,
    }));
    const script = new URL("../scripts/factory/live-evidence.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--input", file, "--markdown"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Live delivery evidence/);
    assert.match(run.stdout, /pending/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
