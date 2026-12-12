/**
 * Owner-ready → evidence-ready cohort (#71, part of #11). Pure, read-only:
 * given #70 ledger records plus per-issue handoff evidence, score a fixed
 * cohort of consecutive eligible issues against the proposed pilot gate —
 * at least 18 of 20 reach evidence-ready within 24 elapsed hours from
 * authorized readiness. Rescued deliveries stay out of the numerator (they
 * are not a cohort-wide veto: 18 clean of 20 passes even if the other two
 * needed rescue).
 *
 * Success is a linked non-draft factory PR whose acceptance evidence,
 * required validation and valid independent review all name the same
 * current head at `evidenceAt`. A push after that invalidates the earlier
 * evidence (rework, reported separately); missing evidence is `unknown`,
 * never a pass. Owner approval and merge are reported as separate events,
 * never folded into the delivery clock. This module changes no policy.
 *
 *   node scripts/factory/delivery-cohort.ts --input cohort-input.json [--markdown]
 */
import { readFileSync } from "node:fs";
import type { LedgerRecord } from "./readiness-ledger.ts";

export const COHORT_VERSION = 1;
export const DEFAULT_WINDOW_HOURS = 24;
export const DEFAULT_COHORT_SIZE = 20;
export const DEFAULT_THRESHOLD = 18;

export interface HandoffEvidence {
  prNumber: number;
  /** Head the evidence names. */
  headRefOid: string;
  /** Head the PR is on now; a mismatch makes this evidence stale. */
  currentHeadRefOid?: string | null;
  isDraft?: boolean | null;
  acceptanceEvidence?: boolean | null;
  validationPassed?: boolean | null;
  reviewPassed?: boolean | null;
  /** Latest timestamp at which all evidence held for `headRefOid`. */
  evidenceAt?: string | null;
  humanRescue?: boolean | null;
}

export interface CohortIssueInput {
  issue: number;
  /** Frozen at intake by the caller; absent means eligible. */
  eligible?: boolean;
  exclusionReason?: string;
  record?: LedgerRecord;
  firstAuthorizedAt?: string;
  handoffs?: HandoffEvidence[];
  withdrawn?: boolean;
  manuallyCompleted?: boolean;
  ownerDecisionAt?: string | null;
  mergedAt?: string | null;
  /** All ledger records for this issue when duplicates were merged. */
  records?: LedgerRecord[];
  /** Set when duplicate inputs conflict; forces unknown without a complete handoff. */
  conflictReason?: string;
}

export interface CohortOptions {
  asOf: string;
  windowHours?: number;
  cohortSize?: number;
  threshold?: number;
}

export type IssueOutcome =
  | "delivered-timely"
  | "delivered-late"
  | "delivered-with-rescue"
  | "failed"
  | "pending"
  | "overdue"
  | "unknown";

export interface CohortIssueResult {
  issue: number;
  authorizedAt: string;
  outcome: IssueOutcome;
  evidenceReadyAt: string | null;
  timeToAdmissionHours: number | null;
  timeToHandoffHours: number | null;
  ownerWaitHours: number | null;
  mergeAfterHandoffHours: number | null;
  rework: boolean;
  prNumber: number | null;
  reasons: string[];
}

export interface CohortReport {
  version: number;
  asOf: string;
  windowHours: number;
  cohortSize: number;
  threshold: number;
  enrolled: number;
  timelyClean: number;
  thresholdPasses: boolean | null;
  counts: Record<IssueOutcome, number>;
  beyondCohort: number;
  exclusions: Array<{ issue: number; reason: string }>;
  issues: CohortIssueResult[];
  handoffHours: { samples: number; p50: number | null; p95: number | null };
  notes: string[];
}

const hours = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 3_600_000;
/**
 * Tri-state evidence: every field must be *known* (omitted and null both
 * count as unknown) before a handoff can pass, be rescued, or be late.
 */
const recordsOf = (input: CohortIssueInput): LedgerRecord[] =>
  input.records ?? (input.record ? [input.record] : []);
const hasUnknownEvidence = (h: HandoffEvidence, authorizedAt: string, asOf: string) =>
  h.acceptanceEvidence == null || h.validationPassed == null || h.reviewPassed == null ||
  h.isDraft == null || h.humanRescue == null || h.evidenceAt == null ||
  !h.headRefOid || !h.currentHeadRefOid || !Number.isFinite(Date.parse(h.evidenceAt)) ||
  Date.parse(h.evidenceAt) < Date.parse(authorizedAt) || Date.parse(h.evidenceAt) > Date.parse(asOf);
const hasAllEvidence = (h: HandoffEvidence) =>
  h.acceptanceEvidence === true && h.validationPassed === true && h.reviewPassed === true;
const isStale = (h: HandoffEvidence) =>
  Boolean(h.headRefOid) && Boolean(h.currentHeadRefOid) && h.currentHeadRefOid !== h.headRefOid;

function classifyIssue(input: CohortIssueInput, authorizedAt: string, opts: Required<CohortOptions>): CohortIssueResult {
  const reasons: string[] = [];
  const elapsed = hours(authorizedAt, opts.asOf);
  const handoffs = input.handoffs ?? [];
  const rework = handoffs.some(isStale);
  const byEvidenceAt = (a: HandoffEvidence, b: HandoffEvidence) =>
    Date.parse(a.evidenceAt as string) - Date.parse(b.evidenceAt as string);
  const complete = handoffs
    .filter((h) => !isStale(h) && isDraftFalse(h) && hasAllEvidence(h) && !hasUnknownEvidence(h, authorizedAt, opts.asOf))
    .sort(byEvidenceAt);
  const timely = complete.filter((h) => hours(authorizedAt, h.evidenceAt as string) <= opts.windowHours);
  const cleanTimely = timely.filter((h) => h.humanRescue === false);
  const rescueTimely = timely.filter((h) => h.humanRescue === true);
  const late = complete.filter((h) => hours(authorizedAt, h.evidenceAt as string) > opts.windowHours);

  let outcome: IssueOutcome;
  let chosen: HandoffEvidence | null = cleanTimely[0] ?? rescueTimely[0] ?? late[0] ?? null;
  const records = recordsOf(input);
  const recordIncomplete = records.some((r) => (r.incomplete?.length ?? 0) > 0);
  if (cleanTimely.length) {
    outcome = "delivered-timely";
  } else if (rescueTimely.length) {
    outcome = "delivered-with-rescue";
    reasons.push("timely handoff needed unplanned human rescue");
  } else if (late.length) {
    outcome = "delivered-late";
    reasons.push("evidence-ready after the window");
    if (chosen?.humanRescue === true) reasons.push("late handoff needed unplanned human rescue");
  } else if (input.withdrawn) {
    outcome = "failed";
    reasons.push("withdrawn after intake");
  } else if (input.manuallyCompleted) {
    outcome = "failed";
    reasons.push("completed manually, not by the factory");
  } else if (input.conflictReason) {
    outcome = "unknown";
    reasons.push(input.conflictReason);
    chosen = null;
  } else if (recordIncomplete || handoffs.some((h) => !isStale(h) && hasUnknownEvidence(h, authorizedAt, opts.asOf))) {
    outcome = "unknown";
    reasons.push(recordIncomplete ? "ledger record incomplete" : "handoff evidence incomplete; missing evidence cannot pass");
    chosen = null;
  } else if (elapsed >= opts.windowHours) {
    outcome = "overdue";
    reasons.push("window elapsed with no qualifying handoff");
  } else {
    outcome = "pending";
    reasons.push("inside the window with no qualifying handoff yet");
  }
  if (rework) reasons.push("evidence invalidated by a newer head; rework reported separately");

  const evidenceReadyAt = chosen?.evidenceAt ?? null;
  const workStarts = records.flatMap((r) => (r.episodes ?? []).map((e) => e.workStartedAt).filter((w): w is string => w !== null))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const firstWorkStart = workStarts[0] ?? null;
  return {
    issue: input.issue,
    authorizedAt,
    outcome,
    evidenceReadyAt,
    timeToAdmissionHours: firstWorkStart ? hours(authorizedAt, firstWorkStart) : null,
    timeToHandoffHours: evidenceReadyAt ? hours(authorizedAt, evidenceReadyAt) : null,
    ownerWaitHours: evidenceReadyAt && input.ownerDecisionAt ? hours(evidenceReadyAt, input.ownerDecisionAt) : null,
    mergeAfterHandoffHours: evidenceReadyAt && input.mergedAt ? hours(evidenceReadyAt, input.mergedAt) : null,
    rework,
    prNumber: chosen?.prNumber ?? null,
    reasons,
  };
}
const isDraftFalse = (h: HandoffEvidence) => h.isDraft === false;

const pct = (values: number[], q: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
};

const earliestValid = (values: Array<string | null>): string | null =>
  values.filter((v): v is string => v !== null && Number.isFinite(Date.parse(v)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

export function buildCohortReport(inputs: CohortIssueInput[], options: CohortOptions): CohortReport {
  const opts: Required<CohortOptions> = {
    asOf: options.asOf,
    windowHours: options.windowHours ?? DEFAULT_WINDOW_HOURS,
    cohortSize: options.cohortSize ?? DEFAULT_COHORT_SIZE,
    threshold: options.threshold ?? DEFAULT_THRESHOLD,
  };
  const notes: string[] = [];
  const exclusions: Array<{ issue: number; reason: string }> = [];
  // Duplicate submissions merge per issue: earliest authorized clock wins,
  // handoffs union, conflicting terminal flags surface as unknown.
  const groups = new Map<number, CohortIssueInput[]>();
  for (const input of inputs) {
    const group = groups.get(input.issue) ?? [];
    group.push(input);
    groups.set(input.issue, group);
  }
  const eligible: Array<{ input: CohortIssueInput; authorizedAt: string }> = [];
  for (const [issue, group] of groups) {
    const excluded = group.find((i) => i.eligible === false);
    if (excluded) {
      exclusions.push({ issue, reason: excluded.exclusionReason ?? "excluded at intake" });
      continue;
    }
    const clocks = group
      .flatMap((i) => [...recordsOf(i).map((r) => r.firstAuthorizedAt ?? null), i.firstAuthorizedAt ?? null])
      .filter((c): c is string => c !== null && Number.isFinite(Date.parse(c)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    if (!clocks.length) {
      exclusions.push({ issue, reason: "no owner-authorized readiness time; cannot enroll" });
      continue;
    }
    const handoffSeen = new Set<string>();
    const unioned = group.flatMap((i) => i.handoffs ?? []).filter((h) => {
      const key = JSON.stringify(h);
      if (handoffSeen.has(key)) return false;
      handoffSeen.add(key);
      return true;
    });
    // Copies of one handoff identity (PR + head + evidenceAt) that disagree
    // on evidence/rescue/draft state contribute no candidate at all.
    const identityGroups = new Map<string, HandoffEvidence[]>();
    for (const h of unioned) {
      const idKey = JSON.stringify([h.prNumber, h.headRefOid, h.evidenceAt == null ? null : String(Date.parse(h.evidenceAt))]);
      identityGroups.set(idKey, [...(identityGroups.get(idKey) ?? []), h]);
    }
    const handoffs: HandoffEvidence[] = [];
    let handoffConflict = false;
    for (const copies of identityGroups.values()) {
      const fields = (h: HandoffEvidence) => JSON.stringify([
        h.acceptanceEvidence ?? null, h.validationPassed ?? null, h.reviewPassed ?? null,
        h.isDraft ?? null, h.humanRescue ?? null, h.currentHeadRefOid ?? null,
      ]);
      if (new Set(copies.map(fields)).size > 1) { handoffConflict = true; continue; }
      handoffs.push(copies[0]);
    }
    const terminal = (pick: (i: CohortIssueInput) => boolean | undefined) => {
      const values = new Set(group.map((i) => pick(i) === true));
      const explicit = group.some((i) => pick(i) === false);
      return values.size > 1 && explicit ? "conflict" as const : values.has(true);
    };
    const withdrawn = terminal((i) => i.withdrawn);
    const manuallyCompleted = terminal((i) => i.manuallyCompleted);
    const conflictReason = withdrawn === "conflict" ? "duplicate inputs conflict on withdrawn state"
      : manuallyCompleted === "conflict" ? "duplicate inputs conflict on manually-completed state"
      : handoffConflict ? "duplicate handoff copies conflict on evidence/rescue/draft state" : undefined;
    eligible.push({
      authorizedAt: clocks[0],
      input: {
        issue,
        eligible: true,
        records: group.flatMap((i) => recordsOf(i)),
        record: group.map((i) => i.record).find(Boolean),
        handoffs,
        withdrawn: withdrawn === true,
        manuallyCompleted: manuallyCompleted === true,
        conflictReason,
        ownerDecisionAt: earliestValid(group.map((i) => i.ownerDecisionAt ?? null)),
        mergedAt: earliestValid(group.map((i) => i.mergedAt ?? null)),
      },
    });
  }
  eligible.sort((a, b) => Date.parse(a.authorizedAt) - Date.parse(b.authorizedAt) || a.input.issue - b.input.issue);
  const enrolled = eligible.slice(0, opts.cohortSize);
  const beyondCohort = eligible.length - enrolled.length;

  const issues = enrolled.map(({ input, authorizedAt }) => classifyIssue(input, authorizedAt, opts));
  const counts: Record<IssueOutcome, number> = {
    "delivered-timely": 0, "delivered-late": 0, "delivered-with-rescue": 0,
    failed: 0, pending: 0, overdue: 0, unknown: 0,
  };
  for (const i of issues) counts[i.outcome] += 1;

  const horizon = Date.parse(opts.asOf) - opts.windowHours * 3_600_000;
  const mature = enrolled.length === opts.cohortSize &&
    issues.every((i) => Date.parse(i.authorizedAt) <= horizon || ["delivered-timely", "delivered-late", "delivered-with-rescue", "failed"].includes(i.outcome));
  const thresholdPasses = mature ? counts["delivered-timely"] >= opts.threshold : null;
  if (!mature) notes.push("cohort not yet fully mature (size or window); the threshold cannot pass yet");

  const handoffSamples = issues
    .filter((i) => i.timeToHandoffHours !== null && ["delivered-timely", "delivered-late", "delivered-with-rescue"].includes(i.outcome))
    .map((i) => i.timeToHandoffHours as number);
  if (handoffSamples.length < 5) notes.push("fewer than 5 completed handoffs: percentiles suppressed as misleading on this sample");
  notes.push("percentiles are conditional on observed completions only; late and rescued deliveries stay in the denominator");

  return {
    version: COHORT_VERSION,
    asOf: opts.asOf,
    windowHours: opts.windowHours,
    cohortSize: opts.cohortSize,
    threshold: opts.threshold,
    enrolled: enrolled.length,
    timelyClean: counts["delivered-timely"],
    thresholdPasses,
    counts,
    beyondCohort,
    exclusions,
    issues,
    handoffHours: {
      samples: handoffSamples.length,
      p50: handoffSamples.length >= 5 ? pct(handoffSamples, 0.5) : null,
      p95: handoffSamples.length >= 5 ? pct(handoffSamples, 0.95) : null,
    },
    notes,
  };
}

export function renderCohortReport(r: CohortReport): string {
  const lines = [
    `## Delivery cohort (as of ${r.asOf}, ${r.windowHours}h window)`,
    "",
    `- Enrolled: ${r.enrolled} (cohort ${r.cohortSize}); timely clean handoffs: ${r.timelyClean} (threshold ${r.threshold}: ${r.thresholdPasses === null ? "not yet decidable" : r.thresholdPasses ? "PASS" : "FAIL"})`,
    `- Outcomes: ${Object.entries(r.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(", ") || "none"}`,
    `- Excluded at intake: ${r.exclusions.length}; beyond cohort: ${r.beyondCohort}`,
    `- Handoff hours (conditional, n=${r.handoffHours.samples}): p50 ${r.handoffHours.p50 ?? "n/a"} / p95 ${r.handoffHours.p95 ?? "n/a"}`,
    "",
    "| Issue | Authorized | Outcome | Handoff (h) | PR |",
    "|---|---|---|---|---|",
    ...r.issues.map((i) => `| #${i.issue} | ${i.authorizedAt} | ${i.outcome} | ${i.timeToHandoffHours?.toFixed(2) ?? "—"} | ${i.prNumber ?? "—"} |`),
    ...r.exclusions.map((e) => `- Excluded #${e.issue}: ${e.reason}`),
    ...r.notes.map((n) => `- Note: ${n}`),
  ];
  return lines.join("\n");
}

function main(args: string[]): number {
  if (!args.includes("--input")) {
    console.error("delivery-cohort: --input <file.json> required ({\"issues\": [...], \"asOf\": \"...\"})");
    return 64;
  }
  let parsed: { issues: CohortIssueInput[]; asOf?: string; windowHours?: number; cohortSize?: number; threshold?: number };
  try {
    parsed = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8"));
  } catch {
    console.error("delivery-cohort: --input file is missing or not valid JSON");
    return 64;
  }
  if (!Array.isArray(parsed.issues) || !parsed.asOf || !Number.isFinite(Date.parse(parsed.asOf))) {
    console.error("delivery-cohort: input needs {issues: [...], asOf: <ISO timestamp>}");
    return 64;
  }
  const report = buildCohortReport(parsed.issues, {
    asOf: parsed.asOf ?? new Date().toISOString(),
    windowHours: parsed.windowHours, cohortSize: parsed.cohortSize, threshold: parsed.threshold,
  });
  console.log(args.includes("--markdown") ? renderCohortReport(report) : JSON.stringify(report, null, 2));
  return 0;
}

if (process.argv[1]?.endsWith("delivery-cohort.ts")) process.exitCode = main(process.argv.slice(2));
