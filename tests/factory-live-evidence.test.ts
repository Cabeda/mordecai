import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildLiveReport, decisionsFromRuns, renderLiveReport, type AssembledIssue,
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
