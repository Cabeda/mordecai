/** Select same-repository pull requests that still need a current-head review. */
import { appendFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  latestReview,
  type ReviewEntry,
  reviewEntries,
  reviewedAt,
  type SignatureCheck,
  signedVerifier,
} from "./automerge-eligibility.ts";
import { loadConfig } from "./config.mjs";
import { currentPatchId } from "./patch-id.ts";

/** Only a marker the Reviewer's job could sign counts, even for picking. */
const verify: SignatureCheck = (head, verdict, signature, patchId) =>
  signedVerifier(process.env.FACTORY_APP_KEY ?? "")(head, verdict, signature, patchId);

export interface ReviewCandidate {
  number: number;
  headRefName: string;
  headRefOid: string;
  /** Comments and formal reviews, already normalised by `reviewEntries`. */
  entries: ReviewEntry[];
  isDraft?: boolean;
  isCrossRepository?: boolean;
  hasPublishedCheck?: boolean;
  /** Stable patch-id of the current diff; enables verdict carry-over. */
  headPatchId?: string | null;
}

/**
 * Only a review by the factory App that names this exact head (or signed this
 * same diff on an earlier head) counts. Formal reviews and issue comments
 * both count — the Reviewer posts either way.
 */
export function needsReview(pr: ReviewCandidate): boolean {
  return pr.hasPublishedCheck === false
    || !reviewedAt(pr.entries ?? [], pr.headRefOid, verify, pr.headPatchId);
}

export function pickReviews(candidates: ReviewCandidate[], cap = 3): ReviewCandidate[] {
  const limit = Number.isInteger(cap) && cap > 0 ? cap : 3;
  return candidates
    // The scheduled reviewer only accepts heads from this repository. Require
    // explicit metadata so an unknown or fork head cannot monopolise the queue.
    .filter((pr) => !pr.isDraft && pr.isCrossRepository === false)
    .filter(needsReview)
    .sort((a, b) => a.number - b.number)
    .slice(0, limit);
}

export function pickReview(candidates: ReviewCandidate[]): ReviewCandidate | null {
  return pickReviews(candidates, 1)[0] ?? null;
}

/** How many reviews one run fans out to: `limits.concurrentReviews`, clamped. */
export function reviewCap(): number {
  const configured = Number(loadConfig().limits?.concurrentReviews ?? 3);
  if (!Number.isInteger(configured) || configured < 1) return 3;
  return Math.min(configured, 10);
}

function gh<T>(args: string[]): T {
  return JSON.parse(
    execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  ) as T;
}

function main(): number {
  const repo = process.env.GITHUB_REPOSITORY ?? "Cabeda/Convocados";
  const pilot = process.env.FACTORY_PILOT_ISSUE;
  const appId = Number(process.env.FACTORY_REVIEW_APP_ID ?? 0);
  const nextCandidate = (pr: ReviewCandidate): ReviewCandidate[] => {
    if (pilot && !pr.headRefName.startsWith(`factory/${pilot}-`)) return [];
    // Patch-id fetch only where carry-over can matter: a signed review exists
    // for a different head. Everywhere else the exact-head predicate decides.
    const latest = latestReview(pr.entries ?? [], verify);
    if (latest?.patchId && !pr.headRefOid.startsWith(latest.head)) {
      pr = { ...pr, headPatchId: currentPatchId(repo, pr.number) };
    }
    if (!appId || pr.isDraft || pr.isCrossRepository !== false) return [pr];
    const checks = gh<{ check_runs: Array<{ app: { id: number }; status: string; output?: { title?: string } }> }>([
      "api", `repos/${repo}/commits/${pr.headRefOid}/check-runs?check_name=Factory%20Review&filter=all`,
    ]).check_runs;
    const completed = checks.filter((check) => check.app?.id === appId && check.status === "completed");
    if (!process.argv.includes("--only") && completed.filter((check) => check.output?.title === "Incomplete review").length >= 2) {
      return [];
    }
    return [{ ...pr, hasPublishedCheck: completed.some((check) => check.output?.title !== "Incomplete review") }];
  };
  // `--only <n>`: the dispatch/event pickers used to take their number on
  // faith, so a push, its relay dispatch, and the schedule could each review
  // the same head and post the same verdict two or three times (#2275 got
  // four). Asked about one Change, answer with the same predicate.
  const onlyAt = process.argv.indexOf("--only");
  if (onlyAt >= 0) {
    const only = Number(process.argv[onlyAt + 1]);
    if (!Number.isSafeInteger(only) || only < 1) throw new Error("--only needs a positive PR number");
    const pr = gh<{ number: number; headRefName: string; headRefOid: string; comments: unknown[]; reviews: unknown[]; isDraft: boolean; isCrossRepository: boolean }>([
      "pr", "view", String(only), "--repo", repo,
      "--json", "number,headRefName,headRefOid,comments,reviews,isDraft,isCrossRepository",
    ]);
    const next = pickReview(nextCandidate({
      number: pr.number, isDraft: pr.isDraft, isCrossRepository: pr.isCrossRepository,
      headRefName: pr.headRefName, headRefOid: pr.headRefOid, entries: reviewEntries(pr as never),
    }));
    emit(next ? [next.number] : []);
    return 0;
  }
  const raw = gh<
    Array<{ number: number; headRefName: string; headRefOid: string; comments: unknown[]; reviews: unknown[]; isDraft: boolean; isCrossRepository: boolean }>
  >([
    "pr", "list", "--repo", repo, "--state", "open", "--limit", "100",
    "--json", "number,headRefName,headRefOid,comments,reviews,isDraft,isCrossRepository",
  ]);
  const prs: ReviewCandidate[] = raw.map((pr) => ({
    number: pr.number,
    isDraft: pr.isDraft,
    isCrossRepository: pr.isCrossRepository,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    entries: reviewEntries(pr as never),
  }));

  emit(pickReviews(prs.flatMap(nextCandidate), reviewCap()).map((pr) => pr.number));
  return 0;
}

/**
 * `pr` stays the legacy first pick (single-PR callers); `prs` is the fan-out
 * list the reviewer workflow matrices over. Stdout prints the JSON list.
 */
function emit(numbers: number[]): void {
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `pr=${numbers[0] ?? ""}\nprs=${JSON.stringify(numbers)}\n`);
  else console.log(JSON.stringify(numbers));
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
