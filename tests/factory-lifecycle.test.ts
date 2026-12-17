import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import {
  decideAdmission, liveLeaseAt, newestLease, pickReadyIssues, type AdmissionInput, type IssueRef,
} from "../scripts/factory/admission.ts";
import { computeBaseline, successMetrics } from "../scripts/factory/baseline.ts";
import { applyFactoryEnvOverrides, loadConfig, resolveRole } from "../scripts/factory/config.mjs";
import { changesetFor, changesetMarker, parseChangeset } from "../scripts/factory/changeset.ts";
import { latestBlockedBy } from "../scripts/factory/block-report.ts";
import { netAttempts, refundCount } from "../scripts/factory/decisions.ts";
import { deletableFactoryBranches } from "../scripts/factory/housekeep.ts";
import { permissionExceeds } from "../scripts/factory/role-permissions.mjs";
import {
  decideFactoryMerge, REQUIRED_CHECKS,
  type FactoryFacts,
} from "../scripts/factory/automerge-eligibility.ts";
import { coversHead, latestSignedVerdict, signedMessage, signedVerifier } from "../scripts/factory/verdict-ledger.ts";
import { deliveryPlan, parseStatus, sliceBody } from "../scripts/factory/deliver.ts";
import { isUnavailableError } from "../scripts/factory/model-chain.mjs";
import { issueBudget, parseAttempt } from "../scripts/factory/issue-attempt.ts";
import { needsReview, pickReviews } from "../scripts/factory/next-review.ts";
import { repairReason } from "../scripts/factory/next-fix.ts";
import { patchIdFromDiff } from "../scripts/factory/patch-id.ts";
import { currentRepair, type RepairState } from "../scripts/factory/repair-state.ts";
import { buildReviewPlan } from "../scripts/factory/review-plan.ts";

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

test("a delivered Change and its own live lease occupy one slot, not two", () => {
  // Delivery leaves the lease live beside the Change it published. Counting
  // both charged the same Issue twice and idled the second slot until the TTL.
  const leased: IssueRef = { ...first, leaseAt: "2026-01-03T11:00:00Z", leaseRun: "777" };
  const base = { issues: [second, leased], openChanges: [change], maxInFlight: 2, activeHours: 2, now };
  assert.deepEqual(pickReadyIssues(base).map((i) => i.number), [22]);
  assert.equal(decideAdmission({ ...base, candidate: 22 }).run, true);
  // At one slot the delivered Change is the occupant; nothing else may start.
  assert.deepEqual(pickReadyIssues({ ...base, maxInFlight: 1 }), []);
  assert.equal(decideAdmission({ ...base, candidate: 22, maxInFlight: 1 }).run, false);
  // A lease whose Issue has no Change still occupies its slot.
  const stranded: IssueRef = { ...second, leaseAt: "2026-01-03T11:00:00Z", leaseRun: "888" };
  assert.deepEqual(pickReadyIssues({ ...base, issues: [stranded, first], openChanges: [] }).map((i) => i.number), [21]);
});

test("the admit step reads the same cap source as the picker", () => {
  const workflow = readFileSync(new URL("../.github/workflows/factory-issue.yml", import.meta.url), "utf8");
  // A hard-coded --max wins over the configuration, so the picker would offer
  // an Issue the admitter then refuses at the older cap.
  assert.doesNotMatch(workflow, /admission\.ts --issue \"\$ISSUE\" --max/);
  assert.match(workflow, /FACTORY_MAX_IN_FLIGHT: \$\{\{ vars\.FACTORY_MAX_IN_FLIGHT \}\}/);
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
  // Trust is by author: a forged marker from anyone else is invisible, and a
  // future-dated forgery cannot mask the genuine trusted lease underneath.
  const trusted = new Set(["github-actions[bot]"]);
  assert.deepEqual(newestLease([
    { body: "<!-- factory:lease:777:2026-01-03T11:00:00Z -->", createdAt: "2026-01-03T11:00:00Z", author: { login: "github-actions[bot]" } },
    { body: "<!-- factory:lease:999:2027-01-03T11:00:00Z -->", createdAt: "2026-01-03T11:30:00Z", author: { login: "random-user" } },
  ], trusted), { runId: "777", at: "2026-01-03T11:00:00Z" });
  assert.equal(newestLease([
    { body: "<!-- factory:lease:999:not-a-date -->", createdAt: "2026-01-03T11:00:00Z", author: { login: "github-actions[bot]" } },
  ], trusted), null);
});

test("force counts leases against the cap; a same-run re-run resumes its own lease", () => {
  const leasesOn = (n: number): IssueRef[] => Array.from({ length: n }, (_, i) => ({
    number: 40 + i, createdAt: "2026-01-01T10:00:00Z", labels: ["ready-for-agent"],
    leaseAt: now, leaseRun: String(900 + i),
  }));
  const candidate: IssueRef = { number: 21, createdAt: "2026-01-01T10:00:00Z", labels: ["ready-for-agent"] };
  const atCap = { issues: [...leasesOn(3), candidate], openChanges: [], maxInFlight: 3, activeHours: 2, now };
  // Force (the heartbeat's dispatch mode) must not breach the cap via leases.
  const forced = decideAdmission({ ...atCap, candidate: 21, force: true });
  assert.equal(forced.run, false);
  assert.match(forced.reason, /3 live lease\(s\)/);
  const underCap = { ...atCap, issues: [...leasesOn(2), candidate] };
  assert.equal(decideAdmission({ ...underCap, candidate: 21, force: true }).run, true);
  // Re-run attempt of the same workflow run: own lease does not self-block,
  // and does not consume a slot against itself even at cap 1.
  const own: IssueRef = { ...candidate, leaseAt: now, leaseRun: "777" };
  const rerun = { issues: [own], openChanges: [], maxInFlight: 1, activeHours: 2, now, liveRunToken: "777" };
  assert.equal(decideAdmission({ ...rerun, candidate: 21 }).run, true);
  assert.equal(decideAdmission({ ...rerun, candidate: 21, liveRunToken: "888" }).run, false);
  assert.equal(decideAdmission({ ...rerun, candidate: 21, liveRunToken: "888", force: true }).run, false);
  // The picker shares the predicate: at cap 1 it offers the own-leased issue.
  const { liveRunToken: _token, ...rerunNoToken } = rerun;
  assert.deepEqual(pickReadyIssues({ ...rerunNoToken, liveRunToken: "777" }).map((i) => i.number), [21]);
  assert.deepEqual(pickReadyIssues(rerunNoToken), []);
  // A lease with no run id is never treated as own when no token is supplied.
  const runless: IssueRef = { ...candidate, leaseAt: now };
  assert.deepEqual(pickReadyIssues({
    issues: [runless], openChanges: [], maxInFlight: 2, activeHours: 2, now,
  }), []);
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
  // Force bypasses FIFO rank (incl. older-risk-ahead) but never a busy lane:
  // the heartbeat dispatches with --force, so the lane must hold there too.
  assert.equal(decideAdmission({ ...base, candidate: 32, force: true }).run, true);
  assert.match(
    decideAdmission({ ...base, candidate: 32, force: true, openChanges: [schemaChange] }).reason,
    /risk lane busy/,
  );
});

test("picker and admission agree: a lane-blocked risk issue ahead consumes no slot", () => {
  const leasedDb: IssueRef = { ...{ number: 31, createdAt: "2026-01-01T09:00:00Z", labels: ["ready-for-agent", "database"] }, leaseAt: now, leaseRun: "1" };
  const leasedPlain: IssueRef = { ...{ number: 32, createdAt: "2026-01-01T10:00:00Z", labels: ["ready-for-agent"] }, leaseAt: now, leaseRun: "2" };
  const db2: IssueRef = { number: 33, createdAt: "2026-01-01T11:00:00Z", labels: ["ready-for-agent", "database"] };
  const plain2: IssueRef = { number: 34, createdAt: "2026-01-01T12:00:00Z", labels: ["ready-for-agent"] };
  const input = {
    issues: [plain2, db2, leasedPlain, leasedDb], openChanges: [], maxInFlight: 3,
    activeHours: 2, now, riskLabels: ["database"],
  };
  // One free slot (cap 3, two live leases). The picker skips lane-blocked
  // #33 and offers #34; label admission must agree, not rank #34 behind #33.
  assert.deepEqual(pickReadyIssues(input).map((i) => i.number), [34]);
  assert.equal(decideAdmission({ ...input, candidate: 34 }).run, true);
  assert.match(decideAdmission({ ...input, candidate: 33 }).reason, /risk lane busy/);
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
    reviewRuns: [
      { createdAt: "2026-01-30T00:00:00Z", updatedAt: "2026-01-30T00:04:00Z", status: "completed", conclusion: "success" },
      { createdAt: "2026-01-30T01:00:00Z", updatedAt: "2026-01-30T01:09:00Z", status: "completed", conclusion: "failure" },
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
  assert.equal(b.reviewDurationMinutes.p50, 4);
  assert.equal(b.reviewDurationMinutes.p95, 9);
  assert.equal(b.reviewDurationMinutes.runs, 2);
  assert.equal(b.mergeQueue, false);
  const m = successMetrics(b);
  assert.equal(m.mergesPerDay, 2 / 30);
  assert.equal(m.ownerInterventionShare, 1 / 3);
  assert.equal(m.ciMinutesPerMerged, 10);
});

test("FACTORY_MODEL override never manufactures a duplicated chain", () => {
  const config = () => ({ runtime: { modelChain: ["prov/a", "prov/b", "prov/c"] }, limits: {} });
  const applied = applyFactoryEnvOverrides(config(), { FACTORY_MODEL: "prov/b" });
  assert.deepEqual(applied.runtime.modelChain, ["prov/b", "prov/c"]);
  const head = applyFactoryEnvOverrides(config(), { FACTORY_MODEL: "prov/a" });
  assert.deepEqual(head.runtime.modelChain, ["prov/a", "prov/b", "prov/c"]);
  // Bare alias resolves against the committed chain by model id.
  const alias = applyFactoryEnvOverrides(config(), { FACTORY_MODEL: "b" });
  assert.deepEqual(alias.runtime.modelChain, ["prov/b", "prov/c"]);
  assert.throws(() => applyFactoryEnvOverrides(config(), { FACTORY_MODEL: "noslash" }), /FACTORY_MODEL/);
  // Ambiguous alias (same id on two providers) must not silently pin a provider.
  const ambiguous = { runtime: { modelChain: ["prov1/b", "prov2/b"] }, limits: {} };
  assert.throws(() => applyFactoryEnvOverrides(ambiguous, { FACTORY_MODEL: "b" }), /FACTORY_MODEL/);
  // Bare alias with no committed chain keeps the wrapped error contract.
  assert.throws(
    () => applyFactoryEnvOverrides({ runtime: {}, limits: {} }, { FACTORY_MODEL: "b" }),
    /Invalid FACTORY_MODEL/,
  );
});

test("claim fences: another run's live lease exits nonzero, own lease refreshes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-claim-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const leasedAt = new Date().toISOString();
    writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "issue list") printf '%s' '[{"number":21,"createdAt":"2026-01-01T10:00:00Z","labels":[{"name":"ready-for-agent"}],"comments":[{"body":"<!-- factory:lease:777:${leasedAt} -->","createdAt":"${leasedAt}","author":{"login":"github-actions[bot]"}}]}]' ;;
  "issue comment") exit 0 ;;
  "pr list") printf '[]' ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(path.join(bin, "gh"), 0o755);
    const admission = new URL("../scripts/factory/admission.ts", import.meta.url).pathname;
    const run = (runId: string) => spawnSync(process.execPath, [admission, "--claim", "21"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_RUN_ID: runId, GITHUB_REPOSITORY: "" },
    });
    // Another run holds the lease: the claim must fail closed (nonzero),
    // never wave the duplicate through to the work jobs.
    const other = run("999");
    assert.equal(other.status, 65);
    assert.match(other.stderr, /already leased by run 777/);
    // Same run (re-run attempt): refresh succeeds.
    assert.equal(run("777").status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("admission --pick works from a non-git cwd via GH_REPO propagation", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-ghrepo-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bash
# Mimic real gh: without GH_REPO it needs a git checkout to find the repo.
if [ -z "$GH_REPO" ]; then
  git rev-parse --git-dir >/dev/null 2>&1 || { echo "failed to run git: fatal: not a git repository" >&2; exit 1; }
fi
case "$1 $2" in
  "issue list") printf '[]' ;;
  "pr list") printf '[]' ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(path.join(bin, "gh"), 0o755);
    const admission = new URL("../scripts/factory/admission.ts", import.meta.url).pathname;
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "example/sports" };
    delete env.GH_REPO;
    // cwd is the temp dir (not a git repo), like the factory job's re-check
    // step whose checkouts live in subdirectories of the workspace root.
    const run = spawnSync(process.execPath, [admission, "--pick"], { encoding: "utf8", cwd: root, env });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ledger writer matching across gh/REST bot login forms, impostors rejected", () => {
  // gh spellings: bare "github-actions", "app/<slug>"; REST: "<slug>[bot]".
  // All three forms of a bot identity must match its writer entry, while a
  // bare slug (a registrable human login) must not.
  for (const login of ["github-actions", "github-actions[bot]"]) {
    const lease = { body: "<!-- factory:lease:777:2026-01-03T11:00:00Z -->", createdAt: "2026-01-03T11:00:00Z", author: { login } };
    assert.deepEqual(newestLease([lease], new Set(["github-actions[bot]"])), { runId: "777", at: "2026-01-03T11:00:00Z" }, login);
    assert.equal(parseAttempt("<!-- factory:issue-attempt:21:777:1 -->", { login })?.runId, "777", login);
    assert.equal(netAttempts([{ body: "factory: attempt", author: { login } }], "Cabeda", "factory: attempt"), 1, login);
  }
  for (const login of ["app/convocarados-factory", "convocarados-factory[bot]"]) {
    const lease = { body: "<!-- factory:lease:888:2026-01-03T11:00:00Z -->", createdAt: "2026-01-03T11:00:00Z", author: { login } };
    assert.deepEqual(newestLease([lease], new Set(["convocarados-factory[bot]"])), { runId: "888", at: "2026-01-03T11:00:00Z" }, login);
    assert.equal(netAttempts([{ body: "factory: attempt", author: { login } }], "Cabeda", "factory: attempt"), 1, login);
  }
  // Impostors: bare App slug (registrable human login) never matches.
  const impostorLease = { body: "<!-- factory:lease:999:2026-01-03T11:00:00Z -->", createdAt: "2026-01-03T11:00:00Z", author: { login: "convocarados-factory" } };
  assert.equal(newestLease([impostorLease], new Set(["convocarados-factory[bot]"])), null);
  assert.equal(netAttempts([{ body: "factory: attempt", author: { login: "convocarados-factory" } }], "Cabeda", "factory: attempt"), 0);
  assert.equal(latestBlockedBy(
    [{ body: "<!-- factory:blocked-by:#7 -->", author: "convocarados-factory" }],
    new Set(["convocarados-factory[bot]"]),
  ), null);
  assert.equal(latestBlockedBy(
    [{ body: "<!-- factory:blocked-by:#7 -->", author: "app/convocarados-factory" }],
    new Set(["convocarados-factory[bot]"]),
  ), 7);
  assert.equal(parseAttempt("<!-- factory:issue-attempt:21:777:1 -->", { login: "visitor" }), null);
  // Unblock ack in bare gh form slices the budget (activeAttempts).
  const spend = (login: string) => ({ body: "factory: attempt", author: { login } });
  const ack = (login: string) => ({ body: "<!-- factory:unblocked:7 -->", author: { login } });
  assert.equal(netAttempts([spend("github-actions"), ack("github-actions"), spend("github-actions")], "Cabeda", "factory: attempt"), 1);
  assert.equal(netAttempts([spend("github-actions"), ack("app/mordecai-factory"), spend("github-actions")], "Cabeda", "factory: attempt"), 1);
  assert.equal(netAttempts([spend("github-actions"), ack("visitor"), spend("github-actions")], "Cabeda", "factory: attempt"), 2);
});

test("prior-verdict guard: signed marker exits 0, forged/none exits 1, listing failure exits 2", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-prior-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const key = "test-review-key-0123456789abcdef";
    const head = "a".repeat(40);
    const sig = createHmac("sha256", key).update(`${head}|approve`).digest("hex");
    const reviewerLogin = resolveRole(loadConfig(), "reviewer").login;
    const signed = `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${head}:${sig} -->`;
    // Comments are fetched PAGINATED through the REST API, so a long thread
    // cannot hide the marker past the first 100 entries.
    const writeStub = (commentBodies: string[], reviews: string[] = []) => {
      const comments = JSON.stringify(commentBodies.map((body) => ({
        user: { login: reviewerLogin }, body, created_at: "2026-01-03T11:00:00Z",
      })));
      writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "api --paginate") case "$*" in
      *"/reviews"*) printf '%s' '${JSON.stringify(reviews)}' ;;
      *) printf '%s' '${comments}' ;;
    esac ;;
  "pr view") printf '%s' '{"headRefOid":"${head}"}' ;;
esac
exit 0
`, { mode: 0o755 });
      chmodSync(path.join(bin, "gh"), 0o755);
    };
    const script = new URL("../scripts/factory/prior-verdict.mjs", import.meta.url).pathname;
    const repoRoot = new URL("..", import.meta.url).pathname;
    const run = () => spawnSync(process.execPath, [script], {
      encoding: "utf8",
      cwd: repoRoot,
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`,
        PR: "40", GITHUB_REPOSITORY: "owner/repo", EXPECTED_HEAD: head, FACTORY_REVIEW_KEY: key,
      },
    }).status;

    writeStub([signed]);
    assert.equal(run(), 0);
    // Multi-page thread: gh prints one document per page; only --slurp+flat
    // reads all of them. The marker sits on the SECOND page, past the old
    // 100-entry window — the guard must still find it and exit 0.
    writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "api --paginate") case "$*" in
      *"/reviews"*) printf '%s' '[]' ;;
      *) printf '%s' '${JSON.stringify([[{ user: { login: reviewerLogin }, body: "unrelated comment", created_at: "2026-01-03T10:00:00Z" }], [{ user: { login: reviewerLogin }, body: signed, created_at: "2026-01-03T11:00:00Z" }]])}' ;;
    esac ;;
  "pr view") printf '%s' '{"headRefOid":"${head}"}' ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(path.join(bin, "gh"), 0o755);
    assert.equal(run(), 0);
    // Forged signature: no verified verdict.
    writeStub([signed.replace(sig, "0".repeat(64))]);
    assert.equal(run(), 1);
    // Quoted marker from anyone else: author scope rejects it.
    writeStub([signed], []);
    writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "api --paginate") case "$*" in
      *"/reviews"*) printf '[]' ;;
      *) printf '%s' '${JSON.stringify([{ user: { login: "random-user" }, body: signed, created_at: "2026-01-03T11:00:00Z" }])}' ;;
    esac ;;
  "pr view") printf '%s' '{"headRefOid":"${head}"}' ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(path.join(bin, "gh"), 0o755);
    assert.equal(run(), 1);
    // Marker validly signed for a DIFFERENT head: only the head comparison
    // can reject it (signature verifies, author matches).
    const otherHead = "b".repeat(40);
    const otherSig = createHmac("sha256", key).update(`${otherHead}|approve`).digest("hex");
    writeStub([`<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${otherHead}:${otherSig} -->`]);
    assert.equal(run(), 1);
    // Listing failure: indeterminate, fail closed (2).
    writeFileSync(path.join(bin, "gh"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    chmodSync(path.join(bin, "gh"), 0o755);
    assert.equal(run(), 2);
    // Missing config env: indeterminate, fail closed (2).
    const noKey = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      cwd: repoRoot,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PR: "40", GITHUB_REPOSITORY: "owner/repo", EXPECTED_HEAD: head, FACTORY_REVIEW_KEY: "", APP_KEY: "" },
    });
    assert.equal(noKey.status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publish-guard owns the outcome: stand-down adopts the verdict, indeterminate goes red", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-publish-guard-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const reviewDir = path.join(root, "review");
    const key = "test-review-key-0123456789abcdef";
    const head = "a".repeat(40);
    const sig = createHmac("sha256", key).update(`${head}|approve`).digest("hex");
    const reviewerLogin = resolveRole(loadConfig(), "reviewer").login;
    const signed = `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${head}:${sig} -->`;
    // Comments are fetched PAGINATED through the REST API.
    const writeStub = (commentBodies: string[]) => {
      const comments = JSON.stringify(commentBodies.map((body) => ({
        user: { login: reviewerLogin }, body, created_at: "2026-01-03T11:00:00Z",
      })));
      writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "api --paginate") case "$*" in
      *"/reviews"*) printf '[]' ;;
      *) printf '%s' '${comments}' ;;
    esac ;;
  "pr view") printf '%s' '{"headRefOid":"${head}"}' ;;
esac
exit 0
`, { mode: 0o755 });
      chmodSync(path.join(bin, "gh"), 0o755);
    };
    const script = new URL("../scripts/factory/publish-guard.mjs", import.meta.url).pathname;
    const repoRoot = new URL("..", import.meta.url).pathname;
    const run = (args: string[] = []) => spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      cwd: repoRoot,
      env: {
        ...process.env, PATH: `${bin}:${process.env.PATH}`,
        PR: "40", GITHUB_REPOSITORY: "owner/repo", EXPECTED_HEAD: head,
        FACTORY_REVIEW_KEY: key, REVIEW_DIR: reviewDir,
      },
    });

    writeStub([signed]);
    assert.equal(run().status, 10);
    assert.equal(readFileSync(path.join(reviewDir, "publish-outcome"), "utf8").trim(), "superseded");
    assert.equal(readFileSync(path.join(reviewDir, "superseded"), "utf8").trim(), "superseded");
    // The check step adopts the existing verdict instead of publishing nothing.
    assert.equal(readFileSync(path.join(reviewDir, "covered-verdict"), "utf8").trim(), "approve");

    writeStub([]);
    const before = readFileSync(path.join(reviewDir, "publish-outcome"), "utf8");
    assert.equal(run().status, 0);
    assert.equal(readFileSync(path.join(reviewDir, "publish-outcome"), "utf8"), before);

    // Listing failure: indeterminate — outcome only, NO superseded marker,
    // so the record step can go red instead of silently standing down.
    writeFileSync(path.join(bin, "gh"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
    chmodSync(path.join(bin, "gh"), 0o755);
    rmSync(path.join(reviewDir, "superseded"), { force: true });
    assert.equal(run().status, 10);
    assert.equal(readFileSync(path.join(reviewDir, "publish-outcome"), "utf8").trim(), "indeterminate");
    assert.equal(existsSync(path.join(reviewDir, "superseded")), false);

    assert.equal(run(["posted"]).status, 0);
    assert.equal(readFileSync(path.join(reviewDir, "publish-outcome"), "utf8").trim(), "posted");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("quota and balance exhaustion are model-unavailable, so the chain can fall back", () => {
  // Verbatim shape from Convocados run 48041352069 (2026-12-08): the agent died
  // in seconds on every issue that day instead of switching chain models.
  const exhausted = {
    type: "invalid_request_error",
    message: "Your OpenCode Go limit is used up. Extra usage is on, but your balance is empty. Add balance to keep going, or wait until the limit resets.",
  };
  assert.equal(isUnavailableError(exhausted), true);
});

test("a missing or crashed handoff cannot open a pull request", () => {
  assert.deepEqual(deliveryPlan(parseStatus(null), change.headRefName, false), { push: false, openChange: false });
  assert.deepEqual(deliveryPlan(parseStatus("failed"), change.headRefName, true), { push: true, openChange: false });
  assert.deepEqual(deliveryPlan(parseStatus("review"), change.headRefName, true), { push: true, openChange: true });
  // Slice policy: an explicitly-blocked green slice on a no-issue Issue
  // opens a Change (parent stays open); without the label, or when the
  // "blocked" is only the collapsed enum for a missing/crashed handoff,
  // nothing opens.
  assert.deepEqual(deliveryPlan(parseStatus("blocked"), change.headRefName, true, true, true), { push: true, openChange: true });
  assert.deepEqual(deliveryPlan(parseStatus("blocked"), change.headRefName, true, true, false), { push: true, openChange: false });
  assert.deepEqual(deliveryPlan(parseStatus(null), change.headRefName, true, true, false), { push: true, openChange: false });
  assert.deepEqual(deliveryPlan(parseStatus("blocked"), change.headRefName, true), { push: true, openChange: false });
  assert.deepEqual(deliveryPlan(parseStatus("blocked"), change.headRefName, false, true, true), { push: false, openChange: false });
  for (const closing of ["Closes #2173", "Fixed #2173", "Closed: #2173", "Resolve #2173", "Fixes Cabeda/Convocados#2173"]) {
    const sliced = sliceBody(`## Summary\n\n${closing}\n\nBody.\n`, 2173);
    assert.doesNotMatch(sliced, new RegExp(closing.replace("#", "#")));
    assert.match(sliced, /Slice of #2173/);
    assert.match(sliced, /does not close the Issue/);
  }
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

test("a signed verdict carries over a merge-only head by patch-id, and only by patch-id", () => {
  const key = "test-key-not-used-by-a-live-factory";
  const oldHead = "1".repeat(40);
  const newHead = "2".repeat(40);
  const patch = "a".repeat(40);
  const otherPatch = "b".repeat(40);
  const sigFor = (sha: string, verdict: string, p: string) =>
    createHmac("sha256", key).update(signedMessage(sha, verdict, p)).digest("hex");
  const signedPatch = (sha: string, verdict: string, p: string, sig = sigFor(sha, verdict, p)) => ({
    author: "mordecai-factory[bot]", createdAt: now,
    body: `<!-- factory:verdict:${verdict} -->\n<!-- factory:reviewed:${sha}:${p}:${sig} -->`,
  });
  const candidate: FactoryFacts = {
    number: 33, author: "mordecai-factory[bot]", baseRefName: "main", headRefName: change.headRefName,
    isDraft: false, mergeable: "MERGEABLE", commitsBehindBase: 0, labels: [], files: ["README.md"],
    checks: [...REQUIRED_CHECKS, "Factory Review"].map((name) => ({ name, conclusion: "success" })),
    reviews: [signedPatch(oldHead, "approve", patch)], headRefOid: newHead,
    headPatchId: patch, verify: signedVerifier(key),
  };
  // Same diff, new head: the carried approval merges.
  assert.equal(decideFactoryMerge(candidate).eligible, true);
  assert.equal(latestSignedVerdict(candidate.reviews, { verify: candidate.verify })?.patchId, patch);
  assert.equal(coversHead(latestSignedVerdict(candidate.reviews, { verify: candidate.verify }), newHead, patch), true);
  // A tree change changes the patch-id: fresh review required.
  assert.equal(decideFactoryMerge({ ...candidate, headPatchId: otherPatch }).eligible, false);
  assert.equal(decideFactoryMerge({ ...candidate, headPatchId: null }).eligible, false);
  assert.equal(coversHead(latestSignedVerdict(candidate.reviews, { verify: candidate.verify }), newHead, otherPatch), false);
  // The signature binds patch-id too: a refusal's signature cannot be
  // replayed as an approval over the carried diff.
  const forged = signedPatch(oldHead, "approve", patch, sigFor(oldHead, "refuse", patch));
  assert.equal(decideFactoryMerge({ ...candidate, reviews: [forged] }).eligible, false);
  // Legacy head-only markers keep working exactly as before.
  const legacy = (sha: string, verdict: string) => ({
    author: "mordecai-factory[bot]", createdAt: now,
    body: `<!-- factory:verdict:${verdict} -->\n<!-- factory:reviewed:${sha}:${
      createHmac("sha256", key).update(signedMessage(sha, verdict)).digest("hex")} -->`,
  });
  assert.equal(decideFactoryMerge({ ...candidate, reviews: [legacy(newHead, "approve")], headPatchId: null }).eligible, true);
  assert.equal(latestSignedVerdict([legacy(newHead, "approve")], { verify: signedVerifier(key) })?.patchId, null);
});

test("the review picker fans out to the cap and converges after a carried check", () => {
  const candidate = (n: number) => ({
    number: n, headRefName: `factory/${n}-x`, headRefOid: `${n}`.repeat(40),
    entries: [], isDraft: false, isCrossRepository: false as const,
  });
  assert.deepEqual(pickReviews([candidate(3), candidate(1), candidate(2)], 2).map((pr) => pr.number), [1, 2]);
  assert.deepEqual(pickReviews([candidate(3), candidate(1), candidate(2)]).map((pr) => pr.number), [1, 2, 3]);
  const draft = { ...candidate(4), isDraft: true };
  const fork = { ...candidate(5), isCrossRepository: true };
  assert.deepEqual(pickReviews([draft, fork, candidate(6)], 3).map((pr) => pr.number), [6]);
});

test("picker and repair predicates honour a carried verdict, and only with its patch-id", () => {
  const key = "test-key-not-used-by-a-live-factory";
  const previous = process.env.FACTORY_APP_KEY;
  process.env.FACTORY_APP_KEY = key;
  try {
    const oldHead = "1".repeat(40);
    const patch = "c".repeat(40);
    const approveSig = createHmac("sha256", key).update(signedMessage(oldHead, "approve", patch)).digest("hex");
    const carriedEntries = [{
      author: "mordecai-factory[bot]", createdAt: now,
      body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${oldHead}:${patch}:${approveSig} -->`,
    }];
    const holder = {
      number: 7, headRefName: "factory/7-x", headRefOid: "7".repeat(40),
      entries: carriedEntries, isDraft: false, isCrossRepository: false as const,
      hasPublishedCheck: true,
    };
    // Carried check already published on this head: converged, no re-review.
    assert.equal(needsReview({ ...holder, headPatchId: patch }), false);
    // Changed diff: the carried verdict does not count.
    assert.equal(needsReview({ ...holder, headPatchId: "d".repeat(40) }), true);
    // No check on this head yet (merge-only push): still needs the run that
    // publishes the carried check.
    assert.equal(needsReview({ ...holder, hasPublishedCheck: false, headPatchId: patch }), true);

    const refuseSig = createHmac("sha256", key).update(signedMessage(oldHead, "refuse", patch)).digest("hex");
    const fixBase = {
      number: 33, headRefName: "factory/21-mordecai", headRefOid: "2".repeat(40),
      failingChecks: [] as string[], labels: [] as string[],
      entries: [{
        author: "mordecai-factory[bot]", createdAt: now,
        body: `<!-- factory:findings -->\n<!-- factory:verdict:refuse -->\n<!-- factory:reviewed:${oldHead}:${patch}:${refuseSig} -->`,
      }],
    };
    assert.match(repairReason({ ...fixBase, headPatchId: patch }) ?? "", /refused/);
    assert.equal(repairReason({ ...fixBase, headPatchId: "e".repeat(40) }), null);
    assert.equal(repairReason({ ...fixBase }), null);
  } finally {
    if (previous === undefined) delete process.env.FACTORY_APP_KEY;
    else process.env.FACTORY_APP_KEY = previous;
  }
});

test("patch-id is stable for the same diff and changes with its content", () => {
  const a = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n const a = 1;\n-var b = 2;\n+var b = 3;\n";
  const shifted = a.replace("@@ -1,2 +1,2 @@", "@@ -40,2 +40,2 @@");
  const changed = a.replace("var b = 3", "var b = 4");
  assert.equal(patchIdFromDiff(a), patchIdFromDiff(shifted));
  assert.notEqual(patchIdFromDiff(a), patchIdFromDiff(changed));
  assert.equal(patchIdFromDiff(""), null);
  assert.equal(patchIdFromDiff("not a diff"), null);
});

test("review plan picks lenses deterministically and gates parallel dispatch on diff size", () => {
  const small = "diff --git a/src/lib/auth.server.ts b/src/lib/auth.server.ts\n--- a/src/lib/auth.server.ts\n+++ b/src/lib/auth.server.ts\n@@ -1 +1 @@\n-old\n+new\n";
  const pr = { number: 9, headRefOid: "1".repeat(40), baseRefOid: "0".repeat(40), comments: [], reviews: [] };
  const plan = buildReviewPlan(pr, small, "f".repeat(40));
  assert.deepEqual(plan.changedPaths, ["src/lib/auth.server.ts"]);
  assert.deepEqual(plan.lenses, ["security", "architecture"]);
  assert.equal(plan.parallelLenses, false);
  assert.equal(plan.carryOver, false);
  const big = small.repeat(120);
  const bigPlan = buildReviewPlan(pr, big, "f".repeat(40));
  assert.equal(bigPlan.parallelLenses, true);
  // Merge-only head: prior signed-shaped marker with the same patch-id.
  const priorBody = `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${"3".repeat(40)}:${"f".repeat(40)}:${"a".repeat(64)} -->`;
  const withPrior = {
    ...pr,
    comments: [{ body: priorBody, createdAt: now, author: { login: "mordecai-factory[bot]" } }],
  };
  const carried = buildReviewPlan(withPrior, small, "f".repeat(40));
  assert.equal(carried.carryOver, true);
  assert.equal((carried.priorReview as { head: string }).head, "3".repeat(40));
  const changed = buildReviewPlan(withPrior, small, "e".repeat(40));
  assert.equal(changed.carryOver, false);
});

test("patch-id keeps whitespace: an indent-only push cannot inherit an approval", () => {
  const diff = (indent: string) => [
    "diff --git a/app.py b/app.py",
    "index 1111111..2222222 100644",
    "--- a/app.py",
    "+++ b/app.py",
    "@@ -1,2 +1,2 @@",
    " def f():",
    `-${indent}return 1`,
    `+${indent}return 2`,
    "",
  ].join("\n");
  const four = patchIdFromDiff(diff("    "));
  const two = patchIdFromDiff(diff("  "));
  assert.match(four ?? "", /^[0-9a-f]{40}$/);
  assert.notEqual(four, two);
  // Identical text keeps one identity, so a merge-only head still carries.
  assert.equal(four, patchIdFromDiff(diff("    ")));
});

test("a stranger cannot park or resume a Change with a marker", () => {
  const writers = new Set(["github-actions[bot]", "Cabeda"]);
  assert.equal(latestBlockedBy([{ body: "<!-- factory:blocked-by:#7 -->", author: "visitor" }], writers), null);
  assert.equal(latestBlockedBy([{ body: "<!-- factory:blocked-by:#7 -->", author: "github-actions[bot]" }], writers), 7);
  // Without a writer set the helper stays useful for plain bodies (tests, logs).
  assert.equal(latestBlockedBy(["<!-- factory:blocked-by:#9 -->"]), 9);
});

test("only ledger writers can spend or refund an Attempt", () => {
  const spend = { body: "factory: attempt", author: { login: "github-actions[bot]" } };
  const guestRefund = { body: "factory:attempt-refund", author: { login: "visitor" } };
  const guestSpend = { body: "factory: attempt", author: { login: "visitor" } };
  assert.equal(netAttempts([spend, guestRefund], "Cabeda", "factory: attempt"), 1);
  assert.equal(netAttempts([spend, guestSpend, guestRefund], "Cabeda", "factory: attempt"), 1);
  const ownRefund = { body: "factory:attempt-refund", author: { login: "github-actions[bot]" } };
  assert.equal(netAttempts([spend, ownRefund], "Cabeda", "factory: attempt"), 0);
  assert.equal(refundCount([guestRefund, guestRefund, guestRefund], "Cabeda"), 0);
  assert.equal(refundCount([ownRefund, guestRefund], "Cabeda"), 1);
});

test("only a resolved factory Change makes its branch deletable", () => {
  assert.deepEqual(deletableFactoryBranches(
    ["factory/1-work", "factory/2-work", "factory/3-work", "human"],
    [
      { headRefName: "factory/1-work", state: "MERGED" },
      { headRefName: "factory/2-work", state: "OPEN" },
      { headRefName: "factory/3-work", state: "CLOSED" },
    ],
  ), ["factory/1-work", "factory/3-work"]);
  assert.deepEqual(deletableFactoryBranches(["factory/4-work"], []), []);
  // A closed fork PR with a colliding head name says nothing about our ref.
  assert.deepEqual(deletableFactoryBranches(["factory/5-work"], [
    { headRefName: "factory/5-work", state: "CLOSED", isCrossRepository: true },
  ]), []);
  // A closed PR followed by a newer open one on the same head keeps the branch.
  assert.deepEqual(deletableFactoryBranches(["factory/6-work"], [
    { headRefName: "factory/6-work", state: "CLOSED" },
    { headRefName: "factory/6-work", state: "OPEN" },
  ]), []);
});

test("the role token check ranks read < write < admin", () => {
  assert.equal(permissionExceeds("admin", "read"), true);
  assert.equal(permissionExceeds("write", "read"), true);
  assert.equal(permissionExceeds("read", "write"), false);
  assert.equal(permissionExceeds("unknown", "write"), true);
});

test("runtime materialization is pinned and repair validation runs without credentials", () => {
  const read = (name: string) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  for (const name of ["factory-fix-loop.yml", "factory-issue.yml", "factory-merge.yml"]) {
    const workflow = read(name);
    assert.doesNotMatch(workflow, /ref: v1\b/, `${name} must not materialize a floating runtime`);
  }
  // The caller's pin when called (both runtime inputs, or an empty ref the
  // action refuses), the repository variable otherwise.
  const pinned = /ref: \$\{\{ \(inputs\.runtime-repository == ''\) == \(inputs\.runtime-ref == ''\) && \(inputs\.runtime-ref \|\| vars\.FACTORY_RUNTIME_SHA\) \|\| '' \}\}/;
  assert.match(read("factory-fix-loop.yml"), pinned);
  assert.match(read("factory-merge.yml"), pinned);
  assert.match(read("factory-issue.yml"), /ref: \$\{\{ env\.RUNTIME_SHA \}\}/);
  const loop = read("factory-fix-loop.yml");
  assert.match(loop, /node \.factory-runtime\/scripts\/factory\/round-publication\.ts check-body/);
  assert.match(loop, /bash scripts\/factory\/gate\.sh/);
  assert.match(loop, /trusted-handoff\.ts guard "origin\/\$BRANCH" "\$BRANCH" "origin\/main"/);
  const gate = loop.slice(
    loop.indexOf("Validate the tree without credentials"),
    loop.indexOf("Package the round"),
  );
  assert.ok(gate.length > 0);
  assert.doesNotMatch(gate, /GH_TOKEN/);
});

test("the reviewer workflow fans out per PR and binds head/outcome per instance", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/factory-reviewer.yml", import.meta.url), "utf8");
  // Cross-PR fan-out: one matrix over the picker's list, bounded concurrency.
  assert.match(workflow, /matrix:\s*\n\s+pr: \$\{\{ fromJSON\(needs\.pick\.outputs\.prs\) \}\}/);
  assert.match(workflow, /max-parallel: \$\{\{ fromJSON\(needs\.pick\.outputs\.cap \|\| '3'\) \}\}/);
  // Per-instance artifacts: parallel instances can never overwrite each other.
  assert.equal((workflow.match(/name: factory-review-\$\{\{ matrix\.pr \}\}/g) ?? []).length, 2);
  // Deterministic pre-pass runs on the trusted runner; the agent is skipped
  // only on a patch-id carry-over (publication re-verifies under its key).
  assert.match(workflow, /review-plan\.ts context\/pr\.json context\/diff\.patch/);
  assert.match(workflow, /carryover != 'true'/);
  // Head and outcome are runner-written after the container exits.
  assert.match(workflow, /printf '%s' "\$\{\{ steps\.head\.outputs\.sha \}\}" > review-artifact\/head/);
  assert.match(workflow, /printf '%s' "\$\{\{ steps\.review\.outcome \}\}" > review-artifact\/agent-outcome/);
});

test("the daily workflow stays behind the pause switch and key masks are not chain-blind", () => {
  const daily = readFileSync(new URL("../.github/workflows/factory-daily.yml", import.meta.url), "utf8");
  // Direct runs keep both switches; only the generated caller's module flag replaces them.
  const gate = /if: >-\n {6}vars\.FACTORY_PAUSED == 'false' && vars\.FACTORY_MODEL != '' &&\n {6}\(inputs\.module-enabled == true \|\|\n {7}\(vars\.FACTORY_DAILY_ENABLED == 'true' && vars\.FACTORY_AUXILIARY == 'true'\)\)\n/g;
  assert.equal((daily.match(gate) ?? []).length, 2);
  // The provider-key mask was removed until a chain-aware helper exists (#65).
  for (const name of ["factory-daily.yml", "factory-fix.yml", "factory-fix-loop.yml", "factory-issue.yml", "factory-janitor.yml", "factory-reviewer.yml", "factory-sweep.yml"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(workflow, /contains\(format\('\{0\},\{1\}', vars\.FACTORY_MODEL/, name);
  }
});

test("repair bodies preserve cross-repo closing references instead of collapsing to bare numbers", async () => {
  const { repairBody } = await import("../scripts/factory/round-publication.ts");
  const dir = mkdtempSync(join(tmpdir(), "factory-rp-xrepo-"));
  try {
    const sections = "## Summary\ns\n## Evidence\ne\n## Merge Danger\nd\n";
    const previous = `${sections}Closes other/repo#7\n`;
    writeFileSync(join(dir, "pr-body.md"), `${sections}Closes #7\n`);
    const calls: string[][] = [];
    const run = (_command: string, args: string[]) => {
      calls.push(args);
      return JSON.stringify({ body: previous, headRefOid: "a".repeat(40) });
    };
    assert.throws(() => repairBody(dir, { repository: "owner/repo", pr: 11, head: "a".repeat(40) }, run, true));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], "view");
    // Same cross-repo reference in the repair body still publishes, and a
    // same-repo qualified reference normalises to its bare form.
    writeFileSync(join(dir, "pr-body.md"), previous);
    repairBody(dir, { repository: "owner/repo", pr: 11, head: "a".repeat(40) }, run, true);
    assert.equal(calls.length, 3);
    writeFileSync(join(dir, "pr-body.md"), `${sections}Closes owner/repo#7\n`);
    const bareRun = (_command: string, args: string[]) => {
      calls.push(args);
      return JSON.stringify({ body: `${sections}Closes #7\n`, headRefOid: "a".repeat(40) });
    };
    repairBody(dir, { repository: "owner/repo", pr: 11, head: "a".repeat(40) }, bareRun, true);
    assert.equal(calls.length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attempt.ts exits 2 when the ledger comments view fails after a successful probe", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-attempt-view-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  *"pr view"*"--json number"*) echo 1873 ;;
  *"pr view"*) echo "HTTP 502" >&2; exit 1 ;;
  *"pr comment"*) exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
    const attempt = new URL("../scripts/factory/attempt.ts", import.meta.url).pathname;
    const repoRoot = new URL("../", import.meta.url).pathname;
    for (const args of [["1873", "review"], ["1873", "review", "--set"]]) {
      writeFileSync(calls, "");
      const result = spawnSync(process.execPath, [attempt, ...args], {
        cwd: repoRoot, encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "99" },
      });
      assert.equal(result.status, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /cannot read the Attempt ledger/);
      assert.doesNotMatch(readFileSync(calls, "utf8"), /pr comment/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attempt.ts reads a ledger payload larger than Node's default 1 MiB buffer", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-attempt-big-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const payload = JSON.stringify({
      comments: [{ body: `<!-- visitor -->${"x".repeat(2 * 1024 * 1024)}`, author: { login: "visitor" } }],
      labels: [],
    });
    writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in
  *"pr view"*"--json number"*) echo 1873 ;;
  *"pr view"*) cat "$PAYLOAD" ;;
esac
exit 0
`, { mode: 0o755 });
    const payloadPath = join(dir, "payload.json");
    writeFileSync(payloadPath, payload);
    const attempt = new URL("../scripts/factory/attempt.ts", import.meta.url).pathname;
    const repoRoot = new URL("../", import.meta.url).pathname;
    const result = spawnSync(process.execPath, [attempt, "1873", "review"], {
      cwd: repoRoot, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PAYLOAD: payloadPath, GITHUB_REPOSITORY: "owner/repo", GITHUB_RUN_ID: "99" },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /0 of \d+ Attempts used/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("housekeep never update-branches a behind-base Change already held needs-human", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-housekeep-behind-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    writeFileSync(join(bin, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
const all = args.join(" ");
if (args[0] === "issue" && args[1] === "list") { console.log("[]"); process.exit(0); }
if (args[0] === "api") { console.log("[[]]"); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") {
  if (args.includes("all")) { console.log("[]"); process.exit(0); }
  console.log(JSON.stringify([
    { number: 10, reviewDecision: "APPROVED", labels: [{ name: "needs-human" }], mergeStateStatus: "BEHIND", headRefName: "factory/10-held" },
    { number: 11, reviewDecision: "APPROVED", labels: [], mergeStateStatus: "BEHIND", headRefName: "factory/11-live" },
  ]));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({ headRefOid: "a".repeat(40), comments: [], reviews: [] }));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
    const housekeep = new URL("../scripts/factory/housekeep.ts", import.meta.url).pathname;
    const repoRoot = new URL("../", import.meta.url).pathname;
    const result = spawnSync(process.execPath, [housekeep], {
      cwd: repoRoot, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, GITHUB_REPOSITORY: "owner/repo" },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    const logged = readFileSync(calls, "utf8");
    assert.doesNotMatch(logged, /"update-branch","10"/);
    assert.match(logged, /"update-branch","11"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Slice a workflow step's `run: |` block by indentation. */
function stepRun(text: string, name: string): string {
  const at = text.indexOf(`- name: ${name}`);
  assert.ok(at >= 0, `missing step: ${name}`);
  const runAt = text.indexOf("run: |", at);
  assert.ok(runAt >= 0, `step has no run block: ${name}`);
  const rest = text.slice(runAt + "run: |\n".length);
  const lines = rest.split("\n");
  const indent = (lines[0].match(/^ */) ?? [""])[0].length;
  const out: string[] = [];
  for (const line of lines) {
    const own = (line.match(/^ */) ?? [""])[0].length;
    if (line.trim() !== "" && own < indent) break;
    out.push(line.slice(indent));
  }
  return out.join("\n");
}

test("the round-budget workflow step treats exit 1 with the `budget spent` output as spent and fails on ledger errors", () => {
  const workflow = readFileSync(new URL("../.github/workflows/factory-fix-loop.yml", import.meta.url), "utf8");
  const run = stepRun(workflow, "Check the round budget");
  const dir = mkdtempSync(join(tmpdir(), "factory-budget-step-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const calls = join(dir, "calls");
    writeFileSync(join(bin, "node"), `#!/bin/sh
printf '%s\\n' "node $*" >> "$CALLS"
case "$*" in
  *"--set"*)
    printf '%s' "$SET_TEXT"
    exit "$SET_EXIT" ;;
  *)
    printf '%s' "$CHECK_TEXT"
    exit "$CHECK_EXIT" ;;
esac
`, { mode: 0o755 });
    writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "gh $*" >> "$CALLS"
exit 0
`, { mode: 0o755 });
    const execute = (env: Record<string, string>) => {
      writeFileSync(calls, "");
      const output = join(dir, "out");
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-euc", run], {
        cwd: dir, encoding: "utf8",
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, GITHUB_OUTPUT: output,
          GITHUB_REPOSITORY: "owner/repo", PR: "11", CHECK_EXIT: "0", CHECK_TEXT: "", SET_EXIT: "0", SET_TEXT: "",
          ...env,
        },
      });
      return { result, calls: readFileSync(calls, "utf8"), output: readFileSync(output, "utf8") };
    };
    const spent = execute({ CHECK_EXIT: "1", CHECK_TEXT: "Change 11: 3 of 3 Attempts used — budget spent" });
    assert.equal(spent.result.status, 0, spent.result.stderr);
    assert.match(spent.calls, /gh pr comment 11 --repo owner\/repo/);
    assert.match(spent.calls, /three fix rounds are spent/);
    assert.equal(spent.output, "run=false\n");
    assert.doesNotMatch(spent.calls, /--set/);

    const crash = execute({ CHECK_EXIT: "2", CHECK_TEXT: "HTTP 502" });
    assert.equal(crash.result.status, 2, crash.result.stderr);
    assert.doesNotMatch(crash.calls, /pr comment/);
    assert.equal(crash.output, "");

    const falseSpent = execute({ CHECK_EXIT: "1", CHECK_TEXT: "Change 11: 1 of 3 Attempts used" });
    assert.notEqual(falseSpent.result.status, 0);
    assert.doesNotMatch(falseSpent.calls, /pr comment/);
    assert.equal(falseSpent.output, "");

    const open = execute({ CHECK_EXIT: "0", CHECK_TEXT: "Change 11: 1 of 3 Attempts used" });
    assert.equal(open.result.status, 0, open.result.stderr);
    assert.equal(open.output, "run=true\n");
    assert.match(open.calls, /attempt\.ts 11 review --set/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the technical-retry workflow path fails loudly on ledger exit >= 2 and retries only on exit 0", () => {
  const workflow = readFileSync(new URL("../.github/workflows/factory-fix-loop.yml", import.meta.url), "utf8");
  const start = workflow.indexOf('kind="$(HANDOFF_DIR="$HANDOFF_DIR" node --input-type=module');
  const end = workflow.indexOf('if [ ! -f "$HANDOFF_DIR/reply.md" ]; then', start + 1);
  assert.ok(start > 0 && end > start);
  const lineStart = workflow.lastIndexOf("\n", start) + 1;
  const rawSlice = workflow.slice(lineStart, end);
  const lines = rawSlice.split("\n");
  const baseIndent = Math.min(...lines.filter((line) => line.trim() !== "").map((line) => (line.match(/^ */) ?? [""])[0].length));
  const snippet = lines.map((line) => line.slice(baseIndent)).join("\n");
  const dir = mkdtempSync(join(tmpdir(), "factory-retry-path-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const handoff = join(dir, ".factory-handoff");
    mkdirSync(handoff, { recursive: true });
    writeFileSync(join(handoff, "status"), "blocked\n");
    const calls = join(dir, "calls");
    writeFileSync(join(bin, "node"), `#!/bin/sh
printf '%s\\n' "node $*" >> "$CALLS"
case "$*" in
  *attempt.ts*) exit "$ATTEMPT_EXIT" ;;
  *refund-count.ts*) echo 0; exit 0 ;;
  *--input-type=module*)
    code="$(cat)"
    case "$code" in
      *writeFileSync*) printf '<!-- factory:block:technical -->\\nblocked\\n' > "$HANDOFF_DIR/decision.md" ;;
      *) printf '%s\\n' "$KIND" ;;
    esac ;;
esac
exit 0
`, { mode: 0o755 });
    writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "gh $*" >> "$CALLS"
case "$*" in
  *"pr view"*) echo "head abc1234, mergeable=true" ;;
esac
exit 0
`, { mode: 0o755 });
    const execute = (env: Record<string, string>) => {
      writeFileSync(calls, "");
      const result = spawnSync("bash", ["-euc", `set -euo pipefail\nif true; then\n${snippet}`], {
        cwd: dir, encoding: "utf8",
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, HANDOFF_DIR: handoff,
          GITHUB_REPOSITORY: "owner/repo", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1",
          PR: "11", KIND: "technical", ATTEMPT_EXIT: "0", ...env,
        },
      });
      return { result, calls: readFileSync(calls, "utf8") };
    };
    const retry = execute({ ATTEMPT_EXIT: "0" });
    assert.equal(retry.result.status, 0, retry.result.stderr);
    assert.match(retry.calls, /gh pr comment 11 --repo owner\/repo --body-file/);
    assert.doesNotMatch(retry.calls, /--add-label/);
    assert.match(readFileSync(join(handoff, "decision.md"), "utf8"), /factory:retry/);

    const fallthrough = execute({ ATTEMPT_EXIT: "1" });
    assert.equal(fallthrough.result.status, 0, fallthrough.result.stderr);
    assert.match(fallthrough.calls, /--add-label needs-human/);

    const ledgerDown = execute({ ATTEMPT_EXIT: "2" });
    assert.equal(ledgerDown.result.status, 2, ledgerDown.result.stderr);
    assert.doesNotMatch(ledgerDown.calls, /pr comment/);
    assert.doesNotMatch(ledgerDown.calls, /--add-label/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
