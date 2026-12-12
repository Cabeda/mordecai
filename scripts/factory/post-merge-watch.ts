/**
 * Post-merge regression watch (#73, part of #11). Pure, read-only: a merged
 * change is not evidence it stayed healthy. For each factory landing, follow
 * up over a full seven-day window using only explicit relationships —
 * confirmed reverts, incident/bug links, confirmed owner dispositions.
 * Causation is never inferred from text proximity or timing alone.
 *
 * Reported rate: distinct landings with a confirmed regression or rollback
 * / distinct observed landings (seven complete days since merge with
 * follow-up coverage). Suspected, disputed, immature, no-signal and
 * late-reported landings are counted separately — "no signal" is never
 * presented as "verified clean". A confirmed severe regression or rollback
 * raises a stop flag for owner review only; nothing here reverts or gates.
 * Exports identifiers and evidence references, never private logs.
 *
 *   node scripts/factory/post-merge-watch.ts --input watch-input.json [--markdown]
 */
import { readFileSync } from "node:fs";

export const WATCH_VERSION = 1;
export const OBSERVATION_DAYS = 7;

export interface LandingRef {
  issue: number;
  prNumber: number;
  landedSha: string;
  mergedAt: string;
  /** Caller-asserted follow-up coverage for the whole window. */
  followUpComplete?: boolean;
}

export type FollowUpKind = "revert" | "regression-report" | "incident" | "owner-disposition";

export interface FollowUpReport {
  /** Identifies one report; duplicates by id + landing dedupe to one. */
  reportId: string;
  kind: FollowUpKind;
  /** Explicit relationship to the landing: its PR number or landed sha. */
  relatedPrNumber?: number | null;
  relatedSha?: string | null;
  /** Confirmed = explicit revert relation or owner-confirmed disposition. */
  confirmed: boolean;
  /** For owner-disposition: "clean" is a verified no-incident observation. */
  disposition?: "clean" | "regression" | null;
  severity?: "severe" | "moderate" | "minor" | null;
  at: string;
  source: string;
}

export interface WatchInput {
  landings: LandingRef[];
  reports: FollowUpReport[];
  asOf: string;
}

export type LandingWatchOutcome =
  | "affected-confirmed"
  | "affected-suspected"
  | "disputed"
  | "verified-clean"
  | "no-signal"
  | "immature"
  | "late-reported";

export interface LandingWatchResult {
  issue: number;
  prNumber: number;
  landedSha: string;
  mergedAt: string;
  outcome: LandingWatchOutcome;
  observed: boolean;
  severeConfirmed: boolean;
  evidence: string[];
}

export interface WatchReport {
  version: number;
  asOf: string;
  observationDays: number;
  counts: Record<LandingWatchOutcome, number>;
  observedLandings: number;
  affectedConfirmed: number;
  /** Confirmed affected / observed (7-day window); null when nothing observed. */
  rate: number | null;
  stopForOwnerReview: boolean;
  landings: LandingWatchResult[];
  notes: string[];
}

const relates = (r: FollowUpReport, l: LandingRef) =>
  r.relatedPrNumber === l.prNumber || (r.relatedSha != null && r.relatedSha !== "" && l.landedSha.startsWith(r.relatedSha));

export function buildWatchReport(input: WatchInput): WatchReport {
  const notes: string[] = [];
  const asOfMs = Date.parse(input.asOf);
  const seen = new Set<string>();
  const reports = input.reports.filter((r) => {
    const key = `${r.reportId}:${r.relatedPrNumber ?? ""}:${r.relatedSha ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const landings: LandingWatchResult[] = input.landings.map((landing) => {
    const related = reports.filter((r) => relates(r, landing));
    const ageDays = (asOfMs - Date.parse(landing.mergedAt)) / 86_400_000;
    const mature = ageDays >= OBSERVATION_DAYS;
    const evidence = [...new Set(related.map((r) => `${r.source}#${r.reportId}`))];

    const confirmedBad = related.filter((r) => r.confirmed && r.kind !== "owner-disposition");
    const confirmedClean = related.filter((r) => r.confirmed && r.kind === "owner-disposition" && r.disposition === "clean");
    const confirmedRegressionDisposition = related.filter(
      (r) => r.confirmed && r.kind === "owner-disposition" && r.disposition === "regression");
    const suspected = related.filter((r) => !r.confirmed && r.kind !== "owner-disposition");
    const withinWindow = (r: FollowUpReport) => Date.parse(r.at) - Date.parse(landing.mergedAt) <= OBSERVATION_DAYS * 86_400_000;
    const landingConfirmedBad = [...confirmedBad, ...confirmedRegressionDisposition].filter(withinWindow);
    const lateConfirmedBad = [...confirmedBad, ...confirmedRegressionDisposition].filter((r) => !withinWindow(r));

    let outcome: LandingWatchOutcome;
    let observed = false;
    if (!mature) {
      outcome = "immature";
    } else if (landingConfirmedBad.length && confirmedClean.length) {
      outcome = "disputed";
      observed = landing.followUpComplete === true;
    } else if (landingConfirmedBad.length) {
      outcome = "affected-confirmed";
      observed = true;
    } else if (lateConfirmedBad.length) {
      outcome = "late-reported";
      observed = landing.followUpComplete === true;
    } else if (suspected.length) {
      outcome = "affected-suspected";
      observed = landing.followUpComplete === true;
    } else if (confirmedClean.length && landing.followUpComplete === true) {
      outcome = "verified-clean";
      observed = true;
    } else {
      outcome = "no-signal";
      observed = false;
    }
    return {
      issue: landing.issue,
      prNumber: landing.prNumber,
      landedSha: landing.landedSha,
      mergedAt: landing.mergedAt,
      outcome,
      observed,
      severeConfirmed: outcome === "affected-confirmed" &&
        [...landingConfirmedBad].some((r) => r.severity === "severe" || r.kind === "revert"),
      evidence,
    };
  }).sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt) || a.prNumber - b.prNumber);

  const counts: Record<LandingWatchOutcome, number> = {
    "affected-confirmed": 0, "affected-suspected": 0, disputed: 0,
    "verified-clean": 0, "no-signal": 0, immature: 0, "late-reported": 0,
  };
  for (const l of landings) counts[l.outcome] += 1;
  const observedLandings = landings.filter((l) => l.observed).length;
  const affectedConfirmed = counts["affected-confirmed"];
  if (observedLandings === 0) notes.push("no observed landings: the rate is undefined, not zero");
  notes.push("no-signal landings are mature but carry no follow-up signal; they are not verified clean and stay out of the denominator");
  notes.push("confirmed severe regressions/rollbacks flag owner review only — no automatic revert or gate change");

  return {
    version: WATCH_VERSION,
    asOf: input.asOf,
    observationDays: OBSERVATION_DAYS,
    counts,
    observedLandings,
    affectedConfirmed,
    rate: observedLandings ? affectedConfirmed / observedLandings : null,
    stopForOwnerReview: landings.some((l) => l.severeConfirmed),
    landings,
    notes,
  };
}

export function renderWatchReport(r: WatchReport): string {
  return [
    `## Post-merge watch (as of ${r.asOf}, ${r.observationDays}-day window)`,
    "",
    `- Observed landings: ${r.observedLandings}; confirmed affected: ${r.affectedConfirmed}; rate: ${r.rate === null ? "undefined (nothing observed)" : `${(r.rate * 100).toFixed(1)}%`}`,
    `- STOP for owner review: ${r.stopForOwnerReview ? "YES — confirmed severe regression/rollback" : "no"}`,
    `- Suspected: ${r.counts["affected-suspected"]}; disputed: ${r.counts.disputed}; verified clean: ${r.counts["verified-clean"]}; no signal: ${r.counts["no-signal"]}; immature: ${r.counts.immature}; late-reported: ${r.counts["late-reported"]}`,
    "",
    ...r.landings.filter((l) => l.outcome !== "verified-clean")
      .map((l) => `- PR #${l.prNumber} (${l.landedSha.slice(0, 7)}, issue #${l.issue}) — ${l.outcome}${l.evidence.length ? `: ${l.evidence.join(", ")}` : ""}`),
    ...r.notes.map((n) => `- Note: ${n}`),
  ].join("\n");
}

function main(args: string[]): number {
  if (!args.includes("--input")) {
    console.error("post-merge-watch: --input <file.json> required ({\"landings\": [...], \"reports\": [...], \"asOf\": \"...\"})");
    return 64;
  }
  const parsed = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8")) as WatchInput;
  const report = buildWatchReport(parsed);
  console.log(args.includes("--markdown") ? renderWatchReport(report) : JSON.stringify(report, null, 2));
  return 0;
}

if (process.argv[1]?.endsWith("post-merge-watch.ts")) process.exitCode = main(process.argv.slice(2));
