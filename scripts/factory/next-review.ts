/** Select a same-repository pull request that still needs a current-head review. */
import { appendFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type ReviewEntry,
  reviewEntries,
  reviewedAt,
  type SignatureCheck,
  signedVerifier,
} from "./automerge-eligibility.ts";

/** Only a marker the Reviewer's job could sign counts, even for picking. */
const verify: SignatureCheck = (head, verdict, signature) =>
  signedVerifier(process.env.FACTORY_APP_KEY ?? "")(head, verdict, signature);

export interface ReviewCandidate {
  number: number;
  headRefName: string;
  headRefOid: string;
  /** Comments and formal reviews, already normalised by `reviewEntries`. */
  entries: ReviewEntry[];
  isDraft?: boolean;
  isCrossRepository?: boolean;
  hasPublishedCheck?: boolean;
}

/**
 * Only a review by the factory App that names this exact head counts. Formal
 * reviews and issue comments both count — the Reviewer posts either way.
 */
export function needsReview(pr: ReviewCandidate): boolean {
  return pr.hasPublishedCheck === false || !reviewedAt(pr.entries ?? [], pr.headRefOid, verify);
}

export function pickReview(candidates: ReviewCandidate[]): ReviewCandidate | null {
  const next = candidates
    // The scheduled reviewer only accepts heads from this repository. Require
    // explicit metadata so an unknown or fork head cannot monopolise the queue.
    .filter((pr) => !pr.isDraft && pr.isCrossRepository === false)
    .filter(needsReview)
    .sort((a, b) => a.number - b.number)[0];
  return next ?? null;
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
    const file = process.env.GITHUB_OUTPUT;
    if (file) appendFileSync(file, `pr=${next?.number ?? ""}\n`);
    else console.log(next?.number ?? "");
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

  const next = pickReview(prs.flatMap(nextCandidate));
  const file = process.env.GITHUB_OUTPUT;
  if (file) {
    appendFileSync(file, `pr=${next?.number ?? ""}\n`);
  } else {
    console.log(next?.number ?? "");
  }
  return 0;
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
