import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildCohortReport, renderCohortReport, type CohortIssueInput, type HandoffEvidence } from "../scripts/factory/delivery-cohort.ts";

const day0 = Date.parse("2026-12-01T00:00:00Z");
const iso = (hoursAfterDay0: number) => new Date(day0 + hoursAfterDay0 * 3_600_000).toISOString();
const head = (n: number) => String(n).repeat(40);

const timely = (issue: number, authorizedHour: number, opts: Partial<HandoffEvidence> = {}): HandoffEvidence => ({
  prNumber: 1000 + issue,
  headRefOid: head(issue % 10 || 1),
  currentHeadRefOid: head(issue % 10 || 1),
  isDraft: false,
  acceptanceEvidence: true,
  validationPassed: true,
  reviewPassed: true,
  evidenceAt: iso(authorizedHour + 2),
  humanRescue: false,
  ...opts,
});
const issueAt = (issue: number, authorizedHour: number, extra: Partial<CohortIssueInput> = {}): CohortIssueInput => ({
  issue,
  firstAuthorizedAt: iso(authorizedHour),
  handoffs: [timely(issue, authorizedHour)],
  ...extra,
});

test("fixed 20-issue cohort: 18 timely clean handoffs passes, 17 fails", () => {
  const passIssues: CohortIssueInput[] = [];
  for (let i = 1; i <= 18; i++) passIssues.push(issueAt(i, i));
  passIssues.push(issueAt(19, 19, { handoffs: [timely(19, 19, { evidenceAt: iso(19 + 30) })] })); // late
  passIssues.push(issueAt(20, 20, { handoffs: [], withdrawn: true }));
  const pass = buildCohortReport(passIssues, { asOf: iso(24 * 10) });
  assert.equal(pass.enrolled, 20);
  assert.equal(pass.timelyClean, 18);
  assert.equal(pass.thresholdPasses, true);
  assert.equal(pass.counts["delivered-late"], 1);
  assert.equal(pass.counts.failed, 1);
  assert.match(renderCohortReport(pass), /threshold 18: PASS/);

  const failIssues = passIssues.slice(0, 17);
  failIssues.push(issueAt(18, 18, { handoffs: [] })); // no PR, window long past
  failIssues.push(issueAt(19, 19, { handoffs: [timely(19, 19, { evidenceAt: iso(19 + 30) })] }));
  failIssues.push(issueAt(20, 20, { handoffs: [], withdrawn: true }));
  const fail = buildCohortReport(failIssues, { asOf: iso(24 * 10) });
  assert.equal(fail.timelyClean, 17);
  assert.equal(fail.thresholdPasses, false);
  assert.equal(fail.counts.overdue, 1);
});

test("pending inside the window cannot pass yet; percentiles suppressed on tiny samples", () => {
  const r = buildCohortReport(
    [issueAt(1, 0), issueAt(2, 1, { handoffs: [] })],
    { asOf: iso(3) },
  );
  assert.equal(r.issues[1].outcome, "pending");
  assert.equal(r.thresholdPasses, null);
  assert.equal(r.handoffHours.samples, 1);
  assert.equal(r.handoffHours.p50, null);
  assert.match(r.notes.join(";"), /percentiles suppressed/);
});

test("a newer head invalidates earlier evidence; rescue and missing evidence never count clean", () => {
  const reworked = buildCohortReport([issueAt(1, 0, {
    handoffs: [
      timely(1, 0, { headRefOid: head(1), currentHeadRefOid: head(2) }),
      timely(1, 0, { headRefOid: head(2), currentHeadRefOid: head(2), prNumber: 2001 }),
    ],
    mergedAt: iso(5),
    ownerDecisionAt: iso(4),
  })], { asOf: iso(30) });
  assert.equal(reworked.issues[0].outcome, "delivered-timely");
  assert.equal(reworked.issues[0].rework, true);
  assert.equal(reworked.issues[0].prNumber, 2001);
  assert.equal(reworked.issues[0].ownerWaitHours, 2);
  assert.equal(reworked.issues[0].mergeAfterHandoffHours, 3);

  const rescued = buildCohortReport([issueAt(2, 0, {
    handoffs: [timely(2, 0, { humanRescue: true })],
  })], { asOf: iso(30) });
  assert.equal(rescued.issues[0].outcome, "delivered-with-rescue");
  assert.equal(rescued.timelyClean, 0);

  const unverified = buildCohortReport([issueAt(3, 0, {
    handoffs: [timely(3, 0, { reviewPassed: null })],
  })], { asOf: iso(30) });
  assert.equal(unverified.issues[0].outcome, "unknown");

  const draft = buildCohortReport([issueAt(4, 0, {
    handoffs: [timely(4, 0, { isDraft: true })],
  })], { asOf: iso(30) });
  assert.equal(draft.issues[0].outcome, "overdue");
});

test("exclusions are published, duplicates keep the earliest clock, relabels do not reset it", () => {
  const record = {
    version: 1, repository: "o/r", issue: 9, owner: "Cabeda",
    firstAuthorizedAt: iso(0),
    episodes: [],
    unattachedDecisions: [], unattachedAttempts: [], unattachedLinkedPrs: [], incomplete: [],
  };
  const r = buildCohortReport([
    issueAt(9, 10, { record: record as never }),
    { issue: 9, firstAuthorizedAt: iso(0), handoffs: [timely(9, 0)] },
    issueAt(10, 1, { eligible: false, exclusionReason: "high-risk lane" }),
    { issue: 11, handoffs: [] },
  ], { asOf: iso(30) });
  assert.equal(r.issues.length, 1);
  assert.equal(r.issues[0].authorizedAt, iso(0));
  assert.equal(r.issues[0].outcome, "delivered-timely");
  assert.deepEqual(r.exclusions, [
    { issue: 10, reason: "high-risk lane" },
    { issue: 11, reason: "no owner-authorized readiness time; cannot enroll" },
  ]);
});

test("cohort is the first 20 in intake order, not the fastest 20", () => {
  const many: CohortIssueInput[] = [];
  for (let i = 1; i <= 25; i++) many.push(issueAt(i, i, { handoffs: [] }));
  const r = buildCohortReport(many, { asOf: iso(24 * 10) });
  assert.equal(r.enrolled, 20);
  assert.equal(r.beyondCohort, 5);
  assert.deepEqual(r.issues.map((i) => i.issue), Array.from({ length: 20 }, (_, k) => k + 1));
});

test("omitted or null draft/rescue/acceptance evidence is unknown, never a clean pass", () => {
  const incompleteCases: Array<Partial<HandoffEvidence>> = [
    { isDraft: undefined }, { isDraft: null },
    { humanRescue: undefined }, { humanRescue: null },
    { acceptanceEvidence: undefined }, { acceptanceEvidence: null },
    { validationPassed: undefined }, { reviewPassed: undefined },
    { evidenceAt: undefined }, { evidenceAt: null },
  ];
  for (const patch of incompleteCases) {
    const r = buildCohortReport([issueAt(1, 0, { handoffs: [timely(1, 0, patch)] })], { asOf: iso(30) });
    assert.equal(r.issues[0].outcome, "unknown", JSON.stringify(patch));
    assert.equal(r.timelyClean, 0);
  }
});

test("complete late handoff survives an unrelated incomplete attempt; withdrawn beats incomplete record", () => {
  const latePlusUnknown = buildCohortReport([issueAt(1, 0, {
    handoffs: [
      timely(1, 0, { evidenceAt: iso(30) }),
      timely(1, 0, { prNumber: 7777, reviewPassed: null }),
    ],
  })], { asOf: iso(40) });
  assert.equal(latePlusUnknown.issues[0].outcome, "delivered-late");
  assert.equal(latePlusUnknown.issues[0].evidenceReadyAt, iso(30));

  const incompleteRecord = {
    version: 1, repository: "o/r", issue: 2, owner: "Cabeda", firstAuthorizedAt: iso(0),
    episodes: [], unattachedDecisions: [], unattachedAttempts: [], unattachedLinkedPrs: [],
    incomplete: ["timeline incomplete"],
  };
  const withdrawn = buildCohortReport([issueAt(2, 0, {
    record: incompleteRecord as never, handoffs: [], withdrawn: true,
  })], { asOf: iso(5) });
  assert.equal(withdrawn.issues[0].outcome, "failed");
  assert.match(withdrawn.issues[0].reasons.join(";"), /withdrawn/);
});

test("duplicates merge: earliest clock retained without losing a later handoff, order-independent", () => {
  const dupes: CohortIssueInput[] = [
    { issue: 5, firstAuthorizedAt: iso(0), handoffs: [] },
    issueAt(5, 10),
  ];
  for (const order of [dupes, [...dupes].reverse()]) {
    const r = buildCohortReport(order, { asOf: iso(30) });
    assert.equal(r.issues.length, 1);
    assert.equal(r.issues[0].authorizedAt, iso(0));
    assert.equal(r.issues[0].outcome, "delivered-timely");
  }
  const conflict = buildCohortReport([
    issueAt(6, 0, { withdrawn: true, handoffs: [] }),
    issueAt(6, 1, { withdrawn: false, handoffs: [] }),
  ], { asOf: iso(30) });
  assert.equal(conflict.issues[0].outcome, "unknown");
  assert.match(conflict.issues[0].reasons.join(";"), /conflict on withdrawn/);
});

test("contradictory duplicate handoffs and unknown current head never pass", () => {
  const rescueConflict = buildCohortReport([
    issueAt(1, 0),
    issueAt(1, 0, { handoffs: [timely(1, 0, { humanRescue: true })] }),
  ], { asOf: iso(30) });
  assert.equal(rescueConflict.issues[0].outcome, "unknown");
  assert.equal(rescueConflict.timelyClean, 0);
  assert.match(rescueConflict.issues[0].reasons.join(";"), /conflict on evidence\/rescue\/draft/);

  const reviewConflict = buildCohortReport([
    issueAt(2, 0),
    issueAt(2, 0, { handoffs: [timely(2, 0, { reviewPassed: null })] }),
  ], { asOf: iso(30) });
  assert.equal(reviewConflict.issues[0].outcome, "unknown");
  assert.equal(reviewConflict.timelyClean, 0);

  for (const patch of [{ currentHeadRefOid: undefined }, { currentHeadRefOid: "" }, { headRefOid: "" }]) {
    const r = buildCohortReport([issueAt(3, 0, { handoffs: [timely(3, 0, patch)] })], { asOf: iso(30) });
    assert.equal(r.issues[0].outcome, "unknown", JSON.stringify(patch));
    assert.equal(r.timelyClean, 0);
  }
});

test("records[] enrolls with its clock and cannot be beaten by a later duplicate clock", () => {
  const rec = (issue: number, at: string) => ({
    version: 1, repository: "o/r", issue, owner: "Cabeda", firstAuthorizedAt: at,
    episodes: [], unattachedDecisions: [], unattachedAttempts: [], unattachedLinkedPrs: [], incomplete: [],
  });
  const only = buildCohortReport([
    { issue: 1, records: [rec(1, iso(0)) as never], handoffs: [timely(1, 0)] },
  ], { asOf: iso(30) });
  assert.equal(only.issues[0].outcome, "delivered-timely");

  const dup = buildCohortReport([
    { issue: 2, records: [rec(2, iso(0)) as never], handoffs: [] },
    issueAt(2, 10, { handoffs: [timely(2, 10, { evidenceAt: iso(26) })] }),
  ], { asOf: iso(40) });
  assert.equal(dup.issues[0].authorizedAt, iso(0));
  assert.equal(dup.issues[0].outcome, "delivered-late");
});

test("copies differing only in current head (or instant format) conflict in either order", () => {
  const moved = timely(1, 0, { currentHeadRefOid: head(9) });
  for (const order of [[timely(1, 0), moved], [moved, timely(1, 0)]]) {
    const r = buildCohortReport([
      issueAt(1, 0, { handoffs: [order[0]] }),
      issueAt(1, 0, { handoffs: [order[1]] }),
    ], { asOf: iso(30) });
    assert.equal(r.issues[0].outcome, "unknown");
    assert.equal(r.timelyClean, 0);
  }
  const omitted = timely(2, 0, { currentHeadRefOid: undefined });
  for (const order of [[timely(2, 0), omitted], [omitted, timely(2, 0)]]) {
    const r = buildCohortReport([
      issueAt(2, 0, { handoffs: [order[0]] }),
      issueAt(2, 0, { handoffs: [order[1]] }),
    ], { asOf: iso(30) });
    assert.equal(r.issues[0].outcome, "unknown");
    assert.equal(r.timelyClean, 0);
  }
  // Same instant, different string format, contradictory rescue flag.
  const fmtA = timely(3, 0, { evidenceAt: "2026-12-01T02:00:00Z" });
  const fmtB = timely(3, 0, { evidenceAt: "2026-12-01T02:00:00.000Z", humanRescue: true });
  const fmt = buildCohortReport([
    issueAt(3, 0, { handoffs: [fmtA] }),
    issueAt(3, 0, { handoffs: [fmtB] }),
  ], { asOf: iso(30) });
  assert.equal(fmt.issues[0].outcome, "unknown");
  assert.equal(fmt.timelyClean, 0);
});

test("CLI --input renders the cohort report offline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-cohort-"));
  try {
    const file = path.join(root, "input.json");
    writeFileSync(file, JSON.stringify({ asOf: iso(30), issues: [issueAt(1, 0)] }));
    const script = new URL("../scripts/factory/delivery-cohort.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--input", file, "--markdown"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /delivered-timely/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
