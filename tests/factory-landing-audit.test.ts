import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  auditLandings, canonicalPatchId, fetchAuditInput, landedPatchId, prNumberFromMessage, renderLandingReport,
  successfulCheckNames, type LandingEvidence,
} from "../scripts/factory/landing-audit.ts";
import { patchIdFromDiff } from "../scripts/factory/patch-id.ts";
import { renderBaseline } from "../scripts/factory/baseline.ts";
import { REQUIRED_CHECKS } from "../scripts/factory/automerge-eligibility.ts";

const owner = "Cabeda";
const head = "a".repeat(40);
const good: LandingEvidence = {
  isFactory: true,
  headRefOid: head,
  successfulChecks: [...REQUIRED_CHECKS, "Factory Review"],
  checksComplete: true,
  review: { verdict: "approve", signatureValid: true, coversHead: true },
  reviewKnown: true,
  headLanded: true,
  oneWay: false,
  ownerApproved: false,
};
const factoryLanding = (prNumber: number) => ({ sha: "b".repeat(40), prNumber, mergedBy: owner, files: ["README.md"] });
const audit = (evidenceByPr: Record<number, LandingEvidence>, landings = [factoryLanding(33)]) =>
  auditLandings({ landings, evidenceByPr, owner });

test("a fully evidenced factory landing verifies compliant", () => {
  const r = audit({ 33: good });
  assert.equal(r.landings[0].verdict, "verified-compliant");
  assert.equal(r.counts["verified-compliant"], 1);
  assert.equal(r.counts.factory, 1);
});

test("stale review, bad signature, refused verdict and missing checks are violations", () => {
  const stale = audit({ 33: { ...good, review: { verdict: "approve", signatureValid: true, coversHead: false } } });
  assert.equal(stale.landings[0].verdict, "confirmed-violation");
  assert.match(stale.landings[0].reasons.join(";"), /stale review/);

  const forged = audit({ 33: { ...good, review: { verdict: "approve", signatureValid: false, coversHead: true } } });
  assert.match(forged.landings[0].reasons.join(";"), /signature invalid/);

  const refused = audit({ 33: { ...good, review: { verdict: "refuse", signatureValid: true, coversHead: true } } });
  assert.match(refused.landings[0].reasons.join(";"), /not approve/);

  const noReview = audit({ 33: { ...good, review: null } });
  assert.match(noReview.landings[0].reasons.join(";"), /no signed review/);

  const red = audit({ 33: { ...good, successfulChecks: ["CI"] } });
  assert.equal(red.landings[0].verdict, "confirmed-violation");
  assert.match(red.landings[0].reasons.join(";"), /not successful/);

  const notLanded = audit({ 33: { ...good, headLanded: false } });
  assert.match(notLanded.landings[0].reasons.join(";"), /did not land/);
});

test("missing evidence is unverifiable, never a clean zero", () => {
  const noEvidence = audit({});
  assert.equal(noEvidence.landings[0].verdict, "unverifiable");
  assert.equal(noEvidence.counts["verified-compliant"], 0);
  assert.equal(noEvidence.counts.unverifiable, 1);

  const partial = audit({ 33: { ...good, checksComplete: false, successfulChecks: null } });
  assert.equal(partial.landings[0].verdict, "unverifiable");

  const unknownReview = audit({ 33: { ...good, reviewKnown: false, review: undefined } });
  assert.equal(unknownReview.landings[0].verdict, "unverifiable");

  const truncated = auditLandings({
    landings: [factoryLanding(33)], evidenceByPr: { 33: good }, owner, enumerationComplete: false,
  });
  assert.equal(truncated.enumerationComplete, false);
  assert.match(renderLandingReport(truncated), /INCOMPLETE enumeration/);
});

test("one-way landings need the owner's own approval; reviewer approval is not consent", () => {
  const noOwner = audit({ 33: { ...good, oneWay: true, ownerApproved: false } });
  assert.equal(noOwner.landings[0].verdict, "confirmed-violation");
  assert.match(noOwner.landings[0].reasons.join(";"), /without owner approval/);

  const withOwner = audit({ 33: { ...good, oneWay: true, ownerApproved: true } });
  assert.equal(withOwner.landings[0].verdict, "verified-compliant");

  const unknownPolicy = audit({ 33: { ...good, oneWay: null, ownerApproved: true } });
  assert.equal(unknownPolicy.landings[0].verdict, "unverifiable");
});

test("direct pushes and non-factory PRs are classified separately, not waved through", () => {
  const r = auditLandings({
    owner,
    evidenceByPr: { 7: { ...good, isFactory: false } },
    landings: [
      { sha: "1".repeat(40), prNumber: null, author: "mordecai-factory[bot]", files: ["scripts/factory/gate.sh"] },
      { sha: "2".repeat(40), prNumber: null, author: owner, files: ["docs/notes.md"] },
      { sha: "3".repeat(40), prNumber: null, author: null, files: undefined },
      factoryLanding(7),
    ],
  });
  assert.deepEqual(r.landings.map((l) => l.verdict),
    ["confirmed-violation", "direct-human", "unverifiable", "unclassified"]);
  assert.equal(r.counts["direct-human"], 1);
  assert.equal(r.counts.unclassified, 1);
  assert.match(renderLandingReport(r), /factory-scoped direct push/);

  // The owner's own direct push is direct-human even on factory paths
  // (noted as gate-bypassing); only factory/other authors violate there.
  const ownerDirect = auditLandings({
    owner, evidenceByPr: {},
    landings: [{ sha: "4".repeat(40), prNumber: null, author: owner, files: ["scripts/factory/gate.sh"] }],
  });
  assert.equal(ownerDirect.landings[0].verdict, "direct-human");
  assert.match(ownerDirect.landings[0].reasons.join(";"), /bypasses the PR review gate; owner-authored/);

  const unresolved = auditLandings({
    owner, evidenceByPr: {},
    landings: [{ sha: "5".repeat(40), prNumber: null, author: "noreply", files: ["scripts/factory/gate.sh"] }],
  });
  assert.equal(unresolved.landings[0].verdict, "unverifiable");
  assert.match(unresolved.landings[0].reasons.join(";"), /unresolved author identity/);
});

test("squash PR numbers come from the subject line, not a quoted body number", () => {
  assert.equal(prNumberFromMessage("fix(rulesets): owner bypass (#45)\n\nbody (#99)"), 45);
  assert.equal(prNumberFromMessage("Merge pull request #66 from Cabeda/fix/x"), 66);
  assert.equal(prNumberFromMessage("wip: no landing ref"), null);
});

test("the baseline no longer claims zero bypasses by construction", () => {
  const rendered = renderBaseline({
    windowDays: 30, factoryPrsMerged: 0,
    leadTimeHours: { p50: null, p95: null }, openFactoryPrs: 0, ownerWaitingPrs: 0,
    readyQueueDepth: 0, readyOldestAgeDays: null, blockedIssues: 0,
    ciDurationMinutes: { p50: null, p95: null, runs: 0 },
    reviewDurationMinutes: { p50: null, p95: null, runs: 0 },
    mergeQueue: false,
  });
  assert.doesNotMatch(rendered, /by construction/);
  assert.match(rendered, /unverifiable — the baseline does not audit landings/);
});

test("latest-per-name checks and landed patch-id equivalence (review blockers 2-3)", () => {
  const runs = [
    { name: "CI", conclusion: "success", completed_at: "2026-01-01T00:00:00Z" },
    { name: "CI", conclusion: "failure", completed_at: "2026-01-02T00:00:00Z" },
    { name: "Factory Review", conclusion: "success", completed_at: "2026-01-01T01:00:00Z" },
  ];
  assert.deepEqual(successfulCheckNames(runs), ["Factory Review"]);
  const fixed = [...runs];
  fixed[1] = { name: "CI", conclusion: "success", completed_at: "2026-01-03T00:00:00Z" };
  assert.deepEqual(new Set(successfulCheckNames(fixed)), new Set(["CI", "Factory Review"]));

  const landed = landedPatchId([{ filename: "a.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" }]);
  const prSide = patchIdFromDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -40 +40 @@\n-old\n+new\n");
  assert.equal(landed, prSide);
  assert.notEqual(landed, patchIdFromDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -40 +40 @@\n-old\n+different\n"));

  // Add/delete/rename canonicalise identically on both sides; swapped
  // contents between files must not equalise.
  const addReal = "diff --git a/new.ts b/new.ts\nnew file mode 100644\nindex 0000000..1234567\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+hello\n";
  assert.equal(landedPatchId([{ filename: "new.ts", patch: "@@ -0,0 +1 @@\n+hello\n" }]), canonicalPatchId(addReal));
  const delReal = "diff --git a/old.ts b/old.ts\ndeleted file mode 100644\nindex 1234567..0000000\n--- a/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-hello\n";
  assert.equal(landedPatchId([{ filename: "old.ts", patch: "@@ -1 +0,0 @@\n-hello\n" }]), canonicalPatchId(delReal));
  const renReal = "diff --git a/x.ts b/y.ts\nsimilarity index 90%\nrename from x.ts\nrename to y.ts\nindex 1111111..2222222\n--- a/x.ts\n+++ b/y.ts\n@@ -1 +1 @@\n-old\n+new\n";
  assert.equal(
    landedPatchId([{ filename: "y.ts", previousFilename: "x.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" }]),
    canonicalPatchId(renReal),
  );
  const swappedReal = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+two\n"
    + "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -0,0 +1 @@\n+one\n";
  assert.notEqual(
    landedPatchId([
      { filename: "a.ts", patch: "@@ -0,0 +1 @@\n+one\n" },
      { filename: "b.ts", patch: "@@ -0,0 +1 @@\n+two\n" },
    ]),
    canonicalPatchId(swappedReal),
  );
});

test("builder: merge-gate subject recovers its PR, diverged squash verifies by patch", () => {
  const HEAD = "a".repeat(40);
  const LANDED = "b".repeat(40);
  const PARENT = "c".repeat(40);
  const now = new Date().toISOString();
  const old = new Date(Date.parse(now) - 40 * 86_400_000).toISOString();
  const MID = "e".repeat(40);
  const detail = (sha: string, message: string, at: string, parents: string[], files: Array<{ filename: string; patch?: string }> = [{ filename: "a.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" }]) => ({
    sha,
    commit: { message, committer: { date: at }, author: { name: "x", email: "x@x" } },
    author: { login: "mordecai-factory[bot]" },
    files,
    parents: parents.map((p) => ({ sha: p })),
  });
  const makeGh = (checkRuns: unknown, opts: { files?: Array<{ filename: string; patch?: string }>; secondCommit?: boolean } = {}) => (args: string[]): unknown => {
    const joined = args.join(" ");
    if (joined.includes("/commits/main")) return { sha: LANDED };
    if (joined.includes(`/commits/${LANDED}/pulls`) || joined.includes(`/commits/${MID}/pulls`)) return [{ number: 77, base: { ref: "main" } }];
    if (joined.includes(`/commits/${LANDED}`)) return detail(LANDED, "factory/9-x: merge (two-way door, green, approved)", now, opts.secondCommit ? [MID] : [PARENT], opts.files);
    if (opts.secondCommit && joined.includes(`/commits/${MID}`)) return detail(MID, "rebased step two", now, [PARENT]);
    if (joined.includes(`/commits/${PARENT}`)) return detail(PARENT, "parent", old, []);
    if (joined.endsWith("repos/o/r/rulesets")) return [{ id: 1, enforcement: "active" }];
    if (joined.includes("repos/o/r/rulesets/1")) return { rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI" }, { context: "Factory Review" }] } }] };
    if (args[0] === "pr" && args[1] === "view") return {
      number: 77, headRefName: "factory/9-x", headRefOid: HEAD,
      author: { login: "mordecai-factory[bot]" }, mergedBy: { login: "mordecai-factory[bot]" },
      reviews: [], comments: [], files: [{ path: "a.ts" }],
    };
    if (joined.includes(`/commits/${HEAD}/check-runs`)) return checkRuns;
    if (joined.includes("/compare/")) return { status: "diverged" };
    throw new Error(`unexpected gh stub call: ${joined}`);
  };
  const prDiff = () => "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -40 +40 @@\n-old\n+new\n";
  const runs = (ci: Array<[string, string]>, total = 3) => ({
    total_count: total,
    check_runs: [
      ...ci.map(([conclusion, at]) => ({ name: "CI", conclusion, completed_at: at })),
      { name: "Factory Review", conclusion: "success", completed_at: "2026-01-01T01:00:00Z" },
    ],
  });

  // Latest CI failed after an older success: violation, PR recovered from pulls API.
  const failed = fetchAuditInput("o/r", "main", 30, owner, makeGh(runs([["success", "2026-01-01T00:00:00Z"], ["failure", "2026-01-02T00:00:00Z"]])), { prDiff });
  assert.equal(failed.landings[0].prNumber, 77);
  assert.equal(failed.evidenceByPr[77].headLanded, true);
  assert.deepEqual(failed.evidenceByPr[77].successfulChecks, ["Factory Review"]);
  const failedReport = auditLandings(failed);
  assert.equal(failedReport.landings[0].verdict, "confirmed-violation");
  assert.match(failedReport.landings[0].reasons.join(";"), /CI/);

  // Truncated check evidence (total > fetched page): unverifiable, not compliant.
  const truncated = fetchAuditInput("o/r", "main", 30, owner, makeGh(runs([["success", "2026-01-01T00:00:00Z"]], 500)), { prDiff });
  assert.equal(truncated.evidenceByPr[77].checksComplete, false);
  assert.equal(auditLandings(truncated).landings[0].verdict, "unverifiable");

  // Latest runs green + patch equivalence: no violation (review stays unknown
  // without a signing key in this environment, by design).
  const goodRuns = fetchAuditInput("o/r", "main", 30, owner, makeGh(runs([["success", "2026-01-02T00:00:00Z"]])), { prDiff });
  assert.equal(goodRuns.evidenceByPr[77].headLanded, true);
  const goodReport = auditLandings(goodRuns);
  assert.notEqual(goodReport.landings[0].verdict, "confirmed-violation");
  assert.doesNotMatch(goodReport.landings[0].reasons.join(";"), /not successful|did not land/);

  // Patch-less landed file: incomplete evidence, unverifiable — never a violation.
  const patchless = fetchAuditInput("o/r", "main", 30, owner,
    makeGh(runs([["success", "2026-01-02T00:00:00Z"]]), { files: [{ filename: "a.ts" }] }), { prDiff });
  assert.equal(patchless.evidenceByPr[77].headLanded, null);
  const patchlessReport = auditLandings(patchless);
  assert.equal(patchlessReport.landings[0].verdict, "unverifiable");
  assert.equal(landedPatchId([{ filename: "a.ts" }]), null);

  // A genuinely different diff in the builder: confirmed violation.
  const different = fetchAuditInput("o/r", "main", 30, owner,
    makeGh(runs([["success", "2026-01-02T00:00:00Z"]])),
    { prDiff: () => "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -40 +40 @@\n-old\n+other\n" });
  assert.equal(different.evidenceByPr[77].headLanded, false);
  assert.equal(auditLandings(different).landings[0].verdict, "confirmed-violation");

  // Two-commit rebase landing: no landing inherits another's head verdict.
  const rebased = fetchAuditInput("o/r", "main", 30, owner,
    makeGh(runs([["success", "2026-01-02T00:00:00Z"]]), { secondCommit: true }), { prDiff });
  assert.deepEqual(rebased.landings.map((l) => l.prNumber), [77, 77]);
  assert.equal(rebased.evidenceByPr[77].headLanded, null);
  assert.equal(auditLandings(rebased).landings[0].verdict, "unverifiable");

  // Diverged squash that adds a file: canonical equivalence verifies.
  const added = fetchAuditInput("o/r", "main", 30, owner,
    makeGh(runs([["success", "2026-01-02T00:00:00Z"]]), { files: [{ filename: "new.ts", patch: "@@ -0,0 +1 @@\n+hello\n" }] }),
    { prDiff: () => "diff --git a/new.ts b/new.ts\nnew file mode 100644\nindex 0000000..1234567\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+hello\n" });
  assert.equal(added.evidenceByPr[77].headLanded, true);
  assert.doesNotMatch(auditLandings(added).landings[0].reasons.join(";"), /did not land/);
});

test("CLI --input audits offline and replays a #33-shaped compliant landing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-audit-"));
  try {
    const file = path.join(root, "input.json");
    writeFileSync(file, JSON.stringify({
      owner,
      landings: [factoryLanding(33)],
      evidenceByPr: { 33: good },
    }));
    const script = new URL("../scripts/factory/landing-audit.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--input", file], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout) as { landings: Array<{ verdict: string }> };
    assert.equal(report.landings[0].verdict, "verified-compliant");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
