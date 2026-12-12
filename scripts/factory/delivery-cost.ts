/**
 * Human-intervention and delivery-cost attribution (#72, part of #11). Pure,
 * read-only: joins intervention events and attempt costs to issues/PRs/heads
 * (the #70 ledger is the join key) and reports what autonomy actually cost —
 * including failed and retried work. Planned authorization/approval/merge are
 * never rescues; unplanned restart, manual edits, conflict repair and
 * clarification are. Active human minutes are summed only when a human
 * confirmed them (`null` stays unknown — never inferred from elapsed time).
 *
 * Skipped jobs spend nothing and count nothing; re-runs dedupe by
 * issue + run + attempt + phase. Priced amounts stay separated by currency
 * and rate version (bucketed separately, never summed across versions);
 * missing prices or usage are unresolved amounts, never
 * zero. Provider-specific fields stay behind the caller's adapter; no
 * prompts or credentials are exported. Changes no policy.
 *
 *   node scripts/factory/delivery-cost.ts --input cost-input.json [--markdown]
 */
import { readFileSync } from "node:fs";

export const COST_VERSION = 1;

export type InterventionKind =
  | "planned-authorization"
  | "planned-approval"
  | "planned-merge"
  | "unplanned-restart"
  | "manual-edit"
  | "conflict-repair"
  | "clarification"
  | "unknown";

const PLANNED: ReadonlySet<InterventionKind> = new Set([
  "planned-authorization", "planned-approval", "planned-merge",
]);

export interface InterventionEvent {
  issue: number;
  prNumber?: number | null;
  headRefOid?: string | null;
  kind: InterventionKind;
  source: string;
  at: string;
  /** Confirmed active minutes only; null = unknown, never estimated. */
  humanMinutes?: number | null;
}

export interface AttemptCostInput {
  /** Null = unrelated work the caller could not join to an issue; excluded. */
  issue: number | null;
  prNumber?: number | null;
  headRefOid?: string | null;
  runId: string;
  attempt: string;
  phase: "implement" | "review" | "repair" | "validate";
  runnerMinutes?: number | null;
  providerUsage?: number | null;
  pricedAmount?: number | null;
  currency?: string | null;
  rateVersion?: string | null;
  skipped?: boolean;
}

export interface CostIssueInput {
  issue: number;
  /** A timely clean handoff per #71. */
  qualifyingDelivery?: boolean;
}

export interface AttributionInput {
  issues: CostIssueInput[];
  interventions: InterventionEvent[];
  attempts: AttemptCostInput[];
}

export interface IssueAttribution {
  issue: number;
  qualifyingDelivery: boolean;
  plannedEvents: number;
  rescueEvents: number;
  unknownEvents: number;
  /** Confirmed minutes only, split by planned vs unplanned. */
  plannedHumanMinutes: number;
  unplannedHumanMinutes: number;
  unknownHumanMinutes: number;
  eventsMissingMinutes: number;
  attempts: number;
  runnerMinutes: number;
  runnerUnknown: number;
  providerUsage: number;
  usageUnknown: number;
  pricedByCurrency: Record<string, number>;
  pricedByBucket: Record<string, number>;
  unpricedAttempts: number;
}

export interface AttributionReport {
  version: number;
  issues: IssueAttribution[];
  totals: {
    eligibleIssues: number;
    qualifyingDeliveries: number;
    /** Qualifying deliveries with zero unplanned *and* zero unknown events / qualifying deliveries. */
    interventionFreeShare: number | null;
    rescueEvents: number;
    unknownEvents: number;
    plannedHumanMinutes: number;
    unplannedHumanMinutes: number;
    unknownHumanMinutes: number;
    eventsMissingMinutes: number;
    attemptsCounted: number;
    attemptsSkippedExcluded: number;
    unrelatedAttemptsExcluded: number;
    runnerMinutesKnown: number;
    runnerUnknown: number;
    pricedByCurrency: Record<string, number>;
    /** Priced totals keyed `${currency}@${rateVersion ?? "unversioned"}` — never mixed. */
    pricedByBucket: Record<string, number>;
    unpricedAttempts: number;
    rateVersions: string[];
    /** Known priced total per qualifying delivery, per currency@rate bucket; undefined totals stay null. */
    costPerQualifyingDelivery: Record<string, number> | null;
  };
  notes: string[];
}

const keyOf = (parts: Array<string | number | null | undefined>) => parts.map((p) => p ?? "").join(":");

export function buildAttribution(input: AttributionInput): AttributionReport {
  const notes: string[] = [];
  const byIssue = new Map<number, IssueAttribution>();
  for (const i of input.issues) {
    byIssue.set(i.issue, {
      issue: i.issue,
      qualifyingDelivery: i.qualifyingDelivery === true,
      plannedEvents: 0, rescueEvents: 0, unknownEvents: 0,
      plannedHumanMinutes: 0, unplannedHumanMinutes: 0, unknownHumanMinutes: 0, eventsMissingMinutes: 0,
      attempts: 0, runnerMinutes: 0, runnerUnknown: 0,
      providerUsage: 0, usageUnknown: 0,
      pricedByCurrency: {}, pricedByBucket: {}, unpricedAttempts: 0,
    });
  }

  const seenEvents = new Set<string>();
  for (const ev of input.interventions) {
    const key = keyOf([ev.issue, ev.prNumber, ev.headRefOid, ev.kind, ev.source, ev.at]);
    if (seenEvents.has(key)) continue;
    seenEvents.add(key);
    const row = byIssue.get(ev.issue);
    if (!row) { notes.push(`intervention for unknown issue #${ev.issue} ignored (${ev.kind} at ${ev.at})`); continue; }
    const minutes = ev.humanMinutes ?? null;
    if (minutes === null) row.eventsMissingMinutes += 1;
    if (PLANNED.has(ev.kind)) {
      row.plannedEvents += 1;
      if (minutes !== null) row.plannedHumanMinutes += minutes;
    } else if (ev.kind === "unknown") {
      row.unknownEvents += 1;
      if (minutes !== null) row.unknownHumanMinutes += minutes;
    } else {
      row.rescueEvents += 1;
      if (minutes !== null) row.unplannedHumanMinutes += minutes;
    }
  }

  let skippedExcluded = 0;
  let unrelatedExcluded = 0;
  const seenAttempts = new Set<string>();
  const rateVersions = new Set<string>();
  for (const a of input.attempts) {
    // One identity rule for every record: full join key first, then classify.
    const key = keyOf([a.issue, a.runId, a.attempt, a.phase, a.prNumber, a.headRefOid]);
    if (seenAttempts.has(key)) continue;
    seenAttempts.add(key);
    if (a.issue === null) { unrelatedExcluded += 1; continue; }
    if (a.skipped === true) { skippedExcluded += 1; continue; }
    const row = byIssue.get(a.issue);
    if (!row) { notes.push(`attempt for unknown issue #${a.issue} ignored (run ${a.runId})`); continue; }
    row.attempts += 1;
    if (a.runnerMinutes == null) row.runnerUnknown += 1; else row.runnerMinutes += a.runnerMinutes;
    if (a.providerUsage == null) row.usageUnknown += 1; else row.providerUsage += a.providerUsage;
    if (a.pricedAmount == null || !a.currency) {
      row.unpricedAttempts += 1;
    } else {
      const bucket = `${a.currency}@${a.rateVersion ?? "unversioned"}`;
      row.pricedByCurrency[a.currency] = (row.pricedByCurrency[a.currency] ?? 0) + a.pricedAmount;
      row.pricedByBucket[bucket] = (row.pricedByBucket[bucket] ?? 0) + a.pricedAmount;
      if (a.rateVersion) rateVersions.add(a.rateVersion);
    }
  }

  const issues = [...byIssue.values()].sort((x, y) => x.issue - y.issue);
  const qualifying = issues.filter((i) => i.qualifyingDelivery);
  const pricedByCurrency: Record<string, number> = {};
  const pricedByBucket: Record<string, number> = {};
  for (const i of issues) {
    for (const [cur, amt] of Object.entries(i.pricedByCurrency)) {
      pricedByCurrency[cur] = (pricedByCurrency[cur] ?? 0) + amt;
    }
    for (const [bucket, amt] of Object.entries(i.pricedByBucket)) {
      pricedByBucket[bucket] = (pricedByBucket[bucket] ?? 0) + amt;
    }
  }
  const totals: AttributionReport["totals"] = {
    eligibleIssues: issues.length,
    qualifyingDeliveries: qualifying.length,
    interventionFreeShare: qualifying.length
      ? qualifying.filter((i) => i.rescueEvents === 0 && i.unknownEvents === 0).length / qualifying.length : null,
    rescueEvents: issues.reduce((s, i) => s + i.rescueEvents, 0),
    unknownEvents: issues.reduce((s, i) => s + i.unknownEvents, 0),
    plannedHumanMinutes: issues.reduce((s, i) => s + i.plannedHumanMinutes, 0),
    unplannedHumanMinutes: issues.reduce((s, i) => s + i.unplannedHumanMinutes, 0),
    unknownHumanMinutes: issues.reduce((s, i) => s + i.unknownHumanMinutes, 0),
    eventsMissingMinutes: issues.reduce((s, i) => s + i.eventsMissingMinutes, 0),
    attemptsCounted: issues.reduce((s, i) => s + i.attempts, 0),
    attemptsSkippedExcluded: skippedExcluded,
    unrelatedAttemptsExcluded: unrelatedExcluded,
    runnerMinutesKnown: issues.reduce((s, i) => s + i.runnerMinutes, 0),
    runnerUnknown: issues.reduce((s, i) => s + i.runnerUnknown, 0),
    pricedByCurrency,
    pricedByBucket,
    unpricedAttempts: issues.reduce((s, i) => s + i.unpricedAttempts, 0),
    rateVersions: [...rateVersions].sort(),
    costPerQualifyingDelivery: qualifying.length
      ? Object.fromEntries(Object.entries(pricedByBucket).map(([bucket, amt]) => [bucket, amt / qualifying.length]))
      : null,
  };
  if (totals.qualifyingDeliveries === 0) notes.push("no qualifying deliveries: cost per delivery is undefined, not zero");
  if (totals.unpricedAttempts > 0) notes.push(`${totals.unpricedAttempts} attempt(s) have no attributed price; totals are a lower bound, not zero-cost`);
  if (totals.eventsMissingMinutes > 0) notes.push(`${totals.eventsMissingMinutes} intervention event(s) have no confirmed minutes; elapsed waiting was not converted to minutes`);
  if (Object.keys(pricedByCurrency).length > 1) notes.push("amounts span multiple currencies and are never summed across currencies");

  return { version: COST_VERSION, issues, totals, notes };
}

export function renderAttribution(r: AttributionReport): string {
  const t = r.totals;
  const priced = Object.entries(t.pricedByCurrency).map(([c, a]) => `${a.toFixed(2)} ${c}`).join(", ") || "none known";
  const perDelivery = !t.costPerQualifyingDelivery
    ? "undefined (no qualifying deliveries)"
    : Object.keys(t.costPerQualifyingDelivery).length
      ? Object.entries(t.costPerQualifyingDelivery).map(([c, a]) => `${a.toFixed(2)} ${c}`).join(", ")
      : "none known (qualifying deliveries exist but nothing is priced)";
  return [
    "## Intervention & cost attribution",
    "",
    `- Qualifying deliveries: ${t.qualifyingDeliveries}/${t.eligibleIssues}; intervention-free share: ${t.interventionFreeShare === null ? "n/a" : `${(t.interventionFreeShare * 100).toFixed(1)}%`}`,
    `- Rescue events: ${t.rescueEvents} (unknown attribution: ${t.unknownEvents}); confirmed unplanned human minutes: ${t.unplannedHumanMinutes} (planned: ${t.plannedHumanMinutes}; missing minutes on ${t.eventsMissingMinutes} events)`,
    `- Attempts counted: ${t.attemptsCounted} (skipped excluded: ${t.attemptsSkippedExcluded}; unrelated excluded: ${t.unrelatedAttemptsExcluded}); runner minutes known: ${t.runnerMinutesKnown} (unknown: ${t.runnerUnknown})`,
    `- Attributed priced total: ${priced}; cost per qualifying delivery: ${perDelivery}; unpriced attempts: ${t.unpricedAttempts}`,
    `- Rate versions: ${t.rateVersions.join(", ") || "—"}; priced by currency@rate: ${Object.entries(t.pricedByBucket).map(([b, a]) => `${a.toFixed(2)} ${b}`).join(", ") || "none known"}`,
    "",
    "| Issue | Qualifying | Rescues | Unplanned min | Attempts | Priced |",
    "|---|---|---|---|---|---|",
    ...r.issues.map((i) => `| #${i.issue} | ${i.qualifyingDelivery ? "yes" : "no"} | ${i.rescueEvents} | ${i.unplannedHumanMinutes} | ${i.attempts} | ${Object.entries(i.pricedByCurrency).map(([c, a]) => `${a.toFixed(2)} ${c}`).join(", ") || "—"} |`),
    ...r.notes.map((n) => `- Note: ${n}`),
  ].join("\n");
}

function main(args: string[]): number {
  if (!args.includes("--input")) {
    console.error("delivery-cost: --input <file.json> required ({\"issues\": [...], \"interventions\": [...], \"attempts\": [...]})");
    return 64;
  }
  let parsed: AttributionInput;
  try {
    parsed = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8"));
  } catch {
    console.error("delivery-cost: --input file is missing or not valid JSON");
    return 64;
  }
  if (!Array.isArray(parsed.issues) || !Array.isArray(parsed.interventions) || !Array.isArray(parsed.attempts)) {
    console.error("delivery-cost: input needs {issues: [...], interventions: [...], attempts: [...]}");
    return 64;
  }
  const report = buildAttribution(parsed);
  console.log(args.includes("--markdown") ? renderAttribution(report) : JSON.stringify(report, null, 2));
  return 0;
}

if (process.argv[1]?.endsWith("delivery-cost.ts")) process.exitCode = main(process.argv.slice(2));
