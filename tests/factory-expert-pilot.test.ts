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

test("pilot bar: >=10 retained, >=80% acceptance, zero duplicates, all reviewed", () => {
  const findings = Array.from({ length: 10 }, (_, i) => finding({
    fingerprint: `qa:src/${i}.ts:f${i}`,
    evidenceRefs: ["ev-qa-1"],
    title: `Finding ${i}`,
  }));
  const decisions = findings.map((f, i) => ({
    fingerprint: f.fingerprint,
    decision: i >= 8 ? "edit" as const : "accept" as const,
    editKind: i >= 8 ? "minor" as const : null,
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

test("owner rejections and duplicates count against the bar, not survivors", () => {
  const findings = Array.from({ length: 20 }, (_, i) => finding({
    fingerprint: `qa:src/${i}.ts:f${i}`, evidenceRefs: ["ev-qa-1"], title: `Finding ${i}`,
  }));
  const decisions = findings.map((f, i) => ({ fingerprint: f.fingerprint, decision: i < 10 ? "accept" as const : "reject" as const }));
  const r = verifyPilot({ ...base, findings, decisions });
  assert.equal(r.retained.length, 20);
  assert.equal(r.tally.acceptanceRate, 0.5);
  assert.equal(r.pilotBar.met, false);
  assert.equal(r.filingAuthorityEligible, false);
  assert.ok(r.rejected.some((x) => x.reasons.includes("owner rejected")));

  const dup = verifyPilot({
    ...base, findings,
    decisions: findings.map((f, i) => ({ fingerprint: f.fingerprint, decision: i === 0 ? "duplicate" as const : "accept" as const })),
  });
  assert.equal(dup.pilotBar.zeroDuplicates, false);
  assert.equal(dup.pilotBar.met, false);
  assert.ok(dup.suppressedDuplicates.some((d) => d.reason === "owner marked duplicate"));
});

test("malformed CLI shape reports errors instead of throwing or inflating the bar", () => {
  const findings = Array.from({ length: 10 }, (_, i) => finding({
    fingerprint: `qa:src/${i}.ts:f${i}`, evidenceRefs: ["ev-qa-1"], title: `Finding ${i}`,
  }));
  const incoherent = verifyPilot({
    ...base, findings,
    decisions: findings.map((f) => ({ fingerprint: f.fingerprint, decision: "accept" as const, editKind: "major" as const })),
  });
  assert.equal(incoherent.valid, false);
  assert.match(incoherent.errors.join(";"), /must not carry editKind/);
  assert.equal(incoherent.pilotBar.met, false);

  const badEdit = verifyPilot({
    ...base, findings,
    decisions: findings.map((f) => ({ fingerprint: f.fingerprint, decision: "edit" as const, editKind: null })),
  });
  assert.match(badEdit.errors.join(";"), /needs editKind/);

  // Non-array evidenceRefs must not throw.
  const noRefs = verifyPilot({
    ...base,
    lenses: [{ lens: "qa", status: "completed" } as never, base.lenses[1], base.lenses[2]],
    findings: [finding({})],
  });
  assert.equal(noRefs.valid, false);
  assert.match(noRefs.errors.join(";"), /evidenceRefs must be an array/);
  const stringRefs = verifyPilot({ ...base, findings: [{ ...finding({}), evidenceRefs: "ev-qa-1" as never }] });
  assert.equal(stringRefs.retained.length, 0);
  assert.match(stringRefs.rejected[0].reasons.join(";"), /must be a non-empty array/);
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
