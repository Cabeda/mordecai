import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildReadinessLedger, classifyAdmissionReason, renderRecords,
  type IssueLedgerInput,
} from "../scripts/factory/readiness-ledger.ts";
import { SLUG } from "./fixtures/slug.ts";

const owner = "owner";
const labeled = (at: string, actor = owner) => ({ event: "labeled" as const, label: "ready-for-agent", actor, at });
const base = (over: Partial<IssueLedgerInput>): IssueLedgerInput => ({
  repository: `${SLUG}`, issue: 16, owner, timeline: [labeled("2026-12-11T00:00:00Z")], ...over,
});

test("replay #16-like: an admitted run with a real work job is the only delivery shape", () => {
  const r = buildReadinessLedger(base({
    decisions: [{
      runId: "48680951518", attempt: "1", at: "2026-12-11T00:01:00Z",
      admitted: true, workJob: "success", worked: true,
      workStartedAt: "2026-12-11T00:02:00Z", runtimeSha: "ebc24a3",
    }],
    attempts: [{ runId: "48680951518", attempt: "1", at: "2026-12-11T00:01:30Z" }],
    linkedPrs: [{ number: 33, headRefOid: "d".repeat(40), createdAt: "2026-12-11T00:25:21Z" }],
  }));
  assert.equal(r.firstAuthorizedAt, "2026-12-11T00:00:00Z");
  assert.equal(r.episodes.length, 1);
  assert.equal(r.episodes[0].outcome, "admitted");
  assert.equal(r.episodes[0].workStartedAt, "2026-12-11T00:02:00Z");
  assert.equal(r.episodes[0].workAttempts.length, 1);
  assert.deepEqual(r.episodes[0].runtimeShas, ["ebc24a3"]);
  assert.equal(r.episodes[0].linkedPrs[0].number, 33);
  assert.deepEqual(r.incomplete, []);
});

test("replay #56/#58-like: a skipped work job defers, spends no attempt, and dedupes reruns", () => {
  const deferred = {
    runId: "48857109891", attempt: "1", at: "2026-12-11T01:00:00Z",
    reason: "Daily issue budget exhausted", workJob: "skipped" as const,
  };
  const r56 = buildReadinessLedger(base({
    issue: 56, decisions: [deferred, deferred],
    attempts: [{ runId: "48857109891", attempt: "1", at: "2026-12-11T01:00:00Z" }],
  }));
  assert.equal(r56.episodes[0].outcome, "deferred-budget");
  assert.equal(r56.episodes[0].decisions.length, 1);
  assert.equal(r56.episodes[0].decisions[0].countedAsWorkAttempt, false);
  assert.equal(r56.episodes[0].workAttempts.length, 0);
  assert.equal(r56.episodes[0].workStartedAt, null);

  const r58 = buildReadinessLedger(base({
    issue: 58,
    decisions: [{
      runId: "48857165042", attempt: "1", at: "2026-12-11T01:05:00Z",
      reason: "skip: older issue #56 goes first (rank 2, 1 free slot(s))", workJob: "skipped",
    }],
  }));
  assert.equal(r58.episodes[0].outcome, "deferred-ordering");

  // Admitted evidence contradicted by a skipped work job cannot pass.
  const liar = buildReadinessLedger(base({
    decisions: [{ runId: "9", attempt: "1", at: "2026-12-11T02:00:00Z", admitted: true, workJob: "skipped" }],
    attempts: [{ runId: "9", attempt: "1" }],
  }));
  assert.equal(liar.episodes[0].outcome, "deferred-unknown");
  assert.equal(liar.episodes[0].workAttempts.length, 0);
});

test("label presence is not authorization: a stranger's label starts no episode", () => {
  const r = buildReadinessLedger(base({ timeline: [labeled("2026-12-11T00:00:00Z", "visitor")] }));
  assert.equal(r.episodes.length, 0);
  assert.equal(r.firstAuthorizedAt, null);
  assert.match(r.incomplete.join(";"), /no owner-authorized readiness episode/);
  assert.match(renderRecords([r]), /no episode \| unknown/);
});

test("re-labels never reset the clock; owner revoke and close end episodes; resume starts a new one", () => {
  const r = buildReadinessLedger(base({
    timeline: [
      labeled("2026-12-11T00:00:00Z"),
      labeled("2026-12-11T01:00:00Z", "visitor"),
      labeled("2026-12-11T02:00:00Z"),
      { event: "unlabeled", label: "ready-for-agent", actor: owner, at: "2026-12-11T03:00:00Z" },
      labeled("2026-12-11T04:00:00Z"),
      { event: "closed", actor: owner, at: "2026-12-11T05:00:00Z" },
    ],
  }));
  assert.equal(r.firstAuthorizedAt, "2026-12-11T00:00:00Z");
  assert.equal(r.episodes.length, 2);
  assert.equal(r.episodes[0].status, "revoked");
  assert.equal(r.episodes[0].endedByOwner, true);
  assert.equal(r.episodes[0].authorizedAt, "2026-12-11T00:00:00Z");
  assert.equal(r.episodes[1].status, "withdrawn");
  assert.equal(r.episodes[1].authorizedAt, "2026-12-11T04:00:00Z");
  assert.equal(r.episodes[1].outcome, "no-run");
});

test("missing evidence reads unknown, never admitted; stray decisions stay visible", () => {
  const incomplete = buildReadinessLedger(base({
    timelineComplete: false,
    decisions: [{
      runId: "1", attempt: "1", at: "2026-12-11T00:01:00Z", admitted: true, workJob: "success", worked: true,
    }],
  }));
  assert.equal(incomplete.episodes[0].outcome, "unknown");
  assert.equal(incomplete.episodes[0].decisions.length, 1);
  assert.match(incomplete.incomplete.join(";"), /timeline incomplete/);

  const stray = buildReadinessLedger(base({
    decisions: [{ runId: "early", attempt: "1", at: "2026-12-10T23:00:00Z", admitted: true, workJob: "success" }],
  }));
  assert.equal(stray.episodes[0].outcome, "no-run");
  assert.equal(stray.unattachedDecisions.length, 1);
  assert.equal(stray.unattachedDecisions[0].runId, "early");
});

test("admission reasons classify budget, ordering, capacity and blocked distinctly", () => {
  assert.equal(classifyAdmissionReason("Daily issue budget exhausted"), "deferred-budget");
  assert.equal(classifyAdmissionReason("Issue attempt budget exhausted"), "blocked");
  assert.equal(classifyAdmissionReason("skip: older issue #56 goes first (rank 2, 1 free slot(s))"), "deferred-ordering");
  assert.equal(classifyAdmissionReason("2 actionable Change(s) open (cap 2)"), "deferred-capacity");
  assert.equal(classifyAdmissionReason("issue #21 is leased by run 777"), "deferred-capacity");
  assert.equal(classifyAdmissionReason("issue is waiting on a human"), "blocked");
  assert.equal(classifyAdmissionReason("run"), "admitted");
  assert.equal(classifyAdmissionReason("something unexplained"), "deferred-unknown");

  const blocked = buildReadinessLedger(base({
    decisions: [{ runId: "b1", attempt: "1", at: "2026-12-11T01:00:00Z", reason: "Issue attempt budget exhausted", workJob: "skipped" }],
  }));
  assert.equal(blocked.episodes[0].outcome, "blocked");
});

test("CLI --input builds the same ledger JSON offline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-ledger-"));
  try {
    const file = path.join(root, "input.json");
    writeFileSync(file, JSON.stringify({
      inputs: [{
        repository: `${SLUG}`, issue: 56, owner,
        timeline: [labeled("2026-12-11T00:00:00Z")],
        decisions: [{ runId: "48857109891", attempt: "1", at: "2026-12-11T01:00:00Z", reason: "Daily issue budget exhausted", workJob: "skipped" }],
      }],
    }));
    const script = new URL("../scripts/factory/readiness-ledger.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--input", file], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const records = JSON.parse(run.stdout) as Array<{ episodes: Array<{ outcome: string }> }>;
    assert.equal(records[0].episodes[0].outcome, "deferred-budget");
    const md = spawnSync(process.execPath, [script, "--input", file, "--markdown"], { encoding: "utf8" });
    assert.match(md.stdout, /deferred-budget/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI gh mode authorizes by the configured owner, not by flag position", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-ledger-gh-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bash
case "$*" in
  *"issues/16/events"*) printf '%s' '[[{"event":"labeled","label":{"name":"ready-for-agent"},"actor":{"login":"owner"},"created_at":"2026-12-11T00:22:12Z"}]]' ;;
  *"issues/16/comments"*) printf '%s' '[[]]' ;;
  *"pr list"*) printf '%s' '[{"number":33,"headRefName":"factory/16-x","headRefOid":"dddd","createdAt":"2026-12-11T00:25:21Z"}]' ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(path.join(bin, "gh"), 0o755);
    const script = new URL("../scripts/factory/readiness-ledger.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--repo", `${SLUG}`, "--issue", "16"], {
      encoding: "utf8",
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FACTORY_OWNER: owner },
    });
    assert.equal(run.status, 0, run.stderr);
    const records = JSON.parse(run.stdout) as Array<{ firstAuthorizedAt: string | null; episodes: unknown[] }>;
    assert.equal(records[0].firstAuthorizedAt, "2026-12-11T00:22:12Z");
    assert.equal(records[0].episodes.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every reason string decideAdmission/issueBudget produces classifies as itself", () => {
  const cases: Array<[string, string]> = [
    ["ready issue within the free slots, under the cap", "admitted"],
    ["ready issue, under the cap", "admitted"],
    ["issue is closed, unoffered or waiting on a human", "blocked"],
    ["already has Change #33", "deferred-capacity"],
    ["no ready issue matches this offer", "deferred-unknown"],
    ["issue is waiting on a human", "blocked"],
    ["issue #21 is leased by run 777", "deferred-capacity"],
    ["2 actionable Change(s) open (cap 2)", "deferred-capacity"],
    ["1 actionable Change(s) + 1 live lease(s) open (cap 2)", "deferred-capacity"],
    ["risk lane busy: issue #31 in flight", "deferred-capacity"],
    ["older risk issue #31 goes first (exclusive lane)", "deferred-ordering"],
    ["older issue #21 goes first (rank 4, 3 free slot(s))", "deferred-ordering"],
    ["Attempt already reserved", "deferred-unknown"],
    ["Issue attempt budget exhausted", "blocked"],
    ["Daily issue budget exhausted", "deferred-budget"],
  ];
  for (const [reason, expected] of cases) assert.equal(classifyAdmissionReason(reason), expected, reason);

  // Reason-only evidence (no admitted flag) through the whole ledger: the
  // unforced admitted string must count the marker, not filter it out.
  const r = buildReadinessLedger(base({
    decisions: [{
      runId: "55", attempt: "1", at: "2026-12-11T00:05:00Z",
      reason: "ready issue within the free slots, under the cap", workJob: "success", worked: true,
    }],
    attempts: [{ runId: "55", attempt: "1", at: "2026-12-11T00:04:00Z" }],
  }));
  assert.equal(r.episodes[0].outcome, "admitted");
  assert.equal(r.episodes[0].workAttempts.length, 1);
});

test("rerun attempts are keyed by run + attempt: a deferred attempt 1 cannot erase attempt 2", () => {
  const r = buildReadinessLedger(base({
    decisions: [
      { runId: "7", attempt: "1", at: "2026-12-11T01:00:00Z", reason: "Daily issue budget exhausted", workJob: "skipped" },
      { runId: "7", attempt: "2", at: "2026-12-11T02:00:00Z", admitted: true, workJob: "success", worked: true },
    ],
    attempts: [{ runId: "7", attempt: "2", at: "2026-12-11T02:01:00Z" }],
  }));
  assert.equal(r.episodes[0].outcome, "admitted");
  assert.deepEqual(r.episodes[0].workAttempts.map((a) => `${a.runId}:${a.attempt}`), ["7:2"]);

  // A counted decision that names its attempt synthesizes exactly that
  // attempt when no marker survives; an attempt-less one (blank at the
  // runtime boundary) is recorded as unknown and invents nothing.
  const named = buildReadinessLedger(base({
    decisions: [{ runId: "8", attempt: "3", at: "2026-12-11T01:00:00Z", admitted: true, workJob: "success" }],
  }));
  assert.deepEqual(named.episodes[0].workAttempts.map((a) => a.attempt), ["3"]);
  const unnamed = buildReadinessLedger(base({
    decisions: [{ runId: "9", attempt: "", at: "2026-12-11T01:00:00Z", admitted: true, workJob: "success" }],
    attempts: [{ runId: "9", attempt: "1", at: "2026-12-11T01:01:00Z" }],
  }));
  assert.equal(unnamed.episodes[0].outcome, "unknown");
  assert.equal(unnamed.episodes[0].workAttempts.length, 0);
  assert.match(unnamed.incomplete.join(";"), /has no attempt identity; not counted/);
});

test("reviewer repros: attempt-less deferrals never leave a skipped marker counted", () => {
  const deferredAt = "2026-12-11T01:00:00Z";
  const bothDeferred = buildReadinessLedger(base({
    decisions: [
      { runId: "7", attempt: "1", at: deferredAt, reason: "Daily issue budget exhausted", workJob: "skipped" },
      { runId: "7", attempt: "", at: "2026-12-11T02:00:00Z", reason: "Daily issue budget exhausted", workJob: "skipped" },
    ],
    attempts: [
      { runId: "7", attempt: "1", at: deferredAt },
      { runId: "7", attempt: "2", at: "2026-12-11T02:00:00Z" },
    ],
  }));
  assert.equal(bothDeferred.episodes[0].outcome, "unknown");
  assert.equal(bothDeferred.episodes[0].workAttempts.length, 0);

  const mixed = buildReadinessLedger(base({
    decisions: [
      { runId: "7", attempt: "", at: deferredAt, reason: "Daily issue budget exhausted", workJob: "skipped" },
      { runId: "7", attempt: "", at: "2026-12-11T02:00:00Z", admitted: true, workJob: "success" },
    ],
    attempts: [
      { runId: "7", attempt: "1", at: deferredAt },
      { runId: "7", attempt: "2", at: "2026-12-11T02:00:00Z" },
    ],
  }));
  assert.equal(mixed.episodes[0].outcome, "unknown");
  assert.equal(mixed.episodes[0].workAttempts.length, 0);
  assert.match(mixed.incomplete.join(";"), /has no attempt identity/);
});

test("undated attempts and PRs stay unattached, never guessed into episode 0", () => {
  const r = buildReadinessLedger(base({
    timeline: [
      labeled("2026-12-11T00:00:00Z"),
      { event: "unlabeled", label: "ready-for-agent", actor: owner, at: "2026-12-11T01:00:00Z" },
      labeled("2026-12-11T02:00:00Z"),
    ],
    attempts: [{ runId: "42", attempt: "1" }],
    linkedPrs: [{ number: 99 }],
  }));
  assert.equal(r.episodes.length, 2);
  assert.ok(r.episodes.every((e) => e.workAttempts.length === 0 && e.linkedPrs.length === 0));
  assert.deepEqual(r.unattachedAttempts.map((a) => `${a.runId}:${a.attempt}`), ["42:1"]);
  assert.deepEqual(r.unattachedLinkedPrs.map((pr) => pr.number), [99]);
  assert.match(r.incomplete.join(";"), /without timestamps left unattached/);
  assert.match(r.incomplete.join(";"), /without creation time left unattached/);
});

test("close then reopen starts nothing; only a fresh owner label opens a new episode", () => {
  const r = buildReadinessLedger(base({
    timeline: [
      labeled("2026-12-11T00:00:00Z"),
      { event: "closed", actor: owner, at: "2026-12-11T01:00:00Z" },
      { event: "reopened", actor: owner, at: "2026-12-11T02:00:00Z" },
    ],
  }));
  assert.equal(r.episodes.length, 1);
  assert.equal(r.episodes[0].status, "withdrawn");

  const resumed = buildReadinessLedger(base({
    timeline: [
      labeled("2026-12-11T00:00:00Z"),
      { event: "closed", actor: owner, at: "2026-12-11T01:00:00Z" },
      { event: "reopened", actor: owner, at: "2026-12-11T02:00:00Z" },
      labeled("2026-12-11T03:00:00Z"),
    ],
  }));
  assert.equal(resumed.episodes.length, 2);
  assert.equal(resumed.episodes[1].authorizedAt, "2026-12-11T03:00:00Z");
  assert.equal(resumed.firstAuthorizedAt, "2026-12-11T00:00:00Z");
});
