/**
 * Merge the factory Changes that satisfy every predicate.
 *
 * All judgement lives in `automerge-eligibility.ts`; this file gathers facts and
 * merges. An LLM asked "may I merge this?" gives the same answer twice about
 * half the time, and merging deploys — so the decision is a tested list.
 *
 * Usage:
 *   node scripts/factory/factory-merge-run.ts             # merge what is eligible
 *   DRY_RUN=true node scripts/factory/factory-merge-run.ts # report only
 */
import { handoffOwnerMerge } from "./owner-merge.ts";
import { loadConfig } from "./config.mjs";
import { execFileSync } from "node:child_process";
import {
  BEHIND_BASE,
  type Check,
  decideFactoryMerge,
  type FactoryFacts,
  explain,
  type Verdict,
} from "./automerge-eligibility.ts";
import { latestSignedVerdict, reviewEntries, signedVerifier } from "./verdict-ledger.ts";
import { currentPatchId } from "./patch-id.ts";

const REPO = process.env.GITHUB_REPOSITORY ?? "Cabeda/Convocados";
const DRY_RUN = process.env.DRY_RUN === "true";
/** The App key the Reviewer's job signs with and the Fixer's job never sees. */
const APP_KEY = process.env.FACTORY_APP_KEY ?? "";

/** Fail closed: no key means no signature can be verified, so nothing merges. */
const verify = signedVerifier(APP_KEY);

interface RawPr {
  number: number;
  author: { login: string } | null;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  mergeable: string;
  labels: Array<{ name: string }>;
}

interface RawDetail {
  files: Array<{ path: string }>;
  comments: Array<{ body: string; createdAt?: string; author?: { login?: string } | null }>;
  reviews: Array<{ body: string; submittedAt?: string; author?: { login?: string } | null }>;
}

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function ghJson<T>(args: string[]): T {
  const out = gh(args);
  if (!out.trim()) throw new Error(`gh ${args.join(" ")} returned nothing`);
  return JSON.parse(out) as T;
}

/**
 * Commits on `base` that `head` does not have. Fail closed: a green run on a
 * stale base proved nothing about the base it will land on (#1256).
 */
function commitsBehind(base: string, head: string): number {
  const out = gh(["api", `repos/${REPO}/compare/${base}...${head}`, "--jq", ".behind_by"]);
  const n = Number.parseInt(out.trim(), 10);
  return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n;
}

function checksFor(pr: RawPr): Check[] {
  // Through the pull request, not the checks API: the App's installation does
  // not grant `checks: read`, and asking for it makes the whole token mint fail
  // with 422 — which is how the first live merge run died. `pull-requests: write`
  // already reads this field.
  const { statusCheckRollup } = ghJson<{
    statusCheckRollup: Array<{
      name?: string;
      context?: string;
      conclusion?: string | null;
      state?: string | null;
      completedAt?: string | null;
    }> | null;
  }>(["pr", "view", String(pr.number), "--repo", REPO, "--json", "statusCheckRollup"]);
  return (statusCheckRollup ?? []).map((c) => ({
    name: c.name ?? c.context ?? "check",
    // GraphQL CheckRun/StatusContext enums are uppercase; the gate consumes
    // the same lowercase conclusions as REST. Unknown values still fail shut.
    conclusion: (c.conclusion ?? c.state)?.toLowerCase() ?? null,
    completedAt: c.completedAt ?? null,
  }));
}

function factsFor(pr: RawPr): { facts: FactoryFacts; verdict: Verdict } {
  const detail = ghJson<RawDetail>([
    "pr", "view", String(pr.number), "--repo", REPO,
    "--json", "files,comments,reviews",
  ]);

  const facts: FactoryFacts = {
    number: pr.number,
    author: pr.author?.login ?? "",
    baseRefName: pr.baseRefName,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    isDraft: pr.isDraft,
    mergeable: pr.mergeable as FactoryFacts["mergeable"],
    commitsBehindBase: commitsBehind(pr.baseRefName, pr.headRefName),
    labels: pr.labels.map((l) => l.name),
    checks: checksFor(pr),
    files: detail.files.map((f) => f.path),
    // One normaliser for both surfaces. It reads `submittedAt` from reviews —
    // `createdAt` does not exist there, and mapping it produced NaN ordering.
    reviews: reviewEntries(detail),
    verify,
  };

  // Patch-id only where a signed verdict could carry over a merge-only head;
  // a failed fetch stays null and the gate falls back to exact-head.
  const latest = latestSignedVerdict(facts.reviews, { verify });
  if (latest?.patchId && !pr.headRefOid.startsWith(latest.head)) {
    facts.headPatchId = currentPatchId(REPO, pr.number);
  }

  return { facts, verdict: decideFactoryMerge(facts) };
}

function main(): number {
  if (!loadConfig().autonomy.mergeTwoWayDoors || process.env.FACTORY_PAUSED === "true") return 0;
  const open = ghJson<RawPr[]>([
    "pr", "list", "--repo", REPO, "--state", "open", "--limit", "50",
    "--json", "number,author,baseRefName,headRefName,headRefOid,isDraft,mergeable,labels",
  ]);
  const factory = open.filter((pr) => pr.headRefName.startsWith("factory/"));

  if (factory.length === 0) {
    console.log("No open factory Changes.");
    return 0;
  }

  let merged = 0;
  let checking = false;
  const stale: RawPr[] = [];
  for (const pr of factory) {
    const { facts, verdict } = factsFor(pr);
    console.log(explain(facts, verdict));
    if (!verdict.eligible) {
      try {
        if (handoffOwnerMerge(facts, gh, { owner: loadConfig().owner, repo: REPO, dryRun: DRY_RUN })) {
          console.log(`${DRY_RUN ? "would hand" : "handed"} #${pr.number} to the owner; active queue released`);
          continue;
        }
      } catch (error) {
        console.log(`owner handoff for #${pr.number} failed; a later tick will retry: ${error}`);
        continue;
      }

      const actionable = verdict.reasons.filter((reason) => !reason.includes("UNKNOWN"));
      if (actionable.length > 0 && actionable.every((reason) => reason.includes(BEHIND_BASE))) {
        stale.push(pr);
      }
      // An approved diff on current main may be receiving checks for its
      // new head. Don't warm a stale branch in parallel with that integration.
      if (actionable.some((reason) => reason.endsWith("has not completed")) &&
          actionable.every((reason) => /^required check ".+" (never ran|has not completed)$/.test(reason))) {
        checking = true;
      }
      continue;
    }

    if (DRY_RUN) {
      console.log(`would merge #${pr.number}`);
      return 0;
    }

    // `--match-head-commit` is the race guard: the decision was made about this
    // commit, and a push between the read and the merge would land untested code.
    // One rejected merge must not abort the batch — a head-of-line stall is how
    // a later eligible Change never gets merged.
    try {
      gh([
        "pr", "merge", String(pr.number), "--repo", REPO, "--merge",
        "--match-head-commit", pr.headRefOid,
        "--subject", `${pr.headRefName}: merge (two-way door, green, approved)`,
      ]);
      console.log(`merged #${pr.number}`);
      merged += 1;
      break; // Let CI, release and the next integration settle before another merge.
    } catch (error) {
      console.log(`merge of #${pr.number} was rejected: ${error}`);
    }
  }

  // Updating multiple branches would start CI for combinations likely to
  // become stale as soon as the first one lands. Leave the others untouched.
  if (merged === 0 && !checking) {
    for (const pr of stale) {
      if (DRY_RUN) {
        console.log(`would update #${pr.number} onto ${pr.baseRefName}`);
        break;
      }
      try {
        gh(["api", "--method", "PUT", `repos/${REPO}/pulls/${pr.number}/update-branch`,
          "--raw-field", `expected_head_sha=${pr.headRefOid}`]);
        console.log(`updated #${pr.number} onto ${pr.baseRefName}`);
        break;
      } catch (error) {
        console.log(`could not update #${pr.number}: ${error}`);
      }
    }
  } else if (merged === 0 && stale.length > 0) {
    console.log("Deferred stale branch updates while required integration checks run.");
  }
  console.log(merged === 0 ? "Nothing to merge." : `Merged ${merged}.`);
  return 0;
}

process.exitCode = main();
