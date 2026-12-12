import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildAttribution, renderAttribution, type AttributionInput } from "../scripts/factory/delivery-cost.ts";

const fixture: AttributionInput = {
  issues: [
    { issue: 1, qualifyingDelivery: true },
    { issue: 2, qualifyingDelivery: false },
    { issue: 3, qualifyingDelivery: false },
  ],
  interventions: [
    { issue: 1, kind: "planned-authorization", source: "timeline", at: "2026-12-11T00:00:00Z", humanMinutes: null },
    { issue: 1, kind: "planned-approval", source: "review", at: "2026-12-11T01:00:00Z", humanMinutes: 5 },
    { issue: 1, kind: "planned-merge", source: "merge", at: "2026-12-11T02:00:00Z", humanMinutes: 3 },
    { issue: 1, kind: "planned-merge", source: "merge", at: "2026-12-11T02:00:00Z", humanMinutes: 3 },
    { issue: 1, kind: "unknown", source: "comment", at: "2026-12-11T03:00:00Z", humanMinutes: null },
    { issue: 2, kind: "manual-edit", source: "commit", at: "2026-12-11T01:00:00Z", humanMinutes: 25 },
    { issue: 2, kind: "clarification", source: "comment", at: "2026-12-11T01:30:00Z", humanMinutes: null },
    { issue: 2, kind: "unplanned-restart", source: "dispatch", at: "2026-12-11T02:00:00Z", humanMinutes: 10 },
    { issue: 3, kind: "conflict-repair", source: "commit", at: "2026-12-11T01:15:00Z", humanMinutes: 15 },
  ],
  attempts: [
    { issue: 1, runId: "100", attempt: "1", phase: "implement", runnerMinutes: 10, providerUsage: 1000, pricedAmount: 2, currency: "USD", rateVersion: "v1" },
    { issue: 1, runId: "101", attempt: "1", phase: "review", runnerMinutes: 2, providerUsage: 200, pricedAmount: 0.5, currency: "USD", rateVersion: "v1" },
    { issue: 2, runId: "200", attempt: "1", phase: "implement", runnerMinutes: 20, providerUsage: null, pricedAmount: 3, currency: "USD", rateVersion: "v1" },
    { issue: 2, runId: "200", attempt: "2", phase: "implement", runnerMinutes: null, providerUsage: 500, pricedAmount: null, currency: null },
    { issue: 2, runId: "200", attempt: "2", phase: "implement", runnerMinutes: null, providerUsage: 500, pricedAmount: null, currency: null },
    { issue: 3, runId: "300", attempt: "1", phase: "repair", runnerMinutes: 5, providerUsage: 300, pricedAmount: 1.25, currency: "EUR", rateVersion: "v2" },
    { issue: 1, runId: "999", attempt: "1", phase: "implement", runnerMinutes: 99, providerUsage: 99, pricedAmount: 9, currency: "USD", skipped: true },
    { issue: null, runId: "555", attempt: "1", phase: "validate", runnerMinutes: 7, providerUsage: 7, pricedAmount: 99, currency: "USD" },
  ],
};

test("hand-reconciled fixture: successes, failure, retry, rescue, unrelated CI, missing usage", () => {
  const r = buildAttribution(fixture);
  const [i1, i2, i3] = r.issues;
  assert.equal(i1.plannedEvents, 3);
  assert.equal(i1.plannedHumanMinutes, 8);
  assert.equal(i1.rescueEvents, 0);
  assert.equal(i1.unknownEvents, 1);
  assert.equal(i2.rescueEvents, 3);
  assert.equal(i2.unplannedHumanMinutes, 35);
  assert.equal(i3.rescueEvents, 1);
  assert.equal(r.totals.rescueEvents, 4);
  assert.equal(r.totals.unplannedHumanMinutes, 50);
  assert.equal(r.totals.eventsMissingMinutes, 3);
  assert.equal(r.totals.attemptsCounted, 5);
  assert.equal(r.totals.attemptsSkippedExcluded, 1);
  assert.equal(r.totals.unrelatedAttemptsExcluded, 1);
  assert.deepEqual(r.totals.pricedByCurrency, { USD: 5.5, EUR: 1.25 });
  assert.equal(r.totals.unpricedAttempts, 1);
  assert.equal(r.totals.runnerMinutesKnown, 37);
  assert.equal(r.totals.runnerUnknown, 1);
  // Issue 1 is qualifying but carries one unknown-attribution event, so it
  // is deliberately NOT intervention-free (unknown never reads as zero).
  assert.equal(r.totals.interventionFreeShare, 0);
  assert.deepEqual(r.totals.pricedByBucket, { "USD@v1": 5.5, "EUR@v2": 1.25 });
  assert.deepEqual(r.totals.costPerQualifyingDelivery, { "USD@v1": 5.5, "EUR@v2": 1.25 });
  assert.deepEqual(r.totals.rateVersions, ["v1", "v2"]);
  assert.match(renderAttribution(r), /never summed across currencies/);
  assert.match(renderAttribution(r), /elapsed waiting was not converted/);
});

test("no qualifying deliveries: shares and per-delivery cost are undefined, not zero", () => {
  const r = buildAttribution({
    issues: [{ issue: 9, qualifyingDelivery: false }],
    interventions: [],
    attempts: [{ issue: 9, runId: "1", attempt: "1", phase: "implement", pricedAmount: 4, currency: "USD" }],
  });
  assert.equal(r.totals.interventionFreeShare, null);
  assert.equal(r.totals.costPerQualifyingDelivery, null);
  assert.deepEqual(r.totals.pricedByCurrency, { USD: 4 });
  assert.match(r.notes.join(";"), /undefined, not zero/);
  assert.match(renderAttribution(r), /undefined \(no qualifying deliveries\)/);
});

test("same currency under different rate versions never mixes; unknown-only is not intervention-free", () => {
  const mixed = buildAttribution({
    issues: [{ issue: 1, qualifyingDelivery: true }],
    interventions: [
      { issue: 1, kind: "unknown", source: "comment", at: "2026-12-11T01:00:00Z", humanMinutes: 12 },
    ],
    attempts: [
      { issue: 1, runId: "1", attempt: "1", phase: "implement", pricedAmount: 2, currency: "USD", rateVersion: "v1" },
      { issue: 1, runId: "2", attempt: "1", phase: "implement", pricedAmount: 3, currency: "USD", rateVersion: "v2" },
      { issue: 1, runId: "3", attempt: "1", phase: "review", pricedAmount: null, currency: null, rateVersion: "v9" },
    ],
  });
  assert.deepEqual(mixed.totals.pricedByCurrency, { USD: 5 });
  assert.deepEqual(mixed.totals.pricedByBucket, { "USD@v1": 2, "USD@v2": 3 });
  assert.deepEqual(mixed.totals.costPerQualifyingDelivery, { "USD@v1": 2, "USD@v2": 3 });
  assert.deepEqual(mixed.totals.rateVersions, ["v1", "v2"]); // unpriced v9 stays out
  assert.equal(mixed.totals.interventionFreeShare, 0);
  assert.equal(mixed.totals.unknownHumanMinutes, 12);
  assert.equal(mixed.issues[0].unknownHumanMinutes, 12);

  const unpriced = buildAttribution({
    issues: [{ issue: 1, qualifyingDelivery: true }],
    interventions: [],
    attempts: [{ issue: 1, runId: "1", attempt: "1", phase: "implement", pricedAmount: null, currency: null }],
  });
  assert.deepEqual(unpriced.totals.costPerQualifyingDelivery, {});
  assert.match(renderAttribution(unpriced), /none known \(qualifying deliveries exist but nothing is priced\)/);
});

test("CLI --input renders attribution offline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-cost-"));
  try {
    const file = path.join(root, "input.json");
    writeFileSync(file, JSON.stringify(fixture));
    const script = new URL("../scripts/factory/delivery-cost.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--input", file, "--markdown"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Intervention & cost attribution/);
    assert.match(run.stdout, /5\.50 USD/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
