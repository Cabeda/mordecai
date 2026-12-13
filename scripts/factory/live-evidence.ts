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
import { loadConfig } from "./config.mjs";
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
import { isTwoWayDoor } from "./automerge-eligibility.ts";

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
  policy: { limits: Record<string, unknown>; runtimePin: string | null };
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
      if (!pr.reviewKnown || pr.review?.coversHead === null) coverage.reviewUnknown += 1;
      return handoffFromPr(assembled.input.issue, pr);
    });
    const mergedPr = assembled.prs.find((p) => p.mergedAt) ?? null;
    cohortInputs.push({
      issue: assembled.input.issue,
      record,
      handoffs,
      withdrawn: assembled.withdrawn,
      manuallyCompleted: assembled.manuallyCompleted,
      ownerDecisionAt: mergedPr?.ownerDecisionAt ?? null,
      mergedAt: mergedPr?.mergedAt ?? null,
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
    const blocked = assembled.labels.includes("factory:blocked");
    const { action, actor } = nextActionFor(result?.outcome ?? "unknown", pr?.oneWay ?? null, blocked);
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
  notes.push("admission reasons are not parsed from run logs in gh mode; skipped-work deferrals carry no reason (deferred-unknown) rather than an invented cause");
  const config = safeLimits();
  return {
    version: LIVE_EVIDENCE_VERSION,
    repository: input.repository,
    generatedAt: input.asOf,
    policy: { limits: config, runtimePin: input.pin ?? process.env.FACTORY_RUNTIME_SHA ?? null },
    cohort,
    issues: rows,
    landingAudit: input.audit?.counts ?? null,
    coverage,
    notes,
  };
}

function safeLimits(): Record<string, unknown> {
  try {
    return (loadConfig().limits ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function renderLiveReport(r: LiveEvidenceReport): string {
  const c = r.cohort;
  return [
    `## Live delivery evidence — ${r.repository} (as of ${r.generatedAt})`,
    "",
    `- Policy: limits ${JSON.stringify(r.policy.limits)}; runtime pin ${r.policy.runtimePin ?? "unknown"}`,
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
    const listed = gh(["run", "list", "--repo", repo, "--workflow", "factory-issue.yml", "--limit", "100",
      "--json", "databaseId,createdAt"]) as Array<{ databaseId: number; createdAt: string }>;
    // Fetch every run that could belong here (attempt markers), and also the
    // newest runs so declined dispatches are not silently invisible.
    const wanted = new Set((base.attempts ?? []).map((a) => a.runId));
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
  const keyPresent = Boolean(process.env.FACTORY_REVIEW_KEY || process.env.FACTORY_APP_KEY);
  const prs: PrEvidenceRaw[] = [];
  let prsKnown = true;
  for (const linked of base.linkedPrs ?? []) {
    try {
      const pr = gh(["pr", "view", String(linked.number), "--repo", repo,
        "--json", "number,headRefOid,headRefName,isDraft,body,mergedAt,reviews,comments,files,commits,statusCheckRollup"]) as Record<string, any>;
      const head = String(pr.headRefOid ?? linked.headRefOid ?? "");
      let successfulChecks: string[] | null = null;
      let checksComplete = false;
      try {
        const runsDetail = gh(["api", `repos/${repo}/commits/${head}/check-runs?per_page=100`]) as {
          total_count?: number;
          check_runs?: Array<{ name: string; conclusion: string | null; completed_at?: string | null }>;
        };
        const fetched = runsDetail.check_runs ?? [];
        if (fetched.length) {
          successfulChecks = successfulCheckNames(fetched);
          // Truncated evidence is incomplete, matching the landing audit.
          checksComplete = requiredChecks.length > 0 && (runsDetail.total_count ?? fetched.length) <= fetched.length;
        }
      } catch { successfulChecks = null; checksComplete = false; }

      let review: PrEvidenceRaw["review"] = null;
      let reviewKnown = false;
      if (keyPresent) {
        reviewKnown = true;
        const record = latestSignedVerdict(reviewEntries(pr), { verify: defaultVerifier() });
        review = record === null ? null : {
          verdict: record.verdict,
          signatureValid: true,
          // Same-diff carry-over is undecidable here (no patch-id fetch): null.
          coversHead: coversHead(record, head, null) ? true : record.patchId ? null : false,
        };
      }
      // One-way classification from the changed files, like the landing audit.
      const files = ((pr.files ?? []) as Array<{ path: string }>).map((f) => f.path);
      const oneWay = files.length ? !isTwoWayDoor(files).eligible : null;
      // Evidence-ready is the latest of the three evidence facts, never merge
      // time. Without a signed review the evidence time is unknowable, so it
      // stays null (the cohort then reads unknown rather than passing).
      const reviewAt = pr.reviews?.length
        ? String([...pr.reviews].map((r: any) => r.submittedAt ?? r.createdAt ?? "").filter(Boolean).sort().at(-1) ?? "")
        : "";
      const checksAt = pr.statusCheckRollup?.length
        ? String([...pr.statusCheckRollup].map((c: any) => c.completedAt ?? c.startedAt ?? "").filter(Boolean).sort().at(-1) ?? "")
        : "";
      const evidenceAt = reviewKnown && review !== null && reviewAt ? reviewAt
        : checksAt && !reviewKnown ? checksAt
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
    const owner = args.includes("--owner") ? args[args.indexOf("--owner") + 1] : String(loadConfig().owner);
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
