import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  decideAdmission, liveLeaseAt, newestLease, pickReadyIssues, type AdmissionInput, type IssueRef,
} from "../scripts/factory/admission.ts";
import { computeBaseline } from "../scripts/factory/baseline.ts";
import { changesetFor, changesetMarker, parseChangeset } from "../scripts/factory/changeset.ts";
import {
  decideFactoryMerge, REQUIRED_CHECKS, signedMessage, signedVerifier, type FactoryFacts,
} from "../scripts/factory/automerge-eligibility.ts";
import { deliveryPlan, parseStatus } from "../scripts/factory/deliver.ts";
import { issueBudget } from "../scripts/factory/issue-attempt.ts";
import { currentRepair, type RepairState } from "../scripts/factory/repair-state.ts";

const now = "2026-01-03T12:00:00Z";
const first = { number: 21, createdAt: "2026-01-01T10:00:00Z", labels: ["ready-for-agent"] };
const second = { number: 22, createdAt: "2026-01-02T10:00:00Z", labels: ["ready-for-agent"] };
const admission: AdmissionInput = {
  candidate: 21, issues: [second, first], openChanges: [], maxInFlight: 1, activeHours: 2, now,
};
const change = { number: 33, updatedAt: now, labels: [], headRefName: "factory/21-mordecai", isDraft: false };

test("admission selects FIFO and a published change consumes the only slot", () => {
  assert.equal(decideAdmission(admission).run, true);
  assert.match(decideAdmission({ ...admission, candidate: 22 }).reason, /older issue/);
  assert.match(decideAdmission({ ...admission, openChanges: [change] }).reason, /already has Change/);
  assert.match(decideAdmission({ ...admission, candidate: 22, openChanges: [change] }).reason, /cap 1/);
  assert.equal(decideAdmission({
    ...admission, candidate: 22, openChanges: [{ ...change, labels: ["needs-human"] }],
  }).run, true);
  assert.equal(decideAdmission({ ...admission, candidate: 99, force: true }).run, false);
});

test("admission admits up to the cap by FIFO rank, and the picker matches", () => {
  const third = { number: 23, createdAt: "2026-01-03T10:00:00Z", labels: ["ready-for-agent"] };
  const fourth = { number: 24, createdAt: "2026-01-04T10:00:00Z", labels: ["ready-for-agent"] };
  const issues = [fourth, second, third, first];
  const base = { issues, openChanges: [], maxInFlight: 3, activeHours: 2, now };
  assert.equal(decideAdmission({ ...base, candidate: 22 }).run, true);
  assert.equal(decideAdmission({ ...base, candidate: 23 }).run, true);
  assert.match(decideAdmission({ ...base, candidate: 24 }).reason, /older issue #21 goes first \(rank 4, 3 free slot\(s\)\)/);
  assert.deepEqual(pickReadyIssues(base).map((i) => i.number), [21, 22, 23]);
  // One actionable Change consumes a slot: ranks 0-1 of the remaining queue run.
  assert.equal(decideAdmission({ ...base, candidate: 23, openChanges: [change] }).run, true);
  assert.match(decideAdmission({ ...base, candidate: 24, openChanges: [change] }).reason, /rank 3, 2 free slot\(s\)/);
  assert.deepEqual(pickReadyIssues({ ...base, openChanges: [change] }).map((i) => i.number), [22, 23]);
  // A full cap admits nothing, and a held Change frees its slot again.
  const full = { ...change, number: 34, headRefName: "factory/99-x" };
  const fuller = { ...change, number: 35, headRefName: "factory/98-x" };
  assert.deepEqual(pickReadyIssues({ ...base, openChanges: [change, full, fuller] }), []);
  assert.equal(decideAdmission({ ...base, candidate: 22, openChanges: [change, full, fuller] }).run, false);
  assert.equal(decideAdmission({
    ...base, candidate: 22, openChanges: [{ ...change, labels: ["needs-human"] }, full, fuller],
  }).run, true);
  // Force still skips rank, never the cap.
  assert.equal(decideAdmission({ ...base, candidate: 24, force: true }).run, true);
  assert.equal(decideAdmission({ ...base, candidate: 24, force: true, openChanges: [change, full, fuller] }).run, false);
});

test("a live lease consumes a slot and excludes its issue; expiry frees both", () => {
  const leased: IssueRef = { ...first, leaseAt: "2026-01-03T11:00:00Z", leaseRun: "777" };
  const issues = [second, leased];
  const base = { issues, openChanges: [], maxInFlight: 1, activeHours: 2, now };
  assert.equal(liveLeaseAt(leased, now), leased.leaseAt);
  assert.equal(liveLeaseAt({ ...leased, leaseAt: "2026-01-03T09:59:00Z" }, now), undefined);
  // Candidate itself leased: refused even under force (duplicate protection).
  assert.match(decideAdmission({ ...base, candidate: 21 }).reason, /leased by run 777/);
  assert.equal(decideAdmission({ ...base, candidate: 21, force: true }).run, false);
  // The lease eats the only slot; the picker offers nothing.
  assert.deepEqual(pickReadyIssues(base), []);
  // Cap 2: the unleased issue runs, the leased one is not re-offered.
  assert.deepEqual(pickReadyIssues({ ...base, maxInFlight: 2 }).map((i) => i.number), [22]);
  // Expired lease (crashed run): issue is ready again.
  const crashed: IssueRef = { ...first, leaseAt: "2026-01-03T09:00:00Z" };
  assert.deepEqual(pickReadyIssues({ ...base, issues: [second, crashed] }).map((i) => i.number), [21]);
  assert.deepEqual(newestLease([
    { body: "plain comment", createdAt: "2026-01-03T10:00:00Z" },
    { body: "<!-- factory:lease:1:2026-01-03T10:00:00Z -->\nfactory: claiming", createdAt: "2026-01-03T10:00:00Z" },
    { body: "<!-- factory:lease:2:2026-01-03T11:00:00Z -->", createdAt: "2026-01-03T11:00:00Z" },
  ]), { runId: "2", at: "2026-01-03T11:00:00Z" });
});

test("the risk lane runs one risk-labelled issue at a time", () => {
  const schema: IssueRef = { number: 31, createdAt: "2026-01-01T09:00:00Z", labels: ["ready-for-agent", "database"] };
  const schema2: IssueRef = { number: 32, createdAt: "2026-01-01T11:00:00Z", labels: ["ready-for-agent", "database"] };
  const plain: IssueRef = { number: 33, createdAt: "2026-01-01T12:00:00Z", labels: ["ready-for-agent"] };
  const base = {
    issues: [plain, schema2, schema], openChanges: [], maxInFlight: 3, activeHours: 2, now,
    riskLabels: ["database"],
  };
  assert.equal(decideAdmission({ ...base, candidate: 31 }).run, true);
  assert.match(decideAdmission({ ...base, candidate: 32 }).reason, /older risk issue #31 goes first/);
  // An actionable Change for #31 makes the lane busy for #32, not for #33.
  const schemaChange = { number: 40, updatedAt: now, labels: [], headRefName: "factory/31-schema", isDraft: false };
  assert.match(decideAdmission({ ...base, candidate: 32, openChanges: [schemaChange] }).reason, /risk lane busy/);
  assert.equal(decideAdmission({ ...base, candidate: 33, openChanges: [schemaChange] }).run, true);
  // Picker admits at most one risk issue, plus the plain one.
  assert.deepEqual(pickReadyIssues(base).map((i) => i.number), [31, 33]);
  assert.deepEqual(pickReadyIssues({ ...base, openChanges: [schemaChange] }).map((i) => i.number), [33]);
  // Force bypasses the lane (owner hand-dispatch), as it bypasses rank.
  assert.equal(decideAdmission({ ...base, candidate: 32, force: true, openChanges: [schemaChange] }).run, true);
});

test("changeset identity is stable per issue+base and revises with head", () => {
  const base = "a".repeat(40);
  const head1 = "b".repeat(40);
  const head2 = "c".repeat(40);
  assert.equal(changesetFor(21, base, head1).id, changesetFor(21, base, head2).id);
  assert.notEqual(changesetFor(21, base, head1).revision, changesetFor(21, base, head2).revision);
  assert.equal(parseChangeset(`body\n${changesetMarker(21, base, head1)}\n`), changesetFor(21, base, head1).revision);
  assert.equal(parseChangeset("no marker"), null);
});

test("baseline math: lead time, queue, blocked, CI, merge-queue capability", () => {
  const pr = (n: number, createdAt: string, mergedAt: string | null, headRefName: string, labels: string[] = []) => ({
    number: n, createdAt, mergedAt, closedAt: mergedAt, headRefName,
    state: mergedAt ? "MERGED" : "OPEN", isDraft: false, labels: labels.map((name) => ({ name })),
  });
  const b = computeBaseline({
    now: "2026-01-31T00:00:00Z", windowDays: 30, mergeQueue: false,
    prs: [
      pr(1, "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z", "factory/1-a"),
      pr(2, "2026-01-02T00:00:00Z", "2026-01-05T00:00:00Z", "factory/2-b"),
      pr(3, "2026-01-02T00:00:00Z", "2026-01-04T00:00:00Z", "feature/human"),
      pr(4, "2026-01-30T00:00:00Z", null, "factory/4-d", ["needs-human"]),
      pr(5, "2025-01-02T00:00:00Z", "2025-01-03T00:00:00Z", "factory/5-old"),
    ],
    readyIssues: [
      { number: 9, createdAt: "2026-01-11T00:00:00Z", labels: [] },
      { number: 10, createdAt: "2026-01-21T00:00:00Z", labels: [] },
    ],
    blockedIssues: [{ number: 11, createdAt: "2026-01-01T00:00:00Z", labels: [] }],
    ciRuns: [
      { createdAt: "2026-01-30T00:00:00Z", updatedAt: "2026-01-30T00:10:00Z", status: "completed", conclusion: "success" },
      { createdAt: "2026-01-30T01:00:00Z", updatedAt: "2026-01-30T01:20:00Z", status: "completed", conclusion: "failure" },
      { createdAt: "2026-01-30T02:00:00Z", updatedAt: "2026-01-30T02:00:00Z", status: "in_progress", conclusion: null },
    ],
  });
  assert.equal(b.factoryPrsMerged, 2);
  assert.equal(b.leadTimeHours.p50, 24);
  assert.equal(b.leadTimeHours.p95, 72);
  assert.equal(b.openFactoryPrs, 1);
  assert.equal(b.ownerWaitingPrs, 1);
  assert.equal(b.readyQueueDepth, 2);
  assert.equal(b.readyOldestAgeDays, 20);
  assert.equal(b.blockedIssues, 1);
  assert.equal(b.ciDurationMinutes.p50, 10);
  assert.equal(b.ciDurationMinutes.runs, 2);
  assert.equal(b.mergeQueue, false);
});

test("a missing or crashed handoff cannot open a pull request", () => {
  assert.deepEqual(deliveryPlan(parseStatus(null), change.headRefName, false), { push: false, openChange: false });
  assert.deepEqual(deliveryPlan(parseStatus("failed"), change.headRefName, true), { push: true, openChange: false });
  assert.deepEqual(deliveryPlan(parseStatus("review"), change.headRefName, true), { push: true, openChange: true });
});

test("a crash spends an attempt, duplicate reservations stop, and only the owner can resume", () => {
  const marker = (id: number, run: number, login = "github-actions[bot]") => ({
    id, user: { login }, body: `<!-- factory:issue-attempt:21:${run}:1 -->`,
  });
  const limits = { attemptsPerTask: 1, issuesPerDay: 2 };
  const existing = marker(10, 100);
  const next = marker(11, 101).body;
  assert.equal(issueBudget("21", existing.body, "Cabeda", limits, [existing], [existing]), "Attempt already reserved");
  const comment = { id: 20, user: { login: "guest" }, body: "/factory resume" };
  assert.equal(issueBudget("21", next, "Cabeda", limits, [existing, comment], [existing]), "Issue attempt budget exhausted");
  const resume = { ...comment, user: { login: "Cabeda" } };
  assert.equal(issueBudget("21", next, "Cabeda", limits, [existing, resume], [existing]), null);
  assert.equal(issueBudget("21", next, "Cabeda", limits, [existing, resume], [existing, marker(12, 102)]),
    "Daily issue budget exhausted");
  assert.equal(issueBudget("21", next, "Cabeda", limits, [marker(10, 100, "guest")], []), null);
});

test("repair results are invalidated by a new head, owner decision, run or repository", () => {
  const state: RepairState = { repository: "fixture/factory", pr: 33, branch: change.headRefName, head: "1".repeat(40), resume: 7, run: "445" };
  assert.equal(currentRepair(state, { ...state }, state.run), true);
  assert.equal(currentRepair(state, { ...state, head: "2".repeat(40) }, state.run), false);
  assert.equal(currentRepair(state, { ...state, resume: 8 }, state.run), false);
  assert.equal(currentRepair(state, { ...state, repository: "other/factory" }, state.run), false);
  assert.equal(currentRepair(state, state, "446"), false);
});

test("merge eligibility requires exact signed approval, current green checks, and owner-controlled paths", () => {
  const key = "test-key-not-used-by-a-live-factory";
  const head = "1".repeat(40);
  const signing = (sha: string, verdict: string) => createHmac("sha256", key).update(signedMessage(sha, verdict)).digest("hex");
  const signed = (sha: string, verdict: string, signature = signing(sha, verdict)) => ({
    author: "mordecai-factory[bot]", createdAt: now,
    body: `<!-- factory:verdict:${verdict} -->\n<!-- factory:reviewed:${sha}:${signature} -->`,
  });
  const candidate: FactoryFacts = {
    number: 33, author: "mordecai-factory[bot]", baseRefName: "main", headRefName: change.headRefName,
    isDraft: false, mergeable: "MERGEABLE", commitsBehindBase: 0, labels: [], files: ["README.md"],
    checks: [...REQUIRED_CHECKS, "Factory Review"].map((name) => ({ name, conclusion: "success" })),
    reviews: [signed(head, "approve")], headRefOid: head, verify: signedVerifier(key),
  };
  assert.equal(decideFactoryMerge(candidate).eligible, true);
  assert.equal(decideFactoryMerge({ ...candidate, files: ["scripts/factory/gate.sh"] }).eligible, false);
  assert.equal(decideFactoryMerge({ ...candidate, checks: candidate.checks.slice(1) }).eligible, false);
  assert.equal(decideFactoryMerge({ ...candidate, headRefOid: "2".repeat(40) }).eligible, false);
  assert.equal(decideFactoryMerge({ ...candidate, reviews: [signed(head, "approve", signing(head, "refuse"))] }).eligible, false);
});
