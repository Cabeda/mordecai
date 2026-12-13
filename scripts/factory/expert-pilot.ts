/**
 * Goal-driven expert pilot, shadow mode (#87, Phase 2). Pure verification of
 * the daily-expert discovery artifact against an owner-written goal: fixed
 * repository revision, per-lens outcome/evidence manifest checked in trusted
 * code, one deduplicated proposal artifact, and the owner's accept/edit/
 * duplicate/reject rubric recorded per retained proposal.
 *
 * Publication stays disabled in the pilot: this module only verifies and
 * scores evidence. `filingAuthorityEligible` turns true only when the pilot
 * bar is met (≥10 retained proposals, ≥80% owner acceptance with minor edits
 * only, zero duplicates among retained, every attempted lens accounted for,
 * every retained proposal reviewed) — evidence first, filing authority after.
 * An empty findings list on completed lenses is a valid quiet run, and a
 * failed lens makes the run partial without invalidating the rest.
 *
 *   node scripts/factory/expert-pilot.ts --input pilot-input.json [--markdown]
 */
import { readFileSync } from "node:fs";

export const PILOT_VERSION = 1;
export const PILOT_MIN_RETAINED = 10;
export const PILOT_MIN_ACCEPTANCE = 0.8;

export interface PilotGoal {
  outcome: string;
  scope: string;
  repository: string;
  revision: string;
}

export interface LensOutcome {
  lens: string;
  status: "completed" | "failed" | "skipped";
  reason?: string | null;
  evidenceRefs: string[];
}

export interface PilotFinding {
  fingerprint: string;
  lens: string;
  title: string;
  evidenceRefs: string[];
  affectedOutcome: string;
  acceptanceCheck: string;
  reversibility: "two-way" | "one-way" | "unknown";
  ownerDecisionNeeded?: string | null;
}

export type RubricDecision = "accept" | "edit" | "duplicate" | "reject";

export interface OwnerDecision {
  fingerprint: string;
  decision: RubricDecision;
  editKind?: "minor" | "major" | null;
}

export interface PilotInput {
  goal: PilotGoal;
  lenses: LensOutcome[];
  findings: PilotFinding[];
  decisions?: OwnerDecision[];
  publicationEnabled?: boolean;
}

export interface RetainedProposal extends PilotFinding {
  decision: RubricDecision | null;
  editKind: "minor" | "major" | null;
}

export interface PilotReport {
  version: number;
  valid: boolean;
  errors: string[];
  goal: PilotGoal;
  lenses: LensOutcome[];
  partial: boolean;
  lensesAccounted: boolean;
  retained: RetainedProposal[];
  suppressedDuplicates: Array<{ fingerprint: string; reason: string }>;
  rejected: Array<{ fingerprint: string; reasons: string[] }>;
  tally: {
    reviewed: number;
    accepted: number;
    acceptanceRate: number | null;
    unreviewed: number;
  };
  pilotBar: {
    minRetained: number;
    minAcceptanceRate: number;
    retainedCount: number;
    acceptanceRate: number | null;
    zeroDuplicates: boolean;
    allLensesAccounted: boolean;
    allReviewed: boolean;
    met: boolean;
  };
  filingAuthorityEligible: boolean;
  notes: string[];
}

export function verifyPilot(input: PilotInput): PilotReport {
  const errors: string[] = [];
  const notes: string[] = [];
  const goal = input.goal ?? ({} as PilotGoal);
  if (!goal.outcome?.trim()) errors.push("goal.outcome is required");
  if (!goal.scope?.trim()) errors.push("goal.scope is required");
  if (!goal.repository?.trim()) errors.push("goal.revision/repository are required (fixed revision)");
  if (!goal.revision?.trim()) errors.push("goal.revision is required (fixed revision)");
  if (input.publicationEnabled === true) errors.push("publication must stay disabled in the pilot");

  const lensByName = new Map<string, LensOutcome>();
  for (const lens of input.lenses ?? []) {
    if (lensByName.has(lens.lens)) errors.push(`lens ${lens.lens} accounted twice`);
    if (!Array.isArray(lens.evidenceRefs)) errors.push(`lens ${lens.lens} evidenceRefs must be an array`);
    lensByName.set(lens.lens, { ...lens, evidenceRefs: Array.isArray(lens.evidenceRefs) ? lens.evidenceRefs : [] });
    if (lens.status !== "completed" && !lens.reason?.trim()) {
      errors.push(`lens ${lens.lens} is ${lens.status} without a reason`);
    }
  }
  if (!input.lenses?.length) errors.push("no lenses attempted");
  const partial = (input.lenses ?? []).some((l) => l.status !== "completed");

  const rejected: PilotReport["rejected"] = [];
  const suppressedDuplicates: PilotReport["suppressedDuplicates"] = [];
  const seen = new Map<string, PilotFinding>();
  const retainedRaw: PilotFinding[] = [];
  for (const finding of input.findings ?? []) {
    const reasons: string[] = [];
    const lens = lensByName.get(finding.lens);
    if (!finding.fingerprint?.trim()) reasons.push("missing fingerprint");
    if (!lens) reasons.push(`lens ${finding.lens} not in manifest`);
    else if (lens.status !== "completed") reasons.push(`lens ${finding.lens} did not complete (${lens.status})`);
    if (!finding.title?.trim()) reasons.push("missing title");
    if (!finding.affectedOutcome?.trim()) reasons.push("missing affectedOutcome");
    if (!finding.acceptanceCheck?.trim()) reasons.push("missing acceptanceCheck");
    if (!["two-way", "one-way", "unknown"].includes(finding.reversibility)) reasons.push("invalid reversibility");
    if (!Array.isArray(finding.evidenceRefs) || !finding.evidenceRefs.length) reasons.push("no evidenceRefs (must be a non-empty array)");
    else if (lens && Array.isArray(finding.evidenceRefs)) {
      const unverified = finding.evidenceRefs.filter((r) => !lens.evidenceRefs.includes(r));
      if (unverified.length) reasons.push(`evidence not in lens manifest: ${unverified.join(", ")}`);
    }
    if (reasons.length) {
      rejected.push({ fingerprint: finding.fingerprint || "(none)", reasons });
      continue;
    }
    if (seen.has(finding.fingerprint)) {
      suppressedDuplicates.push({ fingerprint: finding.fingerprint, reason: "duplicate fingerprint" });
      continue;
    }
    seen.set(finding.fingerprint, finding);
    retainedRaw.push(finding);
  }

  const decisionByFingerprint = new Map<string, OwnerDecision>();
  for (const d of input.decisions ?? []) {
    if (decisionByFingerprint.has(d.fingerprint)) errors.push(`duplicate rubric decision for ${d.fingerprint}`);
    if (!["accept", "edit", "duplicate", "reject"].includes(String(d.decision))) {
      errors.push(`invalid rubric decision for ${d.fingerprint}: ${String(d.decision)}`);
    }
    // Coherence: only an edit carries an editKind, and it must be minor|major.
    if (d.decision === "edit" && d.editKind !== "minor" && d.editKind !== "major") {
      errors.push(`edit decision for ${d.fingerprint} needs editKind minor|major`);
    }
    if (d.decision !== "edit" && d.editKind != null) {
      errors.push(`non-edit decision for ${d.fingerprint} must not carry editKind`);
    }
    decisionByFingerprint.set(d.fingerprint, d);
  }
  for (const fp of decisionByFingerprint.keys()) {
    if (!seen.has(fp)) errors.push(`rubric decision for unknown finding ${fp}`);
  }

  // Every verifier-retained proposal stays in the artifact, including the
  // owner's rejections and duplicate calls: the acceptance bar is measured
  // over what the owner reviewed, never over survivors of that filter.
  const retained: RetainedProposal[] = retainedRaw.map((f) => {
    const d = decisionByFingerprint.get(f.fingerprint);
    return { ...f, decision: d?.decision ?? null, editKind: d?.editKind ?? null };
  });
  for (const f of retained) {
    if (f.decision === "reject") rejected.push({ fingerprint: f.fingerprint, reasons: ["owner rejected"] });
    if (f.decision === "edit" && f.editKind === "major") rejected.push({ fingerprint: f.fingerprint, reasons: ["owner accepted only with major edit"] });
  }
  const reviewed = retained.filter((f) => f.decision !== null);
  const accepted = reviewed.filter(
    (f) => f.decision === "accept" || (f.decision === "edit" && f.editKind === "minor"),
  );
  const tally = {
    reviewed: reviewed.length,
    accepted: accepted.length,
    acceptanceRate: reviewed.length ? accepted.length / reviewed.length : null,
    unreviewed: retained.length - reviewed.length,
  };
  const ownerDuplicates = retained.filter((f) => f.decision === "duplicate");
  for (const f of ownerDuplicates) {
    suppressedDuplicates.push({ fingerprint: f.fingerprint, reason: "owner marked duplicate" });
  }
  const zeroDuplicates = retained.length === new Set(retained.map((f) => f.fingerprint)).size
    && ownerDuplicates.length === 0;
  const allLensesAccounted = errors.every((e) => !e.startsWith("lens ") && e !== "no lenses attempted");
  const pilotBar: PilotReport["pilotBar"] = {
    minRetained: PILOT_MIN_RETAINED,
    minAcceptanceRate: PILOT_MIN_ACCEPTANCE,
    retainedCount: retained.length,
    acceptanceRate: tally.acceptanceRate,
    zeroDuplicates,
    allLensesAccounted,
    allReviewed: tally.unreviewed === 0 && retained.length > 0,
    met: false,
  };
  pilotBar.met = errors.length === 0
    && pilotBar.retainedCount >= PILOT_MIN_RETAINED
    && tally.acceptanceRate !== null && tally.acceptanceRate >= PILOT_MIN_ACCEPTANCE
    && zeroDuplicates && allLensesAccounted && pilotBar.allReviewed;
  if (partial) notes.push("partial run: at least one lens did not complete; its findings (if any) were rejected");
  if (!input.findings?.length) notes.push("empty result: a successful quiet run with zero findings");
  if (tally.unreviewed > 0) notes.push(`${tally.unreviewed} retained proposal(s) have no rubric decision yet`);
  notes.push("publication stays disabled until the pilot bar is met and the owner grants filing authority");

  return {
    version: PILOT_VERSION,
    valid: errors.length === 0,
    errors,
    goal,
    lenses: input.lenses ?? [],
    partial,
    lensesAccounted: allLensesAccounted,
    retained,
    suppressedDuplicates,
    rejected,
    tally,
    pilotBar,
    filingAuthorityEligible: pilotBar.met,
    notes,
  };
}

export function renderPilotReport(r: PilotReport): string {
  const bar = r.pilotBar;
  return [
    `## Expert pilot (shadow) — ${r.goal.repository ?? "?"} @ ${r.goal.revision ?? "?"}`,
    "",
    `- Goal: ${r.goal.outcome ?? "—"} (scope: ${r.goal.scope ?? "—"})`,
    `- Valid manifest: ${r.valid ? "yes" : `NO (${r.errors.join("; ")})`}; partial: ${r.partial ? "yes" : "no"}`,
    `- Retained proposals: ${bar.retainedCount}; reviewed: ${r.tally.reviewed}; accepted: ${r.tally.accepted} (rate ${r.tally.acceptanceRate === null ? "n/a" : `${(r.tally.acceptanceRate * 100).toFixed(0)}%`})`,
    `- Pilot bar (≥${bar.minRetained} retained, ≥${bar.minAcceptanceRate * 100}% acceptance, 0 duplicates retained, all lenses accounted, all reviewed): ${bar.met ? "MET" : "not met"}`,
    `- Filing authority eligible: ${r.filingAuthorityEligible ? "YES" : "no — publication stays disabled"}`,
    "",
    "### Lenses",
    "",
    ...r.lenses.map((l) => `- ${l.lens}: ${l.status}${l.reason ? ` (${l.reason})` : ""}`),
    "",
    "### Suppressed and rejected",
    "",
    ...r.suppressedDuplicates.map((d) => `- Suppressed duplicate ${d.fingerprint}: ${d.reason}`),
    ...r.rejected.map((x) => `- Rejected ${x.fingerprint}: ${x.reasons.join("; ")}`),
    "",
    "### Retained proposals",
    "",
    ...r.retained.map((f) => `- ${f.fingerprint} [${f.lens}/${f.reversibility}] ${f.title} — decision: ${f.decision ?? "unreviewed"}${f.editKind ? ` (${f.editKind} edit)` : ""}`),
    ...r.notes.map((n) => `- Note: ${n}`),
  ].join("\n");
}

function main(args: string[]): number {
  if (!args.includes("--input")) {
    console.error("expert-pilot: --input <file.json> required ({\"goal\": {...}, \"lenses\": [...], \"findings\": [...], \"decisions\": [...]})");
    return 64;
  }
  let parsed: PilotInput;
  try {
    parsed = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8"));
  } catch {
    console.error("expert-pilot: --input file is missing or not valid JSON");
    return 64;
  }
  const report = verifyPilot(parsed);
  console.log(args.includes("--markdown") ? renderPilotReport(report) : JSON.stringify(report, null, 2));
  return 0;
}

if (process.argv[1]?.endsWith("expert-pilot.ts")) process.exitCode = main(process.argv.slice(2));
