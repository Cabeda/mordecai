/**
 * Mechanical queue hygiene, in code.
 *
 * Three states used to need a human to notice them:
 *   - a Sweeper Issue for a pull request that has since merged or closed;
 *   - a Change whose review rounds are spent, sitting exactly like work in progress;
 *   - a Change that is merely behind `main`, waiting for someone to click "update".
 *
 * Each is a deterministic rule, so it lives here and runs from the janitor.
 * Every action is independent: one failing `gh` call must not abort the pass,
 * and a failed lookup is never treated as evidence that a pull request closed.
 * `--dry-run` prints what would change and touches nothing.
 */
import { netAttempts } from "./decisions.ts";
import { loadConfig } from "./config.mjs";
import { latestSignedVerdict, reviewEntries } from "./verdict-ledger.ts";
import { execFileSync } from "node:child_process";
import { requireRepository } from "./repository.mjs";

export const NEEDS_HUMAN = "needs-human";
/** The machine marker the Sweeper writes; prose titles are kept as a fallback. */
export const SWEEPER_MARKER = /<!--\s*sweeper-pr:\s*(\d+)\s*-->/;
export const SWEEPER_TITLE = /^\[Sweeper\] PR #(\d+) stuck/;

export interface SweeperIssue {
  number: number;
  title: string;
  body?: string;
}

export type PullState = "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN";

export interface Change {
  number: number;
  reviewDecision: string;
  labels: string[];
  mergeStateStatus: string;
  headRefName: string;
  /** `factory: attempt` comments seen on the Change. */
  attempts: number;
}

/** The pull request a Sweeper Issue is about, from the marker or the old title. */
export function sweeperPr(issue: SweeperIssue): number | null {
  const marker = SWEEPER_MARKER.exec(issue.body ?? "");
  if (marker) return Number(marker[1]);
  const title = SWEEPER_TITLE.exec(issue.title);
  return title ? Number(title[1]) : null;
}

/**
 * Sweeper Issues whose pull request is resolved. `UNKNOWN` (a failed lookup) is
 * not resolution: the Issue stays open rather than losing live evidence.
 */
export function closableSweeperIssues(
  issues: SweeperIssue[],
  pulls: Array<{ number: number; state: PullState }>,
): Array<SweeperIssue & { pr: number }> {
  const byNumber = new Map(pulls.map((p) => [p.number, p.state]));
  const out: Array<SweeperIssue & { pr: number }> = [];
  for (const issue of issues) {
    const pr = sweeperPr(issue);
    if (pr === null) continue;
    const state = byNumber.get(pr) ?? "UNKNOWN";
    if (state === "MERGED" || state === "CLOSED") out.push({ ...issue, pr });
  }
  return out;
}

/** A Change the machine can no longer advance: every review round is spent. */
export function roundsSpent(change: Change, maxRounds = 3): boolean {
  return change.reviewDecision === "CHANGES_REQUESTED" && change.attempts >= maxRounds;
}

/** A Change that is only behind the base branch: GitHub can update it for us. */
export function behindBase(change: Change): boolean {
  return change.mergeStateStatus === "BEHIND" && /^(factory|opencode)\//.test(change.headRefName);
}

export interface BranchChange {
  headRefName: string;
  state: string;
  /** `gh pr list` includes fork PRs; they are not evidence about our ref. */
  isCrossRepository?: boolean;
}

/**
 * `factory/*` branches whose Change is already merged or closed. A branch with
 * an open Change, or with no Change at all, is left alone: an orphan with
 * history is evidence, not garbage. Deterministic so the old janitor prompt
 * ("delete orphaned branches") no longer needs a write-capable agent.
 *
 * Every same-repository PR on the head name must be resolved. A closed fork PR
 * with a colliding head name, or a closed PR followed by a newer open one, is
 * not a reason to delete the live branch.
 */
export function deletableFactoryBranches(branches: string[], changes: BranchChange[]): string[] {
  const byName = new Map<string, BranchChange[]>();
  for (const change of changes) {
    if (change.isCrossRepository) continue;
    const list = byName.get(change.headRefName) ?? [];
    list.push(change);
    byName.set(change.headRefName, list);
  }
  return branches.filter((name) => {
    if (!name.startsWith("factory/")) return false;
    const list = byName.get(name) ?? [];
    return list.length > 0 && list.every((change) => change.state === "MERGED" || change.state === "CLOSED");
  });
}

function main(args: string[]): number {
  const dryRun = args.includes("--dry-run");
  const repo = requireRepository();
  let changed = 0;
  let failed = 0;

  const gh = (argv: string[]): string => {
    if (dryRun) {
      console.log(`  would run: gh ${argv.join(" ")}`);
      return "";
    }
    return execFileSync("gh", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  };
  const ghJson = <T>(argv: string[]): T =>
    JSON.parse(execFileSync("gh", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })) as T;
  /** One unit of work: a failure is logged, counted, and the pass continues. */
  const attempt = (label: string, run: () => void) => {
    try {
      run();
      changed += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${label}: ${message.split("\n")[0]}`);
    }
  };

  // 1. Stale Sweeper Issues.
  type RawIssue = { number: number; title: string; body: string };
  let issues: RawIssue[] = [];
  try {
    issues = ghJson<RawIssue[]>([
      "issue", "list", "--repo", repo, "--state", "open", "--label", "factory:explored",
      "--limit", "100", "--json", "number,title,body",
    ]).filter((i) => sweeperPr(i) !== null);
  } catch (error) {
    failed += 1;
    console.error(`sweeper issues: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }

  const pulls = issues.map((i) => {
    const pr = sweeperPr(i)!;
    try {
      const state = ghJson<{ state: PullState }>(["pr", "view", String(pr), "--repo", repo, "--json", "state"]).state;
      return { number: pr, state };
    } catch {
      // Unknown, not closed: a rate limit must not close live evidence.
      return { number: pr, state: "UNKNOWN" as const };
    }
  });
  for (const issue of closableSweeperIssues(issues, pulls)) {
    attempt(`close #${issue.number}`, () => {
      console.log(`close #${issue.number}: pull request #${issue.pr} is resolved`);
      gh(["issue", "comment", String(issue.number), "--repo", repo, "--body",
        `Closing: pull request #${issue.pr} is no longer open, so this evidence is resolved.`]);
      gh(["issue", "close", String(issue.number), "--repo", repo]);
    });
  }

  // 1b. Orphaned factory branches. Deletion is a script, not an agent: the
  // agent's token no longer carries contents:write (or pull_requests:write,
  // which can also call the merge endpoint). Only a resolved Change is a
  // deletion candidate; an open or missing Change stays put.
  type Ref = { ref: string };
  type BranchState = { headRefName: string; state: string; isCrossRepository?: boolean };
  try {
    const refs = ghJson<Ref[][]>([
      "api", `repos/${repo}/git/matching-refs/heads/factory/`, "--paginate", "--slurp",
    ]).flat();
    const branches = refs.map(({ ref }) => ref.replace(/^refs\/heads\//, ""));
    // A transient listing failure must not abort the rest of the pass.
    const allChanges = ghJson<BranchState[]>([
      "pr", "list", "--repo", repo, "--state", "all", "--limit", "200",
      "--json", "headRefName,state,isCrossRepository",
    ]);
    for (const branch of deletableFactoryBranches(branches, allChanges)) {
      attempt(`delete ${branch}`, () => {
        console.log(`delete ${branch}: its Change is merged or closed`);
        gh(["api", "--method", "DELETE", `repos/${repo}/git/refs/heads/${branch}`]);
      });
    }
  } catch (error) {
    failed += 1;
    console.error(`branch cleanup: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }

  // 2. Changes whose review rounds are spent, and 3. Changes only behind base.
  type RawChange = {
    number: number; reviewDecision: string; labels: Array<{ name: string }>;
    mergeStateStatus: string; headRefName: string;
  };
  let changes: Change[] = [];
  try {
    changes = ghJson<RawChange[]>([
      "pr", "list", "--repo", repo, "--state", "open", "--limit", "100",
      "--json", "number,reviewDecision,labels,mergeStateStatus,headRefName",
    ]).map((c) => ({
    number: c.number,
    reviewDecision: c.reviewDecision,
    labels: c.labels.map((l) => l.name),
    mergeStateStatus: c.mergeStateStatus,
      headRefName: c.headRefName,
      attempts: 0,
    }));
  } catch (error) {
    failed += 1;
    console.error(`changes: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }

  for (const change of changes) {
    if (behindBase(change) && !change.labels.includes(NEEDS_HUMAN)) {
      attempt(`update #${change.number}`, () => {
        console.log(`update #${change.number}: behind the base branch`);
        gh(["pr", "update-branch", String(change.number), "--repo", repo]);
      });
    }
    if (!change.headRefName.startsWith("factory/") || change.labels.includes(NEEDS_HUMAN)) continue;
    try {
      const detail = ghJson<{ headRefOid: string; comments: Array<{ body: string; author?: { login?: string } }>; reviews: Array<{ body: string; submittedAt: string; author?: { login?: string } }> }>([
        "pr", "view", String(change.number), "--repo", repo, "--json", "headRefOid,comments,reviews",
      ]);
      change.attempts = netAttempts(detail.comments, loadConfig().owner, "factory: attempt");
      const review = latestSignedVerdict(reviewEntries(detail));
      if ((review?.head === detail.headRefOid && review.verdict === "refuse") || change.mergeStateStatus === "DIRTY") {
        change.reviewDecision = "CHANGES_REQUESTED";
      }
    } catch {
      continue;
    }
    if (!roundsSpent(change, loadConfig().limits.attemptsPerTask)) continue;
    attempt(`needs-human #${change.number}`, () => {
      console.log(`needs-human #${change.number}: ${change.attempts} review rounds spent`);
      gh(["pr", "comment", String(change.number), "--repo", repo, "--body",
        `**Needs a human.** ${change.attempts} review rounds are spent and the reviewer still refuses. The findings are in its last review; this Change no longer advances on its own.`]);
      gh(["pr", "edit", String(change.number), "--repo", repo, "--add-label", NEEDS_HUMAN]);
    });
  }

  console.log(
    dryRun
      ? `dry run: ${changed} change(s) would be made`
      : `${changed} change(s) made${failed > 0 ? `, ${failed} failed` : ""}`,
  );
  return failed > 0 ? 1 : 0;
}

if (process.argv[1]?.endsWith("housekeep.ts")) process.exitCode = main(process.argv.slice(2));
