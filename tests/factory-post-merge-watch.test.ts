import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildWatchReport, renderWatchReport, type FollowUpReport, type LandingRef, type WatchInput } from "../scripts/factory/post-merge-watch.ts";

const merged = "2026-12-01T00:00:00Z";
const day = (n: number) => new Date(Date.parse(merged) + n * 86_400_000).toISOString();
const landing = (prNumber: number, extra: Partial<LandingRef> = {}): LandingRef => ({
  issue: prNumber, prNumber, landedSha: `${prNumber}`.repeat(40).slice(0, 40), mergedAt: merged, ...extra,
});
const report = (over: Partial<FollowUpReport>): FollowUpReport => ({
  reportId: "r1", kind: "regression-report", confirmed: true, at: day(3), source: "issue", ...over,
});
const watch = (landings: LandingRef[], reports: FollowUpReport[], asOf = day(10)): WatchInput => ({ landings, reports, asOf });

test("clean observed, rollback, multiple reports of one regression, unrelated revert", () => {
  const r = buildWatchReport(watch(
    [landing(33, { followUpComplete: true }), landing(34), landing(35)],
    [
      report({ reportId: "clean33", kind: "owner-disposition", disposition: "clean", relatedPrNumber: 33, at: day(7) }),
      report({ reportId: "rev34", kind: "revert", relatedPrNumber: 34, severity: "severe", at: day(2) }),
      report({ reportId: "rev34", kind: "revert", relatedPrNumber: 34, severity: "severe", at: day(2) }),
      report({ reportId: "bug34", kind: "incident", relatedPrNumber: 34, at: day(4) }),
      report({ reportId: "unrel", kind: "revert", relatedPrNumber: 999, relatedSha: "z".repeat(40), at: day(2) }),
    ],
  ));
  const byPr = Object.fromEntries(r.landings.map((l) => [l.prNumber, l.outcome]));
  assert.deepEqual(byPr, { 33: "verified-clean", 34: "affected-confirmed", 35: "no-signal" });
  assert.equal(r.observedLandings, 2);
  assert.equal(r.affectedConfirmed, 1);
  assert.equal(r.rate, 0.5);
  assert.equal(r.stopForOwnerReview, true);
  assert.equal(r.landings.find((l) => l.prNumber === 34)?.severeConfirmed, true);
  assert.match(renderWatchReport(r), /STOP for owner review: YES/);
});

test("suspected, disputed, late-reported and immature are separate from the 7-day rate", () => {
  const r = buildWatchReport(watch(
    [landing(41), landing(42, { followUpComplete: true }), landing(43), landing(44, { mergedAt: day(9) })],
    [
      report({ reportId: "sus41", confirmed: false, relatedPrNumber: 41 }),
      report({ reportId: "bad42", relatedPrNumber: 42 }),
      report({ reportId: "clean42", kind: "owner-disposition", disposition: "clean", relatedPrNumber: 42, at: day(6) }),
      report({ reportId: "late43", relatedPrNumber: 43, at: day(9) }),
    ],
    day(10),
  ));
  const byPr = Object.fromEntries(r.landings.map((l) => [l.prNumber, l.outcome]));
  assert.equal(byPr[41], "affected-suspected");
  assert.equal(byPr[42], "disputed");
  assert.equal(byPr[43], "late-reported");
  assert.equal(byPr[44], "immature");
  assert.equal(r.affectedConfirmed, 0);
  assert.equal(r.observedLandings, 1); // the disputed landing had full coverage
  assert.equal(r.rate, 0);
  assert.equal(r.stopForOwnerReview, false);
});

test("exact seven-day boundary is observed; one hour short is immature", () => {
  const exact = buildWatchReport(watch(
    [landing(51, { followUpComplete: true })],
    [report({ reportId: "clean51", kind: "owner-disposition", disposition: "clean", relatedPrNumber: 51, at: day(7) })],
    day(7),
  ));
  assert.equal(exact.landings[0].outcome, "verified-clean");
  assert.equal(exact.observedLandings, 1);

  const short = new Date(Date.parse(day(7)) - 3_600_000).toISOString();
  const immature = buildWatchReport(watch(
    [landing(51, { followUpComplete: true })],
    [report({ reportId: "clean51", kind: "owner-disposition", disposition: "clean", relatedPrNumber: 51, at: day(6) })],
    short,
  ));
  assert.equal(immature.landings[0].outcome, "immature");
  assert.equal(immature.observedLandings, 0);
  assert.equal(immature.rate, null);
});

test("a report arriving after day seven is late, even when confirmed and severe", () => {
  const r = buildWatchReport(watch(
    [landing(61, { followUpComplete: true })],
    [report({ reportId: "late61", kind: "revert", relatedPrNumber: 61, severity: "severe", at: day(8) })],
    day(12),
  ));
  assert.equal(r.landings[0].outcome, "late-reported");
  assert.equal(r.affectedConfirmed, 0);
  assert.equal(r.stopForOwnerReview, false);
  assert.match(renderWatchReport(r), /late-reported: 1/);
});

test("CLI --input renders the watch report offline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "factory-watch-"));
  try {
    const file = path.join(root, "input.json");
    writeFileSync(file, JSON.stringify(watch(
      [landing(33, { issue: 16, followUpComplete: true })],
      [],
    )));
    const script = new URL("../scripts/factory/post-merge-watch.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--input", file, "--markdown"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /verified clean: 0/);
    assert.match(run.stdout, /no signal: 1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
