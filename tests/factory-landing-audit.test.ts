import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { auditLandings, prNumberFromMessage, renderLandingReport, type LandingEvidence } from "../scripts/factory/landing-audit.ts";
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
