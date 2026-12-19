/**
 * P0.1 baseline report (read-only): the numbers the handoff insists on
 * before raising concurrency — lead time, queue age/depth, CI duration,
 * blocked/owner-waiting load, merge-queue capability. No writes, no model:
 * `gh` reads only. Run from a consumer checkout:
 *
 *   node scripts/factory/baseline.ts [--days 30] [--json]
 *
 * Output is a markdown table (plus JSON with --json) for the PR/issue that
 * records the pilot step. Repeat after each cap change to compare.
 */
import { reportedBlockKind, type BlockKind } from "./block-report.ts";
import { dispatchTarget } from "./dispatch.mjs";
import { blockedLabel, legacyLogins, loadConfig, resolveRole } from "./config.mjs";
import { execFileSync } from "node:child_process";

export interface BaselinePR {
  number: number;
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  headRefName: string;
  state: string;
  isDraft: boolean;
  labels: Array<{ name: string }>;
}

export interface BaselineIssue {
  number: number;
  createdAt: string;
  labels: Array<{ name: string }>;
  hold?: { kind: BlockKind; since: string };
}

export interface BaselineRun {
  createdAt: string;
  updatedAt: string;
  status: string;
  conclusion: string | null;
}

export interface BaselineInput {
  prs: BaselinePR[];
  readyIssues: BaselineIssue[];
  blockedIssues: BaselineIssue[];
  ciRuns: BaselineRun[];
  /** Reviewer workflow runs; optional so older callers keep working. */
  reviewRuns?: BaselineRun[];
  mergeQueue: boolean;
  now: string;
  windowDays: number;
}

export interface Baseline {
  windowDays: number;
  factoryPrsMerged: number;
  leadTimeHours: { p50: number | null; p95: number | null };
  openFactoryPrs: number;
  ownerWaitingPrs: number;
  readyQueueDepth: number;
  readyOldestAgeDays: number | null;
  blockedIssues: number;
  holds?: Record<BlockKind, { count: number; oldestAgeDays: number | null }>;
  ciDurationMinutes: { p50: number | null; p95: number | null; runs: number };
  reviewDurationMinutes: { p50: number | null; p95: number | null; runs: number };
  mergeQueue: boolean;
}

const pct = (values: number[], q: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
};

const hours = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 3_600_000;
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

export function computeBaseline(input: BaselineInput): Baseline {
  const cutoff = Date.parse(input.now) - input.windowDays * 86_400_000;
  const inWindow = (iso: string) => Date.parse(iso) >= cutoff;
  const factory = (pr: BaselinePR) => /^(factory|opencode)\//.test(pr.headRefName);

  const mergedFactory = input.prs.filter(
    (pr) => factory(pr) && pr.state === "MERGED" && pr.mergedAt && inWindow(pr.createdAt),
  );
  const leads = mergedFactory.map((pr) => hours(pr.createdAt, pr.mergedAt as string));
  const openFactory = input.prs.filter((pr) => factory(pr) && pr.state === "OPEN");

  const ciMinutes = input.ciRuns
    .filter((run) => run.status === "completed" && inWindow(run.createdAt))
    .map((run) => (Date.parse(run.updatedAt) - Date.parse(run.createdAt)) / 60_000);

  const reviewMinutes = (input.reviewRuns ?? [])
    .filter((run) => run.status === "completed" && inWindow(run.createdAt))
    .map((run) => (Date.parse(run.updatedAt) - Date.parse(run.createdAt)) / 60_000);

  const readyAges = input.readyIssues.map((i) => days(i.createdAt, input.now));
  const holds: NonNullable<Baseline["holds"]> = {
    technical: { count: 0, oldestAgeDays: null },
    decision: { count: 0, oldestAgeDays: null },
    unknown: { count: 0, oldestAgeDays: null },
  };
  for (const issue of input.blockedIssues) {
    const group = holds[issue.hold?.kind ?? "unknown"];
    group.count += 1;
    if (issue.hold) group.oldestAgeDays = Math.max(group.oldestAgeDays ?? 0, days(issue.hold.since, input.now));
  }

  return {
    windowDays: input.windowDays,
    factoryPrsMerged: mergedFactory.length,
    leadTimeHours: { p50: pct(leads, 0.5), p95: pct(leads, 0.95) },
    openFactoryPrs: openFactory.length,
    ownerWaitingPrs: input.prs.filter(
      (pr) => pr.state === "OPEN" && pr.labels.some((l) => l.name === "needs-human"),
    ).length,
    readyQueueDepth: input.readyIssues.length,
    readyOldestAgeDays: readyAges.length ? Math.max(...readyAges) : null,
    blockedIssues: input.blockedIssues.length,
    holds,
    ciDurationMinutes: { p50: pct(ciMinutes, 0.5), p95: pct(ciMinutes, 0.95), runs: ciMinutes.length },
    reviewDurationMinutes: { p50: pct(reviewMinutes, 0.5), p95: pct(reviewMinutes, 0.95), runs: reviewMinutes.length },
    mergeQueue: input.mergeQueue,
  };
}

const fmt = (value: number | null, digits = 1) => (value === null ? "n/a" : value.toFixed(digits));

/**
 * Success metrics derived from the baseline (issue #11, handoff §05).
 * Targets are the handoff's proposed pilot targets — not measured SLAs:
 * optimize completed, validated work (landed changes), not active agents
 * or an empty backlog. Compare the same window week over week; a single
 * snapshot is a baseline, not a trend.
 */
export interface SuccessMetrics {
  mergesPerDay: number;
  /** Owner interventions as a share of landed + owner-waiting factory PRs (proxy). */
  ownerInterventionShare: number | null;
  /** CI minutes spent per landed factory PR across the window's CI runs. */
  ciMinutesPerMerged: number | null;
}

export function successMetrics(b: Baseline): SuccessMetrics {
  const ciTotal = b.ciDurationMinutes.runs > 0 && b.ciDurationMinutes.p50 !== null
    ? b.ciDurationMinutes.p50 * b.ciDurationMinutes.runs
    : null;
  const denom = b.factoryPrsMerged + b.ownerWaitingPrs;
  return {
    mergesPerDay: b.factoryPrsMerged / b.windowDays,
    ownerInterventionShare: denom > 0 ? b.ownerWaitingPrs / denom : null,
    ciMinutesPerMerged: ciTotal !== null && b.factoryPrsMerged > 0 ? ciTotal / b.factoryPrsMerged : null,
  };
}

export function renderSuccessMetrics(b: Baseline): string {
  const m = successMetrics(b);
  const pctOrNa = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
  return [
    "",
    "### Success metrics vs targets",
    "",
    "| Metric | Actual | Target |",
    "|---|---|---|",
    `| Landed factory changes/day | ${fmt(m.mergesPerDay, 2)} | trend ↑ window over window |`,
    `| Lead time p95 (h) | ${fmt(b.leadTimeHours.p95)} | trend ↓; queue-wait p95 < 15m once instrumented |`,
    `| Owner intervention share (proxy) | ${pctOrNa(m.ownerInterventionShare)} | < 5% of eligible changes |`,
    `| Ready queue oldest age (d) | ${fmt(b.readyOldestAgeDays, 2)} | trend ↓ (drain, don't just admit) |`,
    `| Blocked issues | ${b.blockedIssues} | trend ↓ |`,
    `| CI minutes per landed change (approx) | ${fmt(m.ciMinutesPerMerged)} | trend ↓ without weakening required checks |`,
    `| Unauthorized landings / approval bypasses | unverifiable — the baseline does not audit landings; run landing-audit.ts (#75) | 0 verified |`,
  ].join("\n");
}

export function renderBaseline(b: Baseline): string {
  return [
    `## Factory baseline (last ${b.windowDays} days)`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Factory PRs merged | ${b.factoryPrsMerged} |`,
    `| Lead time created→merged (h) p50 / p95 | ${fmt(b.leadTimeHours.p50)} / ${fmt(b.leadTimeHours.p95)} |`,
    `| Open factory PRs | ${b.openFactoryPrs} |`,
    `| Open PRs waiting on owner (\`needs-human\`) | ${b.ownerWaitingPrs} |`,
    `| Ready queue depth / oldest age (d) | ${b.readyQueueDepth} / ${fmt(b.readyOldestAgeDays, 2)} |`,
    `| Blocked issues (\`${blockedLabel()}\`) | ${b.blockedIssues} |`,
    ...Object.entries(b.holds ?? {}).map(([kind, hold]) =>
      `| ${kind} holds / oldest age (d) | ${hold.count} / ${fmt(hold.oldestAgeDays, 2)} |`),
    `| CI duration (min) p50 / p95 (${b.ciDurationMinutes.runs} runs) | ${fmt(b.ciDurationMinutes.p50)} / ${fmt(b.ciDurationMinutes.p95)} |`,
    `| Review duration (min) p50 / p95 (${b.reviewDurationMinutes.runs} runs) | ${fmt(b.reviewDurationMinutes.p50)} / ${fmt(b.reviewDurationMinutes.p95)} |`,
    `| Merge queue ruleset present | ${b.mergeQueue ? "yes" : "no — serial merge fallback"} |`,
  ].join("\n") + renderSuccessMetrics(b);
}

function gh<T>(args: string[]): T {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })) as T;
}

function main(args: string[]): number {
  const daysFlag = Number(args[args.indexOf("--days") + 1] ?? 30);
  const windowDays = Number.isInteger(daysFlag) && daysFlag > 0 ? daysFlag : 30;
  const now = new Date().toISOString();

  const prs = gh<BaselinePR[]>([
    "pr", "list", "--state", "all", "--limit", "200",
    "--json", "number,createdAt,mergedAt,closedAt,headRefName,state,isDraft,labels",
  ]);
  const readyIssues = gh<BaselineIssue[]>([
    "issue", "list", "--state", "open", "--label", "ready-for-agent", "--limit", "200",
    "--json", "number,createdAt,labels",
  ]);
  const blockedIssues = gh<BaselineIssue[]>([
    "issue", "list", "--state", "open", "--label", blockedLabel(), "--limit", "200",
    "--json", "number,createdAt,labels",
  ]);
  const config = loadConfig();
  const publishers = [config.owner, "github-actions[bot]", ...legacyLogins(config),
    ...Object.keys(config.roles).map(role => resolveRole(config, role).login)];
  for (const issue of blockedIssues) {
    const events = gh<Array<Array<{ event: string; created_at: string; label?: { name: string } }>>>([
      "api", `repos/{owner}/{repo}/issues/${issue.number}/events?per_page=100`, "--paginate", "--slurp",
    ]).flat();
    const since = events.findLast(event => event.event === "labeled" && event.label?.name === blockedLabel())?.created_at;
    if (!since) continue;
    const comments = gh<Array<Array<{ body: string; created_at: string; user: { login: string } }>>>([
      "api", `repos/{owner}/{repo}/issues/${issue.number}/comments?per_page=100`, "--paginate", "--slurp",
    ]).flat();
    const reports = comments.map(comment => ({ body: comment.body, createdAt: comment.created_at, author: comment.user.login }));
    issue.hold = { kind: reportedBlockKind(reports, since, publishers), since };
  }
  const ciRuns = gh<BaselineRun[]>([
    "run", "list", "--workflow", "CI", "--limit", "100",
    "--json", "createdAt,updatedAt,status,conclusion",
  ]);
  const reviewTarget = dispatchTarget("factory-reviewer.yml");
  const reviewListed = gh<Array<BaselineRun & { displayTitle?: string }>>([
    "run", "list", "--workflow", reviewTarget.workflow, "--limit", "100",
    "--json", reviewTarget.runName ? "createdAt,updatedAt,status,conclusion,displayTitle" : "createdAt,updatedAt,status,conclusion",
  ]);
  const reviewRuns = reviewTarget.runName ? reviewListed.filter((r) => r.displayTitle === reviewTarget.runName) : reviewListed;
  type Ruleset = { rules?: Array<{ type: string }> };
  let mergeQueue = false;
  try {
    const rulesets = gh<Ruleset[]>(["api", "repos/{owner}/{repo}/rulesets"]);
    mergeQueue = rulesets.some((r) => r.rules?.some((rule) => rule.type === "merge_queue"));
  } catch {
    mergeQueue = false;
  }

  const baseline = computeBaseline({ prs, readyIssues, blockedIssues, ciRuns, reviewRuns, mergeQueue, now, windowDays });
  if (args.includes("--json")) console.log(JSON.stringify(baseline, null, 2));
  else console.log(renderBaseline(baseline));
  return 0;
}

if (process.argv[1]?.endsWith("baseline.ts")) process.exitCode = main(process.argv.slice(2));
