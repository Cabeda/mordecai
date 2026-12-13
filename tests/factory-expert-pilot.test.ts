import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { verifyPilot, type PilotFinding, type PilotInput } from "../scripts/factory/expert-pilot.ts";

const goal = { outcome: "Fewer players blocked at signup", scope: "src/pages/api/auth", repository: "o/r", revision: "abc123" };
const finding = (over: Partial<PilotFinding>): PilotFinding => ({
  fingerprint: "qa:src/a.ts:x",
  lens: "qa",
  title: "Race on last spot",
  evidenceRefs: ["ev-qa-1"],
  affectedOutcome: "signup completion",
  acceptanceCheck: "concurrent accept leaves exactly one success",
  reversibility: "two-way",
  ...over,
});
const base: PilotInput = {
  goal,
  lenses: [
    { lens: "qa", status: "completed", evidenceRefs: ["ev-qa-1", "ev-qa-2"] },
    { lens: "ux", status: "completed", evidenceRefs: ["ev-ux-1"] },
    { lens: "security", status: "failed", reason: "evidence helper unavailable", evidenceRefs: [] },
  ],
  findings: [],
};

test("seeded gaps: duplicate suppressed, unverified evidence rejected, partial run noted", () => {
  const r = verifyPilot({
    ...base,
    findings: [
      finding({}),
      finding({ evidenceRefs: ["ev-qa-2"] }), // same fingerprint: duplicate
      finding({ fingerprint: "ux:src/b.ts:y", lens: "ux", evidenceRefs: ["ev-qa-1"] }), // not in ux manifest
      finding({ fingerprint: "ux:src/c.ts:z", lens: "ux", evidenceRefs: ["ev-ux-1"], title: "Confusing error" }),
    ],
    decisions: [
      { fingerprint: "qa:src/a.ts:x", decision: "accept" },
      { fingerprint: "ux:src/c.ts:z", decision: "edit", editKind: "minor" },
    ],
  });
  assert.equal(r.valid, true);
  assert.equal(r.partial, true);
  assert.equal(r.retained.length, 2);
  assert.equal(r.suppressedDuplicates.length, 1);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0].reasons.join(";"), /not in lens manifest/);
  assert.equal(r.tally.acceptanceRate, 1);
  assert.equal(r.pilotBar.met, false); // only 2 retained
  assert.equal(r.filingAuthorityEligible, false);
});

test("empty run is valid and quiet; publication enabled is an error", () => {
  const empty = verifyPilot({ ...base, lenses: base.lenses.map((l) => ({ ...l, status: "completed" as const, reason: null })), findings: [] });
  assert.equal(empty.valid, true);
  assert.equal(empty.retained.length, 0);
  assert.match(empty.notes.join(";"), /empty result/);
  assert.equal(empty.pilotBar.met, false);

  const pub = verifyPilot({ ...base, publicationEnabled: true });
  assert.equal(pub.valid, false);
  assert.match(pub.errors.join(";"), /publication must stay disabled/);
});

test("pilot bar: 10 retained, >=80% acceptance, zero retained duplicates, all reviewed", () => {
  const findings = Array.from({ length: 11 }, (_, i) => finding({
    fingerprint: `qa:src/${i}.ts:f${i}`,
    evidenceRefs: ["ev-qa-1"],
    title: `Finding ${i}`,
  }));
  const decisions = findings.map((f, i) => ({
    fingerprint: f.fingerprint,
    decision: i === 10 ? "duplicate" as const : i >= 8 ? "edit" as const : "accept" as const,
    editKind: i >= 8 && i < 10 ? "minor" as const : null,
  }));
  const r = verifyPilot({ ...base, findings, decisions });
  assert.equal(r.retained.length, 10);
  assert.equal(r.tally.acceptanceRate, 1);
  assert.equal(r.pilotBar.zeroDuplicates, true);
  assert.equal(r.pilotBar.met, true);
  assert.equal(r.filingAuthorityEligible, true);

  const unreviewed = verifyPilot({ ...base, findings, decisions: decisions.slice(0, 9) });
  assert.equal(unreviewed.pilotBar.met, false);
  const majorEdit = verifyPilot({
    ...base, findings,
    decisions: decisions.map((d, i) => (i < 3 ? { ...d, decision: "edit" as const, editKind: "major" as const } : d)),
  });
  assert.equal(majorEdit.tally.acceptanceRate, 0.7);
  assert.equal(majorEdit.pilotBar.met, false);
});

test("CLI --input renders the pilot report offline", () => {
  const root = mkdtempSync(path.join(tmpdir(), "expert-pilot-"));
  try {
    const file = path.join(root, "input.json");
    writeFileSync(file, JSON.stringify({ ...base, findings: [finding({})], decisions: [{ fingerprint: "qa:src/a.ts:x", decision: "accept" }] }));
    const script = new URL("../scripts/factory/expert-pilot.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, [script, "--input", file, "--markdown"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /qa\/two-way/);
    assert.match(run.stdout, /Filing authority eligible: no/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
