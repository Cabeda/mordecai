/**
 * Opt-in report of a runtime-owned factory failure as a Discussion in the
 * consumer's own repository.
 *
 * Deterministic: the payload is an allowlist of facts the runtime already
 * knows. Never consumer source, Issue/PR bodies, transcripts or error
 * messages. A report never fails the run that makes it — the token may lack
 * `discussions: write` and the repository may have Discussions disabled, and
 * both are the consumer's setup to finish.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export const REPORT_KINDS = ["no-deliverable", "delivery-failed"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export interface DefectReport {
  kind: ReportKind;
  fingerprint: string;
  runtime: { ref: string; sha: string };
  observed: { run: string; workflow: string; step: string };
  point: { path: string; symbol: string };
  count: number;
}

export interface DefectFacts {
  sha?: string;
  ref?: string;
  run?: string;
  workflow?: string;
  step?: string;
}

/** Runtime-owned call sites only. A consumer path here would make the
 *  boundary a guess instead of a property of this map. */
const POINTS: Record<ReportKind, { path: string; symbol: string }> = {
  "no-deliverable": { path: "scripts/factory/deliver.ts", symbol: "deliveryPlan" },
  "delivery-failed": { path: "scripts/factory/deliver.ts", symbol: "main" },
};

export const CATEGORY = "Factory feedback";
export const MAX_PER_DAY = 3;

export function buildReport(kind: ReportKind, facts: DefectFacts, count = 1): DefectReport | null {
  const point = POINTS[kind];
  const sha = String(facts.sha ?? "").trim().toLowerCase();
  if (!point || !/^[0-9a-f]{40}$/.test(sha)) return null;
  return {
    kind,
    // Deliberately omits repo and consumer SHA: the same defect reads as the
    // same defect, and count is per consumer.
    fingerprint: `${kind}:${sha}:${point.path}`,
    runtime: { ref: facts.ref?.trim() || sha.slice(0, 7), sha },
    observed: {
      run: String(facts.run ?? "").trim(),
      workflow: String(facts.workflow ?? "").trim(),
      step: String(facts.step ?? "deliver").trim(),
    },
    point,
    count: Number.isInteger(count) && count > 0 ? count : 1,
  };
}

export function reportTitle(report: DefectReport): string {
  return `[factory] ${report.kind}: ${report.point.path}`;
}

export function reportBody(report: DefectReport): string {
  const sentence = report.kind === "no-deliverable"
    ? "A Factory run ended without a deliverable Change. The evidence below is the runtime's own record."
    : "Delivering a Factory Change failed inside the runtime. The evidence below is the runtime's own record.";
  return `${sentence}\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\``;
}

export function reportedCount(body: string): number {
  const match = body.match(/```json\s*\n([\s\S]*?)\n```/);
  if (!match) return 0;
  try {
    const count = JSON.parse(match[1])?.count;
    return Number.isInteger(count) && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

/** The fingerprint a discussion body was created with, if it has one. */
export function reportedFingerprint(body: string): string | null {
  const match = body.match(/```json\s*\n([\s\S]*?)\n```/);
  if (!match) return null;
  try {
    const fingerprint = JSON.parse(match[1])?.fingerprint;
    return typeof fingerprint === "string" && fingerprint.length > 0 ? fingerprint : null;
  } catch {
    return null;
  }
}

export interface ExistingDiscussion {
  id: string;
  number: number;
  title: string;
  body: string;
  closed: boolean;
  createdAt: string;
}

export type Decision =
  | { action: "create" }
  | { action: "update"; number: number; report: DefectReport }
  | { action: "skip"; reason: string };

/** Closed is a human's "no": suppress. Open aggregates. Otherwise the daily cap. */
export function decideReport(
  report: DefectReport,
  existing: ExistingDiscussion[],
  today: string,
): Decision {
  const title = reportTitle(report);
  // New reports carry the fingerprint in the body; an old discussion without
  // one falls back to the title. A closed discussion for one runtime must not
  // suppress the same defect at a later runtime.
  const matches = existing.filter((entry) => {
    const fingerprint = reportedFingerprint(entry.body);
    return fingerprint ? fingerprint === report.fingerprint : entry.title === title;
  });
  if (matches.some((entry) => entry.closed)) return { action: "skip", reason: "closed by a human" };
  const open = matches.find((entry) => !entry.closed);
  if (open) {
    const count = (reportedCount(open.body) || report.count) + 1;
    return { action: "update", number: open.number, report: { ...report, count } };
  }
  const createdToday = existing.filter((entry) =>
    entry.createdAt.startsWith(today) && entry.title.startsWith("[factory] ")).length;
  if (createdToday >= MAX_PER_DAY) return { action: "skip", reason: `daily cap ${MAX_PER_DAY}` };
  return { action: "create" };
}

const QUERY_REPO = `query($owner:String!,$name:String!){
  repository(owner:$owner,name:$name){
    id
    hasDiscussionsEnabled
    discussionCategories(first:100){nodes{id name}}
  }
}`;

const QUERY_DISCUSSIONS = `query($owner:String!,$name:String!,$category:ID!){
  repository(owner:$owner,name:$name){
    discussions(first:100,categoryId:$category){
      nodes{id number title body closed createdAt}
    }
  }
}`;

const CREATE_DISCUSSION = `mutation($repo:ID!,$category:ID!,$title:String!,$body:String!){
  createDiscussion(input:{repositoryId:$repo,categoryId:$category,title:$title,body:$body}){
    discussion{url}
  }
}`;

const UPDATE_DISCUSSION = `mutation($discussion:ID!,$body:String!){
  updateDiscussion(input:{discussionId:$discussion,body:$body}){
    discussion{url}
  }
}`;

export interface PublishResult {
  url?: string;
  warning?: string;
}

type Run = (args: string[]) => string;

function graphql(run: Run, query: string, fields: Record<string, string>): any {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(fields)) args.push("-f", `${key}=${value}`);
  return JSON.parse(run(args));
}

export function publishReport(
  report: DefectReport,
  today: string,
  run: Run = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }),
): PublishResult {
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const [owner, name] = repo.split("/");
  if (!owner || !name) return { warning: "upstream feedback skipped: no repository context" };

  let facts;
  try {
    facts = graphql(run, QUERY_REPO, { owner, name }).data?.repository;
  } catch (error) {
    return { warning: `upstream feedback skipped: ${brief(error)}` };
  }
  if (!facts?.hasDiscussionsEnabled) return { warning: "upstream feedback skipped: Discussions are disabled" };
  const category = facts.discussionCategories?.nodes?.find((node: any) => node.name === CATEGORY);
  if (!category) return { warning: `upstream feedback skipped: no "${CATEGORY}" discussion category` };

  let existing: ExistingDiscussion[] = [];
  try {
    existing = graphql(run, QUERY_DISCUSSIONS, { owner, name, category: category.id })
      .data?.repository?.discussions?.nodes ?? [];
  } catch (error) {
    return { warning: `upstream feedback skipped: ${brief(error)}` };
  }

  const decision = decideReport(report, existing, today);
  if (decision.action === "skip") return { warning: `upstream feedback not filed: ${decision.reason}` };

  try {
    if (decision.action === "update") {
      const url = graphql(run, UPDATE_DISCUSSION, {
        discussion: existing.find((entry) => entry.number === decision.number)?.id ?? "",
        body: reportBody(decision.report),
      }).data?.updateDiscussion?.discussion?.url;
      return { url };
    }
    const url = graphql(run, CREATE_DISCUSSION, {
      repo: facts.id,
      category: category.id,
      title: reportTitle(report),
      body: reportBody(report),
    }).data?.createDiscussion?.discussion?.url;
    return { url };
  } catch (error) {
    return { warning: `upstream feedback skipped: ${brief(error)}` };
  }
}

function brief(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0].slice(0, 200);
}

function runtimeSha(): string {
  const pinned = (process.env.FACTORY_RUNTIME_SHA ?? "").trim().toLowerCase();
  if (/^[0-9a-f]{40}$/.test(pinned)) return pinned;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function stepSummary(line: string): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  try {
    appendFileSync(file, `${line}\n`);
  } catch {
    // A summary that cannot be written must not fail the run either.
  }
}

export interface ReportContext {
  enabled: boolean;
  facts?: DefectFacts;
  today?: string;
  run?: Run;
}

/** The only entry point delivery calls. Swallows every failure by design. */
export function reportDefect(kind: ReportKind, context: ReportContext): PublishResult {
  if (!context.enabled) return {};
  try {
    const facts = { ...context.facts, sha: context.facts?.sha || runtimeSha() };
    const report = buildReport(kind, facts);
    if (!report) return { warning: "upstream feedback skipped: no runtime revision" };
    const result = publishReport(report, context.today ?? new Date().toISOString().slice(0, 10), context.run);
    if (result.warning) stepSummary(`- ${result.warning}`);
    return result;
  } catch (error) {
    return { warning: `upstream feedback skipped: ${brief(error)}` };
  }
}

export function upstreamFeedbackEnabled(config: any): boolean {
  return config?.feedback?.reportFactoryDefects === true;
}
