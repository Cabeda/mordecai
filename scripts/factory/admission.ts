/**
 * Admission control for the factory queue.
 *
 * The trigger is the label, so labelling ten issues used to start ten agent runs
 * at once and starve the runners. This decides, from what a restarted process
 * can read, whether *this* issue is the one that should run now:
 *
 *   - its FIFO rank among ready issues is below the free slots
 *     (cap minus actionable Changes), so the oldest go first with no starvation
 *     and up to the cap may run at once, and
 *   - it does not already have an open Change.
 *
 * "Actionable" excludes drafts and Changes waiting on a human, so a queue of
 * things the human has not looked at cannot stop the factory from working.
 *
 * Usage: node scripts/factory/admission.ts --issue <n> [--max <n>] [--force]
 * Prints `run` or `skip: <reason>`; with GITHUB_OUTPUT set, writes `run=` too.
 * Exit 0 either way: a skip is a decision, not a failure.
 */
import { loadConfig } from "./config.mjs";
import { issueHasOwnerOffer } from "./issue-authority.ts";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export interface IssueRef {
  number: number;
  createdAt: string;
  labels: string[];
}

export interface OpenChange {
  number: number;
  headRefName: string;
  labels: string[];
  isDraft: boolean;
  updatedAt: string;
}

export interface AdmissionInput {
  candidate: number;
  issues: IssueRef[];
  openChanges: OpenChange[];
  maxInFlight: number;
  /**
   * A Change counts against the cap only while it is being worked: one that has
   * sat untouched for longer is stuck, running nothing, and must not block new
   * work — otherwise a queue of stuck Changes deadlocks the factory.
   */
  activeHours: number;
  now: string;
  /** Label names from the repo's own vocabulary; the defaults are this repo's. */
  waitingOnHuman?: string[];
  /** Manual dispatch: keep the cap, skip the FIFO rule. */
  force?: boolean;
}

export type Admission = { run: boolean; reason: string };

/** Labels that mean "a human owes this a decision", not "the machine must work". */
export const DEFAULT_WAITING_ON_HUMAN = ["needs-human", "factory:blocked"];
export const DEFAULT_READY_LABEL = "ready-for-agent";

const AGENT_BRANCH = /^(factory|opencode)\//;

export function isActionable(
  change: OpenChange,
  now: string,
  activeHours: number,
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
): boolean {
  if (change.isDraft) return false;
  if (!AGENT_BRANCH.test(change.headRefName)) return false;
  if (change.labels.some((label) => waitingOnHuman.includes(label))) return false;
  const age = Date.parse(now) - Date.parse(change.updatedAt);
  return Number.isFinite(age) && age <= activeHours * 3_600_000;
}

/** The open Change an issue already has, if any: `factory/<issue>-<slug>`. */
export function changeForIssue(issue: number, changes: OpenChange[]): OpenChange | undefined {
  const prefix = `factory/${issue}-`;
  return changes.find((c) => c.headRefName.startsWith(prefix));
}

/**
 * The oldest Issue admission would consider: not waiting on a human, and not
 * already carrying a Change. The dispatcher and the admission check must share
 * this predicate, or the heartbeat offers an Issue admission then refuses and
 * the one admission calls "next" is never dispatched.
 */
/** Ready issues oldest-first: not waiting on a human, no open Change yet. */
export function readyIssues(
  issues: IssueRef[],
  openChanges: OpenChange[],
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
): IssueRef[] {
  const waiting = new Set(waitingOnHuman);
  return issues
    .filter((i) => !i.labels.some((l) => waiting.has(l)))
    .filter((i) => !changeForIssue(i.number, openChanges))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number);
}

export function nextReadyIssue(
  issues: IssueRef[],
  openChanges: OpenChange[],
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
): IssueRef | null {
  return readyIssues(issues, openChanges, waitingOnHuman)[0] ?? null;
}

export function actionableCount(
  openChanges: OpenChange[],
  now: string,
  activeHours: number,
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
): number {
  return openChanges.filter((c) => isActionable(c, now, activeHours, waitingOnHuman)).length;
}

/**
 * The issues admissible right now: the oldest `slots` ready issues, where a
 * slot is cap minus actionable Changes. Rank is the reservation: issues still
 * implementing (no Change yet) hold their rank, so a simultaneous batch
 * admits exactly the first `slots` of them and refuses the rest.
 * shortcut: in-progress runs without a Change are not counted beyond rank;
 * a heartbeat re-offer queues behind the per-Issue lock and then skips at
 * admission ("already has Change"). Upgrade when runs carry a durable lease.
 */
export function pickReadyIssues(input: {
  issues: IssueRef[];
  openChanges: OpenChange[];
  maxInFlight: number;
  activeHours: number;
  now: string;
  waitingOnHuman?: string[];
}): IssueRef[] {
  const slots = input.maxInFlight - actionableCount(input.openChanges, input.now, input.activeHours, input.waitingOnHuman);
  return slots <= 0 ? [] : readyIssues(input.issues, input.openChanges, input.waitingOnHuman).slice(0, slots);
}

export function decideAdmission(input: AdmissionInput): Admission {
  if (!input.issues.some((issue) => issue.number === input.candidate &&
      !issue.labels.some((label) => (input.waitingOnHuman ?? DEFAULT_WAITING_ON_HUMAN).includes(label)))) {
    return { run: false, reason: "issue is closed, unoffered or waiting on a human" };
  }
  const already = changeForIssue(input.candidate, input.openChanges);
  if (already) return { run: false, reason: `already has Change #${already.number}` };

  const waiting = input.waitingOnHuman ?? DEFAULT_WAITING_ON_HUMAN;
  const candidate = input.issues.find((issue) => issue.number === input.candidate);
  if (!candidate) return { run: false, reason: "no ready issue matches this offer" };
  if (candidate.labels.some((label) => waiting.includes(label))) {
    return { run: false, reason: "issue is waiting on a human" };
  }

  const inFlight = actionableCount(input.openChanges, input.now, input.activeHours, input.waitingOnHuman);
  const capReason = `${inFlight} actionable Change(s) open (cap ${input.maxInFlight})`;
  if (!input.force) {
    if (inFlight >= input.maxInFlight) return { run: false, reason: capReason };
    const ready = readyIssues(input.issues, input.openChanges, input.waitingOnHuman);
    const rank = ready.findIndex((issue) => issue.number === input.candidate);
    if (rank < 0) return { run: false, reason: "no ready issue" };
    const slots = input.maxInFlight - inFlight;
    if (rank >= slots) {
      return { run: false, reason: `older issue #${ready[0].number} goes first (rank ${rank + 1}, ${slots} free slot(s))` };
    }
  } else if (inFlight >= input.maxInFlight) {
    return { run: false, reason: capReason };
  }
  return { run: true, reason: input.force ? "ready issue, under the cap" : "ready issue within the free slots, under the cap" };
}

function gh<T>(args: string[]): T {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })) as T;
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function fetchQueue(readyLabel: string): { issues: IssueRef[]; openChanges: OpenChange[] } {
  type RawIssue = Omit<IssueRef, "labels"> & { labels: Array<{ name: string }> };
  type RawChange = Omit<OpenChange, "labels"> & { labels: Array<{ name: string }> };
  const issues = gh<RawIssue[]>([
    "issue", "list", "--state", "open", "--label", readyLabel,
    "--limit", "100", "--json", "number,createdAt,labels",
  ]).map((i) => ({ ...i, labels: i.labels.map((l) => l.name) }));
  const openChanges = gh<RawChange[]>([
    "pr", "list", "--state", "open", "--limit", "100", "--json", "number,headRefName,labels,isDraft,updatedAt",
  ]).map((p) => ({ ...p, labels: p.labels.map((l) => l.name) }));
  return { issues, openChanges };
}

function main(args: string[]): number {
  const positive = (value: string | undefined, fallback: number) =>
    value && Number(value) > 0 ? Number(value) : fallback;
  const maxInFlight = positive(flag(args, "--max") ?? process.env.FACTORY_MAX_IN_FLIGHT, loadConfig().limits.concurrentChanges);
  const activeHours = positive(flag(args, "--active-hours") ?? process.env.FACTORY_ACTIVE_HOURS, 2);
  const readyLabel = process.env.FACTORY_READY_LABEL || DEFAULT_READY_LABEL;
  const blockedLabel = process.env.FACTORY_BLOCKED_LABEL || "factory:blocked";
  const waitingOnHuman = ["needs-human", "ready-for-human", "wayfinder:grilling", blockedLabel];
  const queue = fetchQueue(readyLabel);
  const { openChanges } = queue;
  const repo = process.env.GITHUB_REPOSITORY;
  const pilot = process.env.FACTORY_PILOT_ISSUE;
  const owner = loadConfig().owner;
  const issues = queue.issues.filter((issue) =>
    (!pilot || String(issue.number) === pilot) &&
    (process.env.FACTORY_OWNER_OFFERS_ONLY !== "true" || (repo && issueHasOwnerOffer(repo, String(issue.number), owner))));

  // The dispatcher asks "which Issue next?"; it must get the same answer the
  // admission check will accept, or the heartbeat offers one it then refuses.
  if (args.includes("--pick")) {
    const picked = pickReadyIssues({
      issues, openChanges, maxInFlight, activeHours, waitingOnHuman,
      now: new Date().toISOString(),
    });
    console.log(picked.map((issue) => String(issue.number)).join("\n"));
    return 0;
  }

  const issue = Number(flag(args, "--issue") ?? process.env.ISSUE_NUMBER ?? "");
  if (!Number.isInteger(issue) || issue <= 0) {
    console.error("admission: --issue <number> is required (or --pick)");
    return 64;
  }

  const decision = decideAdmission({
    candidate: issue,
    issues,
    openChanges,
    maxInFlight,
    activeHours,
    waitingOnHuman,
    now: new Date().toISOString(),
    force: args.includes("--force"),
  });

  console.log(decision.run ? "run" : `skip: ${decision.reason}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `run=${decision.run}\nreason=${decision.reason}\n`);
  }
  return 0;
}

if (process.argv[1]?.endsWith("admission.ts")) process.exitCode = main(process.argv.slice(2));
