/**
 * Arm GitHub auto-merge on dependency bumps that satisfy every predicate.
 *
 * All judgement lives in `automerge-eligibility.ts`; this file only gathers
 * facts and acts. That split is deliberate — the decision is testable without a
 * network, and the I/O is thin enough to read in one sitting.
 *
 * Usage:
 *   node scripts/factory/automerge-run.ts              # arm what is eligible
 *   DRY_RUN=true node scripts/factory/automerge-run.ts  # report only
 */
import { execFileSync } from "node:child_process";
import { loadConfig } from "./config.mjs";
import { authorFacts, decideAutomerge, explain, requiredChecksFor, type Check, type GhAuthor, type PullRequestFacts } from "./automerge-eligibility.ts";
import { requireRepository } from "./repository.mjs";
import { recoveryError } from "./operations.ts";

const REPO = requireRepository();
const DRY_RUN = process.env.DRY_RUN === "true";

interface RawPr {
  number: number;
  author: GhAuthor | null;
  baseRefName: string;
  headRefName: string;
  isDraft: boolean;
  mergeable: string;
  labels: Array<{ name: string }>;
}

/**
 * Run `gh`, reporting whether it worked.
 *
 * Deliberately not a bare string getter. Swallowing the exit status let the
 * "Auto-merge armed" comment post even when arming failed — the audit record
 * claiming something the run had not achieved, which is the exact dishonesty
 * the deterministic-script argument exists to rule out.
 */
function gh(args: string[]): { ok: true; out: string } | { ok: false; out: ""; stderr: string } {
  try {
    const out = execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out };
  } catch (error) {
    const stderr = (error as { stderr?: string | Buffer })?.stderr?.toString() ?? "";
    return { ok: false, out: "", stderr };
  }
}

function ghJson<T>(args: string[]): T {
  const { ok, out } = gh(args);
  if (!ok || !out.trim()) throw new Error(`gh ${args.join(" ")} failed or returned nothing`);
  return JSON.parse(out) as T;
}

/**
 * Commits on `base` that `head` does not have.
 *
 * This is the #1256 guard. That PR's lockfile predated the sharp override; its
 * own CI was green because the branch never had the override. Merging it put
 * Dependency Audit back to red on main. A green run on a stale base proves
 * nothing about the base it will land on.
 *
 * If this cannot be determined we return MAX_SAFE_INTEGER, i.e. fail closed.
 */
function commitsBehind(base: string, head: string): number {
  const { ok, out } = gh([
    "api",
    `repos/${REPO}/compare/${base}...${head}`,
    "--jq",
    ".behind_by",
  ]);
  if (!ok) return Number.MAX_SAFE_INTEGER;
  const n = Number.parseInt(out.trim(), 10);
  return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n;
}

/**
 * The delivery module's configured required checks, read once per run. A
 * configuration that cannot be read must not crash the run with a stack trace:
 * it holds every bump, with the reason printed, and the run exits 1.
 */
function configuredRequiredChecks(): { checks: string[] } | { unreadable: string } {
  try {
    // Additive to the built-in list.
    return { checks: loadConfig().modules?.delivery?.requiredChecks ?? [] };
  } catch (error) {
    return { unreadable: `factory.yaml could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function collectFacts(pr: RawPr, requiredChecks: string[]): Promise<PullRequestFacts> {
  const runs = ghJson<{ check_runs: Array<{ name: string; conclusion: string | null }> }>([
    "api",
    `repos/${REPO}/commits/${pr.headRefName}/check-runs?per_page=100`,
  ]);

  const checks: Check[] = runs.check_runs.map((c) => ({ name: c.name, conclusion: c.conclusion }));

  return {
    number: pr.number,
    ...authorFacts(pr.author),
    baseRefName: pr.baseRefName,
    headRefName: pr.headRefName,
    isDraft: pr.isDraft,
    mergeable: pr.mergeable as PullRequestFacts["mergeable"],
    commitsBehindBase: commitsBehind(pr.baseRefName, pr.headRefName),
    labels: pr.labels.map((l) => l.name),
    checks,
    requiredChecks,
  };
}

async function arm(pr: PullRequestFacts): Promise<boolean> {
  // Arm first, and only claim it if the arm actually succeeded.
  const armed = gh(["pr", "merge", String(pr.number), "--repo", REPO, "--squash", "--auto", "--delete-branch"]);
  const failure = armed.ok ? "" : recoveryError({ message: armed.stderr.trim() || "GitHub CLI supplied no error detail." })
    .replace(/[\r\n\t]+/g, " ").replaceAll("`", "'").slice(0, 1000);
  if (failure) console.error(`  #${pr.number}: auto-merge arming failed: ${failure}`);

  const body = armed.ok
    ? [
        "Auto-merge armed by the Delivery Factory.",
        "",
        "Machine-authored dependency bump. Every required gate is green on this exact",
        "head, and the branch is level with `main`. GitHub fires the merge itself when",
        "the required checks settle.",
        "",
        "This factory can arm auto-merge but holds no merge permission, so it cannot",
        "force this merge. Branch protection still decides.",
        "",
        "**Reversal is two steps, not one.** Unsetting `FACTORY_AUTOMERGE` stops future",
        "runs but does NOT cancel what is already armed — GitHub fires armed auto-merge",
        "independently of any repository variable. To stop this one, cancel auto-merge on",
        "this PR as well. Add `factory:blocked` to park it.",
        "",
        "<details><summary>Conditions checked</summary>",
        "",
        "- author is Dependabot (`app/dependabot` in `gh`, `dependabot[bot]` in the API)",
        "- base is `main`, not a draft, no conflicts, mergeability computed",
        "- not behind `main` (a green run on a stale base proves nothing about it)",
        `- ${requiredChecksFor(pr.requiredChecks).map((c) => `\`${c}\``).join(", ")} all \`success\` on this head`,
        "- no `factory:blocked` label",
        "",
        "</details>",
      ].join("\n")
    : [
        "**GitHub rejected the auto-merge request.** A maintainer can inspect the reason and decide whether to merge.",
        "",
        `GitHub CLI response: \`${failure}\``,
      ].join("\n");

  const commented = gh(["pr", "comment", String(pr.number), "--repo", REPO, "--body", body]);
  if (!commented.ok) console.warn(`  #${pr.number}: could not post the audit comment`);
  return armed.ok;
}

async function main(): Promise<number> {
  const prs = ghJson<RawPr[]>([
    "pr",
    "list",
    "--repo",
    REPO,
    "--state",
    "open",
    "--limit",
    "50",
    "--json",
    "number,author,baseRefName,headRefName,isDraft,mergeable,labels",
  ]);

  if (prs.length === 0) {
    console.log("No open PRs.");
    return 0;
  }

  const configured = configuredRequiredChecks();
  if ("unreadable" in configured) {
    for (const raw of prs) console.log(`#${raw.number} (${raw.headRefName}) — not eligible: ${configured.unreadable} (held)`);
    console.error(configured.unreadable);
    // Exit 1 on purpose: a red run is the signal that no bump is being armed because the owner's
    // configuration is broken. A green run that quietly held everything would hide it.
    return 1;
  }

  let armed = 0;
  let failed = 0;
  for (const raw of prs) {
    const facts = await collectFacts(raw, configured.checks);
    const verdict = decideAutomerge(facts);
    console.log(explain(facts, verdict));

    if (!verdict.eligible) continue;
    if (DRY_RUN) {
      console.log(`  dry run: would arm auto-merge on #${facts.number}`);
      continue;
    }
    // Count only arms that actually happened. A failed arm is reported, not
    // tallied, so the summary cannot overstate what the run did.
    if (await arm(facts)) armed += 1;
    else failed += 1;
  }

  console.log(DRY_RUN ? "Dry run: nothing armed." : `Armed auto-merge on ${armed} PR(s).`);
  return failed ? 1 : 0;
}

process.exitCode = await main();
