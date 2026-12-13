/**
 * Owner-readiness ledger (#70, part of #11). Read-only and provider-neutral:
 * the unit of record is one owner-authorized readiness episode of one issue,
 * not a workflow conclusion. A green run that deferred (e.g. run 48857109891
 * on #56, daily budget exhausted) is a deferral here, never a delivery and
 * never a work attempt; a skipped work job increments nothing.
 *
 * Authorization is never inferred from label presence: an episode starts only
 * on a `ready-for-agent` label event by the configured owner (same rule as
 * `ownerOffered` in issue-authority.ts) and ends on its removal or on issue
 * close. Re-labelling inside an episode does not move its start, so the
 * delivery clock in #71 cannot be reset by a re-label. A close/reopen pair
 * alone starts nothing (labels persist across reopen); only a fresh owner
 * label after reopen opens a new episode.
 *
 * Admission outcomes are caller-supplied trusted evidence — the admit step's
 * reason/output and the work job's conclusion, parsed from bounded run logs —
 * keyed by run id. Issue comments are never admission evidence (anyone can
 * write one); comments are read only for trusted attempt markers. Missing
 * evidence names itself `unknown`/`no-run`; it can never read as admitted.
 *
 * This module writes nothing and introduces no lease or budget writer.
 * Coordinate with #53/#67/#69 before wiring it into any workflow.
 *
 *   node scripts/factory/readiness-ledger.ts --input ledger-input.json
 *   node scripts/factory/readiness-ledger.ts --repo owner/repo --issue 56 [--decisions decisions.json]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadConfig } from "./config.mjs";
import { parseAttempt } from "./issue-attempt.ts";

export const LEDGER_VERSION = 1;
export const READY_LABEL = "ready-for-agent";

export type AdmissionOutcome =
  | "admitted"
  | "deferred-budget"
  | "deferred-capacity"
  | "deferred-ordering"
  | "deferred-unknown"
  | "blocked"
  | "no-run"
  | "unknown";

export interface TimelineEventInput {
  event: "labeled" | "unlabeled" | "closed" | "reopened";
  label?: string;
  actor: string;
  at: string;
}

/**
 * Trusted admit-step evidence for one run, parsed by the caller from run logs.
 * Attempt identity is required: claim identity is run + attempt, and
 * attempt-less evidence is never guessed at (see buildReadinessLedger).
 */
export interface AdmissionEvidence {
  runId: string;
  attempt: string;
  at: string;
  /** Admit-step result text, e.g. `skip: older issue #56 goes first (rank 2, 1 free slot(s))`. */
  reason?: string;
  /** Explicit `run=true` from the trusted admit/reserve output. */
  admitted?: boolean;
  /** Conclusion of the `factory` work job: success/failure/skipped/... */
  workJob?: string | null;
  /** The work job's `worked` output (claim fence): false means no work ran. */
  worked?: boolean | null;
  workStartedAt?: string | null;
  runtimeSha?: string | null;
}

export interface AttemptEvidence { runId: string; attempt: string; at?: string | null }
export interface LinkedPrEvidence { number: number; headRefOid?: string | null; createdAt?: string | null }

export interface IssueLedgerInput {
  repository: string;
  issue: number;
  /** Configured owner login; only their label events authorize readiness. */
  owner: string;
  timeline: TimelineEventInput[];
  decisions?: AdmissionEvidence[];
  attempts?: AttemptEvidence[];
  linkedPrs?: LinkedPrEvidence[];
  /** False when pagination/retention may have hidden events; the outcome then reads unknown. */
  timelineComplete?: boolean;
  evidenceComplete?: boolean;
}

export interface NormalizedDecision {
  runId: string;
  attempt: string | null;
  at: string;
  outcome: AdmissionOutcome;
  reason: string | null;
  runtimeSha: string | null;
  workStartedAt: string | null;
  countedAsWorkAttempt: boolean;
}

export interface ReadinessEpisode {
  id: string;
  authorizedAt: string;
  authorizedBy: string;
  endedAt: string | null;
  endedBy: string | null;
  endedByOwner: boolean;
  status: "ready" | "revoked" | "withdrawn";
  outcome: AdmissionOutcome;
  decisions: NormalizedDecision[];
  /** Attempt markers that actually spent work (deduplicated, skipped jobs excluded). */
  workAttempts: AttemptEvidence[];
  workStartedAt: string | null;
  runtimeShas: string[];
  linkedPrs: LinkedPrEvidence[];
}

export interface LedgerRecord {
  version: number;
  repository: string;
  issue: number;
  owner: string;
  /** First authorized readiness ever recorded; relabels never move it (#71's clock). */
  firstAuthorizedAt: string | null;
  episodes: ReadinessEpisode[];
  unattachedDecisions: NormalizedDecision[];
  unattachedAttempts: AttemptEvidence[];
  unattachedLinkedPrs: LinkedPrEvidence[];
  /** Why this record may be incomplete; empty only when nothing is known missing. */
  incomplete: string[];
}

const isOwner = (actor: string, owner: string) => actor.toLowerCase() === owner.toLowerCase();
const time = (iso: string) => Date.parse(iso);

/**
 * Classify one admit-step reason. Admitted strings win first: the canonical
 * unforced reason ("ready issue within the free slots, under the cap",
 * admission.ts) contains "free slot", so capacity patterns must not see it.
 * Daily budget defers; per-issue budget blocks.
 */
export function classifyAdmissionReason(reason: string): AdmissionOutcome {
  const text = reason.toLowerCase();
  if (/^run\b|^ready issue,|^ready issue within\b/.test(text)) return "admitted";
  if (/daily (issue )?budget/.test(text)) return "deferred-budget";
  if (/older issue|older risk|rank \d|goes first|behind #?\d+/.test(text)) return "deferred-ordering";
  if (/cap \d|live lease|leased by|risk lane|actionable|already has change/.test(text)) return "deferred-capacity";
  if (/waiting on a human|factory:blocked|attempt budget exhausted|unoffered|closed,/.test(text)) return "blocked";
  return "deferred-unknown";
}

export function normalizeDecision(ev: AdmissionEvidence): NormalizedDecision {
  const reason = ev.reason?.trim() || null;
  const attempt = (ev.attempt ?? "").trim() || null;
  const skipped = ev.workJob === "skipped" || ev.worked === false;
  let outcome: AdmissionOutcome;
  // No attempt identity, no attribution: the decision is recorded but can
  // neither pass nor spend an attempt.
  if (attempt === null) {
    return {
      runId: String(ev.runId), attempt: null, at: ev.at, outcome: "unknown",
      reason, runtimeSha: ev.runtimeSha ?? null, workStartedAt: null, countedAsWorkAttempt: false,
    };
  }
  // A skipped work job proves no work ran, whatever the admit step claimed:
  // it cannot be admitted, counted, or read as a success.
  if (skipped) outcome = reason ? classifyAdmissionReason(reason) : "deferred-unknown";
  else if (ev.admitted === true || reason === "run") outcome = "admitted";
  else if (reason) outcome = classifyAdmissionReason(reason);
  else outcome = "unknown";
  if (outcome === "admitted" && skipped) outcome = "deferred-unknown";
  const counted = outcome === "admitted" && (ev.workJob != null || ev.workStartedAt != null || ev.worked === true);
  return {
    runId: String(ev.runId),
    attempt,
    at: ev.at,
    outcome,
    reason,
    runtimeSha: ev.runtimeSha ?? null,
    workStartedAt: counted ? (ev.workStartedAt ?? ev.at) : null,
    countedAsWorkAttempt: counted,
  };
}

interface EpisodeDraft {
  authorizedAt: string; authorizedBy: string;
  endedAt: string | null; endedBy: string | null; endedByOwner: boolean;
  status: ReadinessEpisode["status"];
}

export function buildReadinessLedger(input: IssueLedgerInput): LedgerRecord {
  const incomplete: string[] = [];
  if (input.timelineComplete === false) incomplete.push("timeline incomplete: readiness events may be missing (pagination or retention)");
  if (input.evidenceComplete === false) incomplete.push("admission evidence incomplete: decisions/attempts may be missing");

  const seenEvents = new Set<string>();
  const events = [...input.timeline]
    .filter((e) => {
      const key = JSON.stringify([e.event, e.label ?? "", e.actor, e.at]);
      if (seenEvents.has(key)) return false;
      seenEvents.add(key);
      return Number.isFinite(time(e.at));
    })
    .sort((a, b) => time(a.at) - time(b.at));

  const drafts: EpisodeDraft[] = [];
  let current: EpisodeDraft | null = null;
  for (const e of events) {
    if (e.event === "labeled" && e.label === READY_LABEL) {
      if (!current && isOwner(e.actor, input.owner)) {
        current = { authorizedAt: e.at, authorizedBy: e.actor, endedAt: null, endedBy: null, endedByOwner: false, status: "ready" };
      }
      // Any other label event inside an episode (incl. an owner re-label)
      // leaves the original authorizedAt untouched: the clock never resets.
    } else if (e.event === "unlabeled" && e.label === READY_LABEL && current) {
      current = { ...current, endedAt: e.at, endedBy: e.actor, endedByOwner: isOwner(e.actor, input.owner), status: "revoked" };
      drafts.push(current); current = null;
    } else if (e.event === "closed" && current) {
      current = { ...current, endedAt: e.at, endedBy: e.actor, endedByOwner: isOwner(e.actor, input.owner), status: "withdrawn" };
      drafts.push(current); current = null;
    }
  }
  if (current) drafts.push(current);
  if (!drafts.length) incomplete.push("no owner-authorized readiness episode found (label presence alone is not authorization)");

  const decisionsSeen = new Set<string>();
  const decisions = (input.decisions ?? []).map(normalizeDecision).filter((d) => {
    const key = JSON.stringify([d.runId, d.attempt, d.at, d.outcome, d.reason]);
    if (decisionsSeen.has(key)) return false;
    decisionsSeen.add(key);
    return true;
  }).sort((a, b) => time(a.at) - time(b.at));

  // Attempt identity is run + attempt (admission.ts). Attempt-less evidence
  // is named incomplete and its run's markers are not attributed at all,
  // unless a counted attempt-known decision names that exact marker.
  for (const d of decisions) {
    if (d.attempt === null) incomplete.push(`admission evidence for run ${d.runId} at ${d.at} has no attempt identity; not counted`);
  }
  const ambiguousRuns = new Set(decisions.filter((d) => d.attempt === null).map((d) => d.runId));
  const countedKeys = new Set(decisions.filter((d) => d.countedAsWorkAttempt).map((d) => `${d.runId}:${d.attempt}`));
  const skippedAttempts = new Set(decisions
    .filter((d) => (d.outcome.startsWith("deferred") || d.outcome === "blocked") && d.attempt !== null)
    .map((d) => `${d.runId}:${d.attempt}`));
  const workAttempts = [...(input.attempts ?? [])]
    .filter((a) => {
      const key = `${String(a.runId)}:${String(a.attempt)}`;
      return !skippedAttempts.has(key) && (!ambiguousRuns.has(String(a.runId)) || countedKeys.has(key));
    })
    .map((a) => ({ runId: String(a.runId), attempt: String(a.attempt), at: a.at ?? null }));
  for (const d of decisions) {
    if (d.countedAsWorkAttempt && d.attempt !== null &&
      !workAttempts.some((a) => a.runId === d.runId && a.attempt === d.attempt)) {
      workAttempts.push({ runId: d.runId, attempt: d.attempt, at: d.workStartedAt });
    }
  }
  const dedupedAttempts = workAttempts.filter((a, i) => workAttempts.findIndex((b) => b.runId === a.runId && b.attempt === a.attempt) === i);

  const inEpisode = (at: string, d: EpisodeDraft) =>
    time(at) >= time(d.authorizedAt) && (d.endedAt === null || time(at) <= time(d.endedAt));

  // Undated attempts/PRs are never guessed into an episode.
  const undatedAttempts = dedupedAttempts.filter((a) => a.at == null || !Number.isFinite(time(a.at)));
  if (undatedAttempts.length) {
    incomplete.push(`attempt evidence without timestamps left unattached: ${undatedAttempts.map((a) => `${a.runId}:${a.attempt}`).join(", ")}`);
  }
  const undatedPrs = (input.linkedPrs ?? []).filter((pr) => pr.createdAt == null || !Number.isFinite(time(pr.createdAt)));
  if (undatedPrs.length) {
    incomplete.push(`linked PR evidence without creation time left unattached: ${undatedPrs.map((pr) => `#${pr.number}`).join(", ")}`);
  }

  const episodes: ReadinessEpisode[] = drafts.map((d) => {
    const epsDecisions = decisions.filter((dec) => inEpisode(dec.at, d));
    const epsAttempts = dedupedAttempts.filter((a) =>
      a.at != null && Number.isFinite(time(a.at)) && inEpisode(a.at, d));
    const linkedPrs = (input.linkedPrs ?? []).filter((pr) =>
      pr.createdAt != null && Number.isFinite(time(pr.createdAt)) && inEpisode(pr.createdAt, d));
    const admitted = epsDecisions.some((dec) => dec.countedAsWorkAttempt);
    const latest = epsDecisions.at(-1);
    const outcome: AdmissionOutcome = input.timelineComplete === false || input.evidenceComplete === false
      ? "unknown"
      : admitted ? "admitted"
      : latest ? latest.outcome
      : "no-run";
    return {
      id: `${input.repository}#${input.issue}@${d.authorizedAt}`,
      authorizedAt: d.authorizedAt,
      authorizedBy: d.authorizedBy,
      endedAt: d.endedAt,
      endedBy: d.endedBy,
      endedByOwner: d.endedByOwner,
      status: d.status,
      outcome,
      decisions: epsDecisions,
      workAttempts: epsAttempts,
      workStartedAt: epsDecisions.find((dec) => dec.workStartedAt)?.workStartedAt ?? null,
      runtimeShas: [...new Set(epsDecisions.map((dec) => dec.runtimeSha).filter((s): s is string => s !== null))],
      linkedPrs,
    };
  });
  // Decisions/attempts/PRs claimed by no episode stay visible, never dropped.
  const claimedDecisions = new Set(episodes.flatMap((e) => e.decisions));
  const claimedAttempts = new Set(episodes.flatMap((e) => e.workAttempts));
  const claimedPrs = new Set(episodes.flatMap((e) => e.linkedPrs));
  return {
    version: LEDGER_VERSION,
    repository: input.repository,
    issue: input.issue,
    owner: input.owner,
    firstAuthorizedAt: drafts[0]?.authorizedAt ?? null,
    episodes,
    incomplete,
    unattachedDecisions: decisions.filter((d) => !claimedDecisions.has(d)),
    unattachedAttempts: dedupedAttempts.filter((a) => !claimedAttempts.has(a)),
    unattachedLinkedPrs: (input.linkedPrs ?? []).filter((pr) => !claimedPrs.has(pr)),
  };
}

export function renderRecords(records: LedgerRecord[]): string {
  const lines = [
    "| Issue | Authorized at | Status | Outcome | Work attempts | Incomplete |",
    "|---|---|---|---|---|---|",
  ];
  for (const r of records) {
    if (!r.episodes.length) {
      lines.push(`| #${r.issue} | — | no episode | unknown | 0 | ${r.incomplete.join("; ")} |`);
      continue;
    }
    for (const e of r.episodes) {
      lines.push(`| #${r.issue} | ${e.authorizedAt} | ${e.status} | ${e.outcome} | ${e.workAttempts.length} | ${r.incomplete.join("; ") || "—"} |`);
    }
  }
  return lines.join("\n");
}

// ── CLI (read-only gh reads; decisions evidence comes from a caller file) ────
export type GhRunner = (args: string[]) => unknown;
const defaultGh: GhRunner = (args) =>
  JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));

interface DecisionFileEntry extends AdmissionEvidence { issue?: number }

export function fetchIssueInput(repo: string, issue: number, owner: string, decisions: DecisionFileEntry[], gh: GhRunner): IssueLedgerInput {
  let timeline: TimelineEventInput[] = [];
  let timelineComplete = true;
  try {
    const raw = (gh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${issue}/events`]) as Array<Record<string, unknown>>).flat();
    timeline = raw.flatMap((e) => {
      const kind = String(e.event ?? "");
      if (kind !== "labeled" && kind !== "unlabeled" && kind !== "closed" && kind !== "reopened") return [];
      return [{
        event: kind as TimelineEventInput["event"],
        label: (e.label as { name?: string } | undefined)?.name,
        actor: (e.actor as { login?: string } | undefined)?.login ?? "",
        at: String(e.created_at ?? ""),
      }];
    });
  } catch { timelineComplete = false; }

  let attempts: AttemptEvidence[] = [];
  let evidenceComplete = timelineComplete;
  try {
    const comments = (gh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${issue}/comments?per_page=100`]) as Array<Record<string, unknown>>).flat();
    attempts = comments.flatMap((c) => {
      const parsed = parseAttempt(String(c.body ?? ""), { login: String((c.user as { login?: string } | undefined)?.login ?? "") });
      return parsed ? [{ runId: parsed.runId, attempt: parsed.attempt, at: String(c.created_at ?? "") }] : [];
    });
  } catch { evidenceComplete = false; }

  let linkedPrs: LinkedPrEvidence[] = [];
  try {
    const prs = gh(["pr", "list", "--repo", repo, "--state", "all", "--limit", "200",
      "--json", "number,headRefName,headRefOid,createdAt"]) as Array<Record<string, unknown>>;
    linkedPrs = prs
      .filter((p) => String(p.headRefName ?? "").startsWith(`factory/${issue}-`))
      .map((p) => ({ number: Number(p.number), headRefOid: String(p.headRefOid ?? ""), createdAt: String(p.createdAt ?? "") }));
  } catch { evidenceComplete = false; }
  return {
    repository: repo, issue, owner, timeline, attempts, linkedPrs,
    timelineComplete, evidenceComplete,
    decisions: decisions.filter((d) => d.issue === undefined || d.issue === issue),
  };
}

function flagValues(args: string[], name: string): string[] {
  return args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
}

function main(args: string[]): number {
  const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as never;
  let records: LedgerRecord[];
  const inputPath = args[args.indexOf("--input") + 1];
  if (args.includes("--input") && inputPath) {
    const parsed = readJson(inputPath) as IssueLedgerInput | { inputs: IssueLedgerInput[] };
    const inputs = Array.isArray((parsed as { inputs?: unknown }).inputs)
      ? (parsed as { inputs: IssueLedgerInput[] }).inputs : [parsed as IssueLedgerInput];
    records = inputs.map(buildReadinessLedger);
  } else {
    const repo = args[args.indexOf("--repo") + 1];
    const issues = flagValues(args, "--issue").map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!repo || !issues.length) {
      console.error("readiness-ledger: --repo <owner/repo> --issue <n> (repeatable), or --input <file.json>");
      return 64;
    }
    const ownerArg = args.includes("--owner") ? args[args.indexOf("--owner") + 1] : undefined;
    const owner = ownerArg || String(loadConfig().owner);
    const decisionsPath = args[args.indexOf("--decisions") + 1];
    const decisions: DecisionFileEntry[] = decisionsPath && args.includes("--decisions")
      ? (readJson(decisionsPath) as DecisionFileEntry[]) : [];
    records = issues.map((n) => buildReadinessLedger(fetchIssueInput(repo, n, owner, decisions, defaultGh)));
  }
  if (args.includes("--markdown")) console.log(renderRecords(records));
  else console.log(JSON.stringify(records, null, 2));
  return 0;
}

if (process.argv[1]?.endsWith("readiness-ledger.ts")) process.exitCode = main(process.argv.slice(2));
