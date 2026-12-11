/**
 * Prior-verdict guard for the reviewer publish step (consumer templates).
 *
 * Exit codes: 0 = a signed verdict already exists for EXPECTED_HEAD (the
 * publish step must stand down: no synthesis, no second post); 1 = none found
 * (proceed); 2 = could not determine (listing/config error — callers treat
 * this as fail-closed and suppress this run's publish).
 *
 * The predicate is the picker's own: latestSignedVerdict over the PR's
 * comments, author-scoped to the configured reviewer identity and
 * HMAC-verified, so a forged or quoted marker substring can never suppress a
 * legitimate review. Comments and reviews are fetched PAGINATED through the
 * REST API: `gh pr view` returns only the first 100 of each, and a long
 * factory thread would otherwise hide the verdict this guard exists to find.
 *
 * Env: PR, EXPECTED_HEAD (optional; fetched when absent), GITHUB_REPOSITORY,
 * FACTORY_REVIEW_KEY (or APP_KEY).
 */
import { execFileSync } from "node:child_process";
import { latestSignedVerdict, signedVerifier } from "./verdict-ledger.ts";

function ghJson(args) {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

/** Every comment and review on the PR, normalised and time-ordered. */
export function fetchReviewEntries(repo, pr) {
  // --slurp: gh prints one JSON document PER PAGE, so a multi-page thread is
  // `[...]\n[...]` and a bare JSON.parse would throw (fail-closed to
  // "indeterminate", i.e. the guard stops publishing on ordinary threads).
  const comments = ghJson([
    "api", "--paginate", "--slurp", `repos/${repo}/issues/${pr}/comments?per_page=100`,
  ]).flat().map((c) => ({
    author: c.user?.login ?? "",
    body: c.body ?? "",
    createdAt: c.created_at ?? "",
  }));
  const reviews = ghJson([
    "api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/reviews?per_page=100`,
  ]).flat().map((r) => ({
    author: r.user?.login ?? "",
    body: r.body ?? "",
    // Pending reviews have no submitted_at: order them first, never NaN.
    createdAt: r.submitted_at ?? "",
  }));
  return [...comments, ...reviews].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * @returns {{ code: 0 | 1 | 2, head: string | null, verdict: "approve" | "refuse" | null }}
 *   code 0 = a signed verdict covers the head (head + verdict are set),
 *   1 = none, 2 = indeterminate.
 */
export function priorVerdictResult(env = process.env) {
  const pr = env.PR;
  const repo = env.GITHUB_REPOSITORY;
  const key = env.FACTORY_REVIEW_KEY || env.APP_KEY || "";
  if (!pr || !/^[1-9]\d*$/.test(pr) || !repo || !key) return { code: 2, head: null, verdict: null };
  try {
    const entries = fetchReviewEntries(repo, pr);
    const head = env.EXPECTED_HEAD || ghJson(["pr", "view", pr, "--repo", repo, "--json", "headRefOid"]).headRefOid;
    if (!head) return { code: 2, head: null, verdict: null };
    const latest = latestSignedVerdict(entries, { verify: signedVerifier(key) });
    if (!latest || !(latest.head === head || head.startsWith(latest.head))) {
      return { code: 1, head: null, verdict: null };
    }
    return { code: 0, head: latest.head, verdict: latest.verdict };
  } catch {
    return { code: 2, head: null, verdict: null };
  }
}

export function priorVerdictExitCode(env = process.env) {
  return priorVerdictResult(env).code;
}

function main() {
  return priorVerdictExitCode(process.env);
}

if (process.argv[1]?.endsWith("prior-verdict.mjs")) process.exitCode = main();
