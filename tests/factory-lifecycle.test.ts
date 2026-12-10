import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { decideAdmission, pickReadyIssues, type AdmissionInput } from "../scripts/factory/admission.ts";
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
