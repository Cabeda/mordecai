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
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  "no-deliverable": { path: "scripts/factory/deliver.ts", symbol: "main" },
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

function reportedJson(body: string): Record<string, unknown> | null {
  const match = body.match(/```json\s*\n([\s\S]*?)\n```/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function reportedCount(body: string): number {
  const count = reportedJson(body)?.count;
  return Number.isInteger(count) && (count as number) > 0 ? (count as number) : 0;
}

/** A Discussion is ours only when its body carries our fingerprint. A human's
 *  Discussion with the same title is therefore never matched or overwritten. */
export function reportedFingerprint(body: string): string | null {
  const fingerprint = reportedJson(body)?.fingerprint;
  return typeof fingerprint === "string" ? fingerprint : null;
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

/** Closed is a human's "no" for that exact revision. Open aggregates. */
export function decideReport(
  report: DefectReport,
  existing: ExistingDiscussion[],
  today: string,
): Decision {
  const matches = existing.filter((entry) => reportedFingerprint(entry.body) === report.fingerprint);
  if (matches.some((entry) => entry.closed)) return { action: "skip", reason: "closed by a human" };
  const open = matches.find((entry) => !entry.closed);
  if (open) {
    const count = (reportedCount(open.body) || report.count) + 1;
    return { action: "update", number: open.number, report: { ...report, count } };
  }
  const createdToday = existing.filter((entry) =>
    entry.createdAt.startsWith(today) && reportedFingerprint(entry.body)).length;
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

// shortcut: first 100 Discussions in the category, no pagination — the cap is
// 3/day and one thread per revision; paginate when a category outgrows a page.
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

function git(dir: string[], args: string[]): string {
  try {
    return execFileSync("git", [...dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/**
 * The runtime checkout, not the consumer's: the module path resolves through
 * the consumer's `scripts/factory` symlink into `.factory-runtime`, so the
 * consumer's own HEAD never enters the fingerprint.
 */
export function runtimeRevision(root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")): { sha: string; ref: string } {
  const sha = git(["-C", root], ["rev-parse", "HEAD"]).toLowerCase();
  return { sha, ref: git(["-C", root], ["describe", "--tags", "--always"]) || sha.slice(0, 7) };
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
  let result: PublishResult;
  try {
    const revision = context.facts?.sha ? undefined : runtimeRevision();
    const facts = { ...context.facts, sha: context.facts?.sha || revision?.sha, ref: context.facts?.ref || revision?.ref };
    const report = buildReport(kind, facts);
    result = report
      ? publishReport(report, context.today ?? new Date().toISOString().slice(0, 10), context.run)
      : { warning: "upstream feedback skipped: no runtime revision" };
  } catch (error) {
    result = { warning: `upstream feedback skipped: ${brief(error)}` };
  }
  if (result.warning) stepSummary(`- ${result.warning}`);
  return result;
}

export function upstreamFeedbackEnabled(config: any): boolean {
  return config?.feedback?.reportFactoryDefects === true;
}
