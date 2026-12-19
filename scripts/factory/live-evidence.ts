/**
 * Live delivery evidence (#86, Phase 1 pilot). Read-only assembler: one
 * report per repository from trusted GitHub reads — issue timelines, ledger
 * claims/attempts, workflow jobs, linked PR checks/reviews, landing audit —
 * fed through the shipped #70 ledger, #71 cohort scorer, and #75 landing
 * audit rather than re-deriving anything. Missing or stale facts are named
 * `unknown` in coverage, never smoothed over.
 *
 * Per owner-ready issue the report states current outcome, latest evidence,
 * the next action, who owns it, and its age. Dispatch, work start,
 * evidence-ready, merge, and closure stay distinct events. Effective limits
 * and the runtime pin are recorded on every report. Pilot exit bar (proposed,
 * per repo): ≥18/20 timely clean handoffs and zero eligible two-way issues
 * or related PRs left unresolved, no unplanned rescue, unknown dispositions,
 * unauthorized merges, or severe regressions in the 7-day observation.
 *
 *   node scripts/factory/live-evidence.ts --repo owner/repo [--markdown] [--no-audit]
 *   node scripts/factory/live-evidence.ts --input assembled-input.json [--markdown]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { blockedLabel, loadConfig, requireOwner } from "./config.mjs";
import { dispatchTarget } from "./dispatch.mjs";
import {
  buildReadinessLedger, fetchIssueInput,
  type AdmissionEvidence, type GhRunner, type IssueLedgerInput, type LedgerRecord,
} from "./readiness-ledger.ts";
import { buildCohortReport, type CohortIssueInput, type HandoffEvidence } from "./delivery-cohort.ts";
import {
  auditLandings, fetchAuditInput, fetchRequiredChecks, successfulCheckNames,
  type LandingReport,
} from "./landing-audit.ts";
import { coversHead, defaultVerifier, latestSignedVerdict, reviewEntries } from "./verdict-ledger.ts";
import { CLOSING_KEYWORD } from "../check-pr-closing-keyword.mjs";
import { configuredOneWayPaths, isTwoWayDoor } from "./automerge-eligibility.ts";

export const LIVE_EVIDENCE_VERSION = 1;

export interface RawJob { name: string; conclusion: string | null; startedAt?: string | null }
export interface RawRun { id: string; createdAt: string; jobs: RawJob[] }

export interface PrEvidenceRaw {
  number: number;
  headRefOid: string;
  currentHeadRefOid?: string | null;
  isDraft?: boolean | null;
  body: string;
  successfulChecks: string[] | null;
  checksComplete?: boolean;
  requiredChecks: string[];
  review: { verdict: string | null; signatureValid: boolean | null; coversHead: boolean | null } | null;
  reviewKnown: boolean;
  /** Latest time at which checks+review+acceptance held for headRefOid (never merge time). */
  evidenceAt?: string | null;
  /** Undecidable evidence time (e.g. carried verdict) must be null, not merge time. */
  evidenceKnown?: boolean;
  oneWay?: boolean | null;
  mergedAt?: string | null;
  ownerDecisionAt?: string | null;
  /** Only a trusted rescue source may set this; gh reads alone cannot. */
  humanRescue?: boolean | null;
}

export interface AssembledIssue {
  input: IssueLedgerInput;
  runs: RawRun[];
  prs: PrEvidenceRaw[];
  labels: string[];
  runsKnown?: boolean;
  withdrawn?: boolean;
  manuallyCompleted?: boolean;
}

export interface LiveEvidenceInput {
  repository: string;
  owner: string;
  pin?: string | null;
  asOf: string;
  issues: AssembledIssue[];
  audit?: LandingReport | null;
  /** Effective limits snapshot; absent in --input mode means derive from config, named unknown on failure. */
  limits?: Record<string, unknown> | null;
}

export interface IssueEvidenceRow {
  issue: number;
  authorizedAt: string | null;
  labels: string[];
  outcome: string;
  evidenceReadyAt: string | null;
  ageDays: number;
  nextAction: string;
  actor: "factory" | "owner" | "none";
  oneWayDoor: boolean | null;
}

export interface LiveEvidenceReport {
  version: number;
  repository: string;
  generatedAt: string;
  policy: { limits: Record<string, unknown> | null; runtimePin: string | null };
  cohort: ReturnType<typeof buildCohortReport>;
  issues: IssueEvidenceRow[];
  landingAudit: LandingReport["counts"] | null;
  coverage: {
    timelinesComplete: number;
    timelinesMissing: number;
    attemptsKnown: number;
    checksUnknown: number;
    reviewUnknown: number;
  };
  notes: string[];
}

/** Trusted run/job evidence → ledger admission decisions (attempt-keyed). */
export function decisionsFromRuns(runs: RawRun[], attempts: IssueLedgerInput["attempts"]): AdmissionEvidence[] {
  const out: AdmissionEvidence[] = [];
  for (const run of runs) {
    const attempt = (attempts ?? []).find((a) => a.runId === run.id);
    const factory = run.jobs.find((j) => j.name === "factory");
    if (!attempt && factory?.conclusion !== "skipped") continue;
    out.push({
      runId: run.id,
      attempt: attempt?.attempt ?? "",
      at: run.createdAt,
      admitted: attempt ? true : undefined,
      workJob: factory?.conclusion ?? null,
      worked: factory && factory.conclusion !== "skipped" ? true : undefined,
      workStartedAt: factory?.startedAt ?? null,
    });
  }
  return out;
}

export function handoffFromPr(issue: number, pr: PrEvidenceRaw): HandoffEvidence {
  const validationPassed = pr.successfulChecks == null || pr.checksComplete === false || !pr.requiredChecks.length
    ? null
    : pr.requiredChecks.every((c) => pr.successfulChecks?.includes(c));
  // Undecidable (patch-id carry-over) stays null, never a definite failure.
  const reviewPassed = !pr.reviewKnown ? null
    : pr.review === null ? false
    : pr.review.verdict !== "approve" || pr.review.signatureValid !== true ? false
    : pr.review.coversHead === null ? null
    : pr.review.coversHead === true;
  // Canonical closing-keyword rule from the gate that actually links the PR:
  // a closing keyword naming this issue is evidence; a keyword naming a
  // different issue is no evidence; no keyword at all is unknown.
  const closingRefs = [...pr.body.matchAll(new RegExp(CLOSING_KEYWORD.source, "gi"))]
    .flatMap((m) => m[0].match(/#\d+\b/g) ?? [])
    .map((r) => Number(r.slice(1)));
  const acceptanceEvidence = closingRefs.includes(issue)
    ? true
    : closingRefs.length ? false : null;
  return {
    prNumber: pr.number,
    headRefOid: pr.headRefOid,
    currentHeadRefOid: pr.currentHeadRefOid ?? pr.headRefOid,
    isDraft: pr.isDraft ?? null,
    acceptanceEvidence,
    validationPassed,
    reviewPassed,
    evidenceAt: pr.evidenceAt ?? null,
    humanRescue: pr.humanRescue ?? null,
  };
}

const nextActionFor = (outcome: string, oneWay: boolean | null, blocked: boolean): { action: string; actor: IssueEvidenceRow["actor"] } => {
  if (blocked) return { action: "technical recovery of the parked issue, then owner resume", actor: "owner" };
  switch (outcome) {
    case "delivered-timely":
      return oneWay === true
        ? { action: "owner one-way-door approval in the PR thread, then merge", actor: "owner" }
        : { action: "owner decision / merge gate", actor: "owner" };
    case "delivered-late": return { action: "owner review of the late delivery", actor: "owner" };
    case "delivered-with-rescue": return { action: "owner review of the rescue", actor: "owner" };
    case "failed": return { action: "none (terminal)", actor: "none" };
    case "pending": return { action: "janitor wake dispatch (no re-label needed)", actor: "factory" };
    case "overdue": return { action: "janitor wake dispatch; investigate stall if repeated", actor: "factory" };
    default: return { action: "close the named evidence gaps (see coverage)", actor: "factory" };
  }
};

export function buildLiveReport(input: LiveEvidenceInput): LiveEvidenceReport {
  const notes: string[] = [];
  const cohortInputs: CohortIssueInput[] = [];
  const rows: IssueEvidenceRow[] = [];
  const coverage = { timelinesComplete: 0, timelinesMissing: 0, attemptsKnown: 0, checksUnknown: 0, reviewUnknown: 0 };

  const records = new Map<number, LedgerRecord>();
  for (const assembled of input.issues) {
    const decisions = decisionsFromRuns(assembled.runs, assembled.input.attempts);
    // A failed run/PR fetch is named incomplete rather than silently dropped.
    const evidenceComplete = assembled.input.evidenceComplete !== false && assembled.runsKnown !== false;
    const record = buildReadinessLedger({ ...assembled.input, decisions, evidenceComplete });
    records.set(record.issue, record);
  }

  for (const assembled of input.issues) {
    const record = records.get(assembled.input.issue) as LedgerRecord;
    if (record.episodes.length) coverage.timelinesComplete += 1; else coverage.timelinesMissing += 1;
    coverage.attemptsKnown += record.episodes.reduce((s, e) => s + e.workAttempts.length, 0);
    const handoffs = assembled.prs.map((pr) => {
      if (pr.successfulChecks == null || pr.checksComplete === false) coverage.checksUnknown += 1;
      if (!pr.reviewKnown || pr.review === null || pr.review?.coversHead === null) coverage.reviewUnknown += 1;
      return handoffFromPr(assembled.input.issue, pr);
    });
    // Merge/owner timing comes from the cohort-chosen PR, never the first
    // listed one: classify first without merge fields, then bind timing.
    const probe = buildCohortReport([{
      issue: assembled.input.issue, record, handoffs,
      withdrawn: assembled.withdrawn, manuallyCompleted: assembled.manuallyCompleted,
    }], { asOf: input.asOf, cohortSize: 1 });
    const chosenPr = assembled.prs.find((p) => p.number === probe.issues[0]?.prNumber) ?? null;
    cohortInputs.push({
      issue: assembled.input.issue,
      record,
      handoffs,
      withdrawn: assembled.withdrawn,
      manuallyCompleted: assembled.manuallyCompleted,
      ownerDecisionAt: chosenPr?.ownerDecisionAt ?? null,
      mergedAt: chosenPr?.mergedAt ?? null,
    });
  }

  const cohort = buildCohortReport(cohortInputs, { asOf: input.asOf });
  // Rows cover every assembled issue, not just the enrolled cohort: score
  // each issue against the same cohort rules with a single-issue cohort so
  // the 21st+ issue still reports its true state and age.
  for (const assembled of input.issues) {
    const ownInput = cohortInputs.find((c) => c.issue === assembled.input.issue) as CohortIssueInput;
    const own = buildCohortReport([ownInput], { asOf: input.asOf, cohortSize: 1 }).issues[0];
    const result = cohort.issues.find((i) => i.issue === assembled.input.issue) ?? own;
    // The chosen PR is the cohort's, never simply the first linked one.
    const pr = assembled.prs.find((p) => p.number === own?.prNumber) ?? assembled.prs[0] ?? null;
    const blocked = assembled.labels.includes(blockedLabel());
    const deliveredMerged = ["delivered-timely", "delivered-late", "delivered-with-rescue"].includes(result?.outcome ?? "") && pr?.mergedAt;
    const { action, actor } = deliveredMerged
      ? { action: "merged — close-out/follow-up only", actor: "none" as const }
      : nextActionFor(result?.outcome ?? "unknown", pr?.oneWay ?? null, blocked);
    rows.push({
      issue: assembled.input.issue,
      authorizedAt: result?.authorizedAt ?? records.get(assembled.input.issue)?.firstAuthorizedAt ?? null,
      labels: assembled.labels,
      outcome: result?.outcome ?? "unknown",
      evidenceReadyAt: result?.evidenceReadyAt ?? null,
      ageDays: result ? (Date.parse(input.asOf) - Date.parse(result.authorizedAt)) / 86_400_000 : 0,
      nextAction: action,
      actor,
      oneWayDoor: pr?.oneWay ?? null,
    });
  }
  rows.sort((a, b) =>
    (a.authorizedAt ?? "").localeCompare(b.authorizedAt ?? "") || a.issue - b.issue);
  notes.push("humanRescue is not observable from GitHub reads alone and stays unknown until a trusted source records it; affected handoffs therefore cannot pass as clean");
  notes.push("admission reasons are not parsed from run logs in gh mode; declined dispatches post no attempt marker and are not attributable from gh reads alone (never an invented cause)");
  if (input.audit && !input.audit.enumerationComplete) notes.push("landing audit enumeration incomplete: counts are a lower bound");
  const config = safeLimits();
  return {
    version: LIVE_EVIDENCE_VERSION,
    repository: input.repository,
    generatedAt: input.asOf,
    policy: { limits: input.limits !== undefined ? input.limits : config, runtimePin: input.pin ?? process.env.FACTORY_RUNTIME_SHA ?? null },
    cohort,
    issues: rows,
    landingAudit: input.audit?.counts ?? null,
    coverage,
    notes,
  };
}

function safeLimits(): Record<string, unknown> | null {
  try {
    return (loadConfig().limits ?? null) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

export function renderLiveReport(r: LiveEvidenceReport): string {
  const c = r.cohort;
  return [
    `## Live delivery evidence — ${r.repository} (as of ${r.generatedAt})`,
    "",
    `- Policy: limits ${r.policy.limits ? JSON.stringify(r.policy.limits) : "unknown (config unreadable)"}; runtime pin ${r.policy.runtimePin ?? "unknown"}`,
    `- Cohort: enrolled ${c.enrolled}; timely clean ${c.timelyClean} (threshold ${c.threshold}: ${c.thresholdPasses === null ? "not yet decidable" : c.thresholdPasses ? "PASS" : "FAIL"}); outcomes ${Object.entries(c.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(", ") || "none"}`,
    `- Coverage: timelines complete ${r.coverage.timelinesComplete}, missing ${r.coverage.timelinesMissing}; attempts known ${r.coverage.attemptsKnown}; checks unknown ${r.coverage.checksUnknown}; review unknown ${r.coverage.reviewUnknown}`,
    r.landingAudit ? `- Landing audit: verified ${r.landingAudit["verified-compliant"]}, violations ${r.landingAudit["confirmed-violation"]}, unverifiable ${r.landingAudit.unverifiable}` : "- Landing audit: not run",
    "",
    "| Issue | Authorized | Outcome | Age (d) | Next action | Actor | One-way |",
    "|---|---|---|---|---|---|---|",
    ...r.issues.map((i) => `| #${i.issue} | ${i.authorizedAt ?? "—"} | ${i.outcome} | ${i.ageDays.toFixed(1)} | ${i.nextAction} | ${i.actor} | ${i.oneWayDoor === null ? "unknown" : i.oneWayDoor ? "yes" : "no"} |`),
    ...r.notes.map((n) => `- Note: ${n}`),
  ].join("\n");
}

// ── gh assembly (read-only) ──────────────────────────────────────────────────
const defaultGh: GhRunner = (args) =>
  JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));

export function fetchAssembledIssue(
  repo: string, issue: number, owner: string, labels: string[], gh: GhRunner,
): AssembledIssue {
  const base = fetchIssueInput(repo, issue, owner, [], gh);
  let runs: RawRun[] = [];
  let runsKnown = true;
  try {
    // Consumer mode: the caller workflow serves every job, so list its runs
    // and keep the ones titled for this job.
    const target = dispatchTarget("factory-issue.yml");
    const raw = gh(["run", "list", "--repo", repo, "--workflow", target.workflow, "--limit", "100",
      "--json", target.runName ? "databaseId,createdAt,displayTitle" : "databaseId,createdAt"]) as Array<{ databaseId: number; createdAt: string; displayTitle?: string }>;
    const listed = target.runName ? raw.filter((r) => r.displayTitle === target.runName) : raw;
    const wanted = new Set((base.attempts ?? []).map((a) => a.runId));
    const listedIds = new Set(listed.map((r) => String(r.databaseId)));
    // A wanted attempt whose run fell out of the fetched window is a named
    // gap, not silently complete evidence.
    if ([...wanted].some((id) => !listedIds.has(id))) runsKnown = false;
    for (const run of listed) {
      if (!wanted.has(String(run.databaseId))) continue;
      try {
        const detail = gh(["api", `repos/${repo}/actions/runs/${run.databaseId}/jobs`]) as {
          jobs?: Array<{ name: string; conclusion: string | null; started_at?: string | null }>;
        };
        runs.push({
          id: String(run.databaseId),
          createdAt: run.createdAt,
          jobs: (detail.jobs ?? []).map((j) => ({ name: j.name, conclusion: j.conclusion, startedAt: j.started_at ?? null })),
        });
      } catch { runsKnown = false; }
    }
  } catch { runsKnown = false; }

  const requiredChecks = fetchRequiredChecks(repo, gh) ?? [];
  const oneWayPaths = configuredOneWayPaths();
  const keyPresent = Boolean(process.env.FACTORY_REVIEW_KEY || process.env.FACTORY_APP_KEY);
  const prs: PrEvidenceRaw[] = [];
  let prsKnown = true;
  for (const linked of base.linkedPrs ?? []) {
    try {
      const pr = gh(["pr", "view", String(linked.number), "--repo", repo,
        "--json", "number,headRefOid,headRefName,isDraft,body,createdAt,mergedAt,reviews,comments,files"]) as Record<string, any>;
      const head = String(pr.headRefOid ?? linked.headRefOid ?? "");
      let successfulChecks: string[] | null = null;
      let checksComplete = false;
      let checksAt = "";
      try {
        const runsDetail = gh(["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`]) as {
          total_count?: number;
          check_runs?: Array<{ name: string; conclusion: string | null; completed_at?: string | null }>;
        };
        const fetched = runsDetail.check_runs ?? [];
        if (fetched.length) {
          successfulChecks = successfulCheckNames(fetched);
          checksComplete = requiredChecks.length > 0 && (runsDetail.total_count ?? fetched.length) <= fetched.length;
          // Latest completion among required checks: evidence held only once
          // the slowest required check had passed.
          const times = fetched
            .filter((c) => requiredChecks.includes(c.name) && c.conclusion === "success" && c.completed_at)
            .map((c) => String(c.completed_at));
          checksAt = times.sort().at(-1) ?? "";
        }
      } catch { successfulChecks = null; checksComplete = false; }

      // Signed verdicts are comments, not formal reviews: take the time from
      // the comment/review entry that produced the verified record.
      const entries = reviewEntries(pr);
      let review: PrEvidenceRaw["review"] = null;
      let reviewKnown = false;
      let reviewAt = "";
      if (keyPresent) {
        reviewKnown = true;
        const record = latestSignedVerdict(entries, { verify: defaultVerifier() });
        if (record !== null) {
          review = {
            verdict: record.verdict,
            signatureValid: true,
            coversHead: coversHead(record, head, null) ? true : record.patchId ? null : false,
          };
          reviewAt = entries.find((e) => e.body === record.body)?.createdAt ?? "";
        }
      }
      const files = ((pr.files ?? []) as Array<{ path: string }>).map((f) => f.path);
      const oneWay = files.length ? !isTwoWayDoor(files, oneWayPaths).eligible : null;
      const acceptanceAt = pr.createdAt ? String(pr.createdAt) : "";
      // Evidence-ready = latest of (signed review, required checks,
      // acceptance-at-creation); merge time is a separate event, never this.
      const evidenceKnown = reviewKnown && review !== null && review.verdict === "approve" && review.coversHead === true && checksComplete;
      const evidenceAt = evidenceKnown && reviewAt
        ? [reviewAt, checksAt, acceptanceAt].filter(Boolean).sort().at(-1) ?? null
        : null;
      const ownerReviews = ((pr.reviews ?? []) as Array<{ author?: { login?: string }; state?: string; submittedAt?: string; createdAt?: string }>)
        .filter((r) => r.state === "APPROVED" && r.author?.login?.toLowerCase() === owner.toLowerCase());
      const ownerDecisionAt = ownerReviews.length
        ? String([...ownerReviews].map((r) => r.submittedAt ?? r.createdAt ?? "").filter(Boolean).sort().at(-1) ?? "") || null
        : null;
      prs.push({
        number: linked.number,
        headRefOid: head,
        currentHeadRefOid: head,
        isDraft: pr.isDraft ?? null,
        body: String(pr.body ?? ""),
        successfulChecks,
        checksComplete,
        requiredChecks,
        review,
        reviewKnown,
        evidenceAt,
        evidenceKnown: evidenceAt !== null,
        oneWay,
        mergedAt: pr.mergedAt ? String(pr.mergedAt) : null,
        ownerDecisionAt,
      });
    } catch {
      // A failed PR read is named unknown, never silently dropped.
      prsKnown = false;
    }
  }
  return {
    input: { ...base, evidenceComplete: base.evidenceComplete !== false && prsKnown },
    runs, runsKnown, prs, labels,
  };
}

function main(args: string[]): number {
  let report: LiveEvidenceReport;
  if (args.includes("--input")) {
    let parsed: LiveEvidenceInput;
    try {
      parsed = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8"));
    } catch {
      console.error("live-evidence: --input file is missing or not valid JSON");
      return 64;
    }
    report = buildLiveReport(parsed);
  } else {
    const repo = args.includes("--repo") ? args[args.indexOf("--repo") + 1] : undefined;
    if (!repo) {
      console.error("live-evidence: --repo <owner/repo> or --input <file.json> required");
      return 64;
    }
    const owner = args.includes("--owner") ? args[args.indexOf("--owner") + 1] : requireOwner();
    const ready = defaultGh(["issue", "list", "--repo", repo, "--state", "open", "--label", "ready-for-agent",
      "--limit", "100", "--json", "number,labels"]) as Array<{ number: number; labels: Array<{ name: string }> }>;
    const issues = ready.map((i) => fetchAssembledIssue(
      repo, i.number, owner, i.labels.map((l) => l.name), defaultGh,
    ));
    const audit = args.includes("--no-audit") ? null : auditLandings(fetchAuditInput(repo, "main", 30, owner, defaultGh));
    report = buildLiveReport({
      repository: repo, owner, asOf: new Date().toISOString(), issues, audit,
      pin: process.env.FACTORY_RUNTIME_SHA ?? null,
    });
  }
  console.log(args.includes("--markdown") ? renderLiveReport(report) : JSON.stringify(report, null, 2));
  return 0;
}

if (process.argv[1]?.endsWith("live-evidence.ts")) process.exitCode = main(process.argv.slice(2));
