/**
 * Prior-verdict guard for the reviewer publish step (consumer templates).
 *
 * Exit codes: 0 = a signed verdict already exists for EXPECTED_HEAD (the
 * publish step must stand down: no synthesis, no second post, no new check);
 * 1 = none found (proceed); 2 = could not determine (listing/config error —
 * callers treat this like 0: fail closed, suppress this run's publish).
 *
 * The predicate is the picker's own: latestSignedVerdict over the PR's comments,
 * author-scoped to the configured reviewer identity and HMAC-verified, so a
 * forged or quoted marker substring can never suppress a legitimate review.
 * Env: PR, EXPECTED_HEAD (optional; fetched when absent), GITHUB_REPOSITORY,
 * FACTORY_REVIEW_KEY (or APP_KEY).
 */
import { execFileSync } from "node:child_process";
import { latestSignedVerdict, reviewEntries, signedVerifier } from "./verdict-ledger.ts";

function gh(args) {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

export function priorVerdictExitCode(env = process.env) {
  const pr = env.PR;
  const repo = env.GITHUB_REPOSITORY;
  const key = env.FACTORY_REVIEW_KEY || env.APP_KEY || "";
  if (!pr || !/^[1-9]\d*$/.test(pr) || !repo || !key) return 2;
  try {
    const view = gh(["pr", "view", pr, "--repo", repo, "--json", "headRefOid,comments,reviews"]);
    const head = env.EXPECTED_HEAD || view.headRefOid;
    if (!head) return 2;
    const latest = latestSignedVerdict(reviewEntries(view), { verify: signedVerifier(key) });
    return latest && (latest.head === head || head.startsWith(latest.head)) ? 0 : 1;
  } catch {
    return 2;
  }
}

function main() {
  return priorVerdictExitCode(process.env);
}

if (process.argv[1]?.endsWith("prior-verdict.mjs")) process.exitCode = main();
