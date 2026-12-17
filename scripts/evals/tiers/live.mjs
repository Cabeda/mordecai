/**
 * E4 live: the real journey on a scratch repository. Runs only when the
 * environment names one (MORDECAI_EVAL_GITHUB_REPO + MORDECAI_EVAL_GITHUB_TOKEN,
 * MORDECAI_EVAL_GITLAB_PROJECT + MORDECAI_EVAL_GITLAB_TOKEN); otherwise every
 * scenario is unsupported("no live environment"). Tests never reach this
 * tier's network code: they pass an empty environment or injected `deps`.
 *
 * GitHub, review-human-pr: create a branch and one file through the REST API
 * (no local clone, so no credential ever sits in a remote URL), open a pull
 * request, poll for the signed verdict comment and the "Factory Review" check
 * on the head, record latency and run links, then close the pull request and
 * delete the branch whatever happened.
 *
 * Variables (all optional): MORDECAI_EVAL_TIMEOUT_MS (default: the scenario's
 * `expect.within`), MORDECAI_EVAL_POLL_MS (default 15000),
 * MORDECAI_EVAL_REVIEW_KEY (verifies the HMAC when set; otherwise only the
 * marker format is checked and the gap is reported), MORDECAI_EVAL_REVIEWER_LOGIN.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signedVerifier } from "../../factory/verdict-ledger.ts";
import { EVALS_DIR, cleanEnv, fail, failedResult, pass, run, settle, unsupported, unsupportedResult } from "../lib.mjs";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REVIEWED = /<!-- factory:reviewed:([0-9a-f]{7,40}):(?:([0-9a-f]{40}):)?([0-9a-f]{64}) -->/g;
const VERDICT = /<!-- factory:verdict:(approve|refuse) -->/g;
const CHECK_NAME = "Factory Review";

export function liveEnvironment(env, forge) {
  if (forge === "github") {
    const repo = env.MORDECAI_EVAL_GITHUB_REPO;
    const token = env.MORDECAI_EVAL_GITHUB_TOKEN;
    return repo && token ? { repo, token } : null;
  }
  const project = env.MORDECAI_EVAL_GITLAB_PROJECT;
  const token = env.MORDECAI_EVAL_GITLAB_TOKEN;
  return project && token ? { project, token } : null;
}

export function parseDuration(text, fallbackMs) {
  const match = /^(\d+)\s*(ms|s|m|h)?$/.exec(String(text ?? "").trim());
  if (!match) return fallbackMs;
  return Number(match[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] ?? "ms"];
}

/** `gh` over spawnSync with argument arrays; the token reaches it only through GH_TOKEN. */
export function createGh(token) {
  return (args, { input } = {}) => {
    const result = run("gh", args, { input, env: cleanEnv({ GH_TOKEN: token, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }), timeout: 120_000 });
    if (result.error || result.status !== 0) {
      const detail = `${result.stderr} ${result.error?.message ?? ""}`.replaceAll(token, "***").trim().slice(0, 300);
      throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${detail}`);
    }
    return result.stdout;
  };
}

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The newest signed review for `head` in a pull request's comments, or null. */
export function findSignedReview(comments, head) {
  for (const comment of [...comments].reverse()) {
    const body = comment.body ?? "";
    const reviewed = [...body.matchAll(REVIEWED)].at(-1);
    const verdict = [...body.matchAll(VERDICT)].at(-1);
    if (reviewed && verdict && head.startsWith(reviewed[1])) {
      return { comment, head: reviewed[1], patchId: reviewed[2] ?? null, signature: reviewed[3], verdict: verdict[1] };
    }
  }
  return null;
}

async function reviewHumanPrLive({ scenario, env, deps }) {
  const { repo, token } = liveEnvironment(env, "github");
  const checks = [];
  if (!REPO.test(repo)) return { checks: [fail("environment", `MORDECAI_EVAL_GITHUB_REPO must look like owner/name, got ${JSON.stringify(repo)}`)] };
  const gh = deps.gh ?? createGh(token);
  const sleep = deps.sleep ?? sleepFor;
  const now = deps.now ?? Date.now;
  const given = scenario.given ?? {};
  const timeoutMs = parseDuration(env.MORDECAI_EVAL_TIMEOUT_MS, parseDuration(scenario.expect?.within, 15 * 60_000));
  const pollMs = parseDuration(env.MORDECAI_EVAL_POLL_MS, 15_000);
  const json = (args) => JSON.parse(gh(args));
  const extra = { links: {} };

  const branch = `${given.branchPrefix ?? "eval/review"}-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let number = null;
  let branchCreated = false;
  try {
    const base = gh(["api", `repos/${repo}`, "--jq", ".default_branch"]).trim();
    const baseSha = gh(["api", `repos/${repo}/git/ref/heads/${base}`, "--jq", ".object.sha"]).trim();
    gh(["api", "--method", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${baseSha}`]);
    branchCreated = true;
    const content = Buffer.from(readFileSync(join(EVALS_DIR, given.file))).toString("base64");
    const put = json(["api", "--method", "PUT", `repos/${repo}/contents/${given.target}`, "-f", `message=${given.title}`, "-f", `content=${content}`, "-f", `branch=${branch}`]);
    const head = put.commit?.sha;
    if (!/^[0-9a-f]{40}$/.test(head ?? "")) throw new Error("the contents API did not return a commit SHA");
    checks.push(pass("push", `branch ${branch} at ${head.slice(0, 7)}`));

    const url = gh(["pr", "create", "--repo", repo, "--head", branch, "--base", base, "--title", given.title, "--body", "Opened by the Mordecai live eval. It is closed automatically."]).trim().split("\n").at(-1);
    number = Number(/\/pull\/(\d+)$/.exec(url)?.[1]);
    if (!Number.isInteger(number)) throw new Error(`could not read a pull request number from ${JSON.stringify(url)}`);
    extra.links.pullRequest = url;
    const openedAt = now();

    let review = null;
    let check = null;
    while (now() - openedAt <= timeoutMs) {
      const view = json(["pr", "view", String(number), "--repo", repo, "--json", "headRefOid,comments"]);
      if (view.headRefOid !== head) throw new Error(`the head moved from ${head} to ${view.headRefOid} during the eval`);
      review = findSignedReview(view.comments ?? [], head);
      const runs = json(["api", `repos/${repo}/commits/${head}/check-runs`, "--jq", ".check_runs"]);
      check = runs.find((run) => run.name === CHECK_NAME && run.status === "completed") ?? null;
      if (review && check) break;
      await sleep(pollMs);
    }
    extra.head = head;
    extra.pullRequest = number;
    extra.latencyMs = now() - openedAt;
    if (!review || !check) {
      checks.push(fail("within", `after ${Math.round(timeoutMs / 1000)}s: signed verdict comment ${review ? "found" : "missing"}, "${CHECK_NAME}" check ${check ? "found" : "missing"} on ${head}`));
      return { checks, extra };
    }
    checks.push(pass("within", `signed verdict and check after ${Math.round(extra.latencyMs / 1000)}s`));
    extra.links.check = check.html_url ?? check.details_url ?? null;
    extra.links.run = check.details_url ?? null;
    extra.verdict = review.verdict;

    const wanted = review.verdict === "approve" ? "success" : "failure";
    checks.push(check.conclusion === wanted ? pass("check", `${CHECK_NAME} ${check.conclusion} on ${head.slice(0, 7)}, matching the ${review.verdict} verdict`) : fail("check", `${CHECK_NAME} is ${check.conclusion} but the verdict is ${review.verdict}`));
    const reviewer = env.MORDECAI_EVAL_REVIEWER_LOGIN;
    const author = review.comment.author?.login ?? "";
    checks.push(
      reviewer === undefined || author.replace(/^app\//, "").replace(/\[bot\]$/, "") === reviewer.replace(/\[bot\]$/, "")
        ? pass("author", reviewer === undefined ? `review by ${author}` : `review by the configured reviewer ${reviewer}`)
        : fail("author", `review written by ${author}, expected ${reviewer}`),
    );
    if (env.MORDECAI_EVAL_REVIEW_KEY) {
      checks.push(
        signedVerifier(env.MORDECAI_EVAL_REVIEW_KEY)(review.head, review.verdict, review.signature, review.patchId)
          ? pass("signature", "the HMAC verifies")
          : fail("signature", "the signature does not verify against MORDECAI_EVAL_REVIEW_KEY"),
      );
    } else {
      checks.push(unsupported("signature", "MORDECAI_EVAL_REVIEW_KEY not set; only the marker format was checked"));
    }
    const expected = scenario.expect?.verdict;
    if (expected) extra.verdictMatchesExpected = expected === review.verdict;
    return { checks, extra };
  } catch (error) {
    checks.push(fail("flow", error instanceof Error ? error.message : String(error)));
    return { checks, extra };
  } finally {
    try {
      if (number !== null) gh(["pr", "close", String(number), "--repo", repo, "--delete-branch"]);
      else if (branchCreated) gh(["api", "--method", "DELETE", `repos/${repo}/git/refs/heads/${branch}`]);
      if (number !== null || branchCreated) checks.push(pass("cleanup", "pull request closed and branch deleted"));
    } catch (error) {
      checks.push(fail("cleanup", `left ${branch}${number === null ? "" : ` and #${number}`} behind: ${error.message}`));
    }
  }
}

const FLOWS = { github: { "review-human-pr": reviewHumanPrLive } };

export async function runLive({ scenario, forge, env = {}, deps = {} }) {
  const startedAt = Date.now();
  const base = { scenario: scenario.id, forge, tier: "live" };
  const needs = forge === "github"
    ? "MORDECAI_EVAL_GITHUB_REPO and MORDECAI_EVAL_GITHUB_TOKEN"
    : "MORDECAI_EVAL_GITLAB_PROJECT and MORDECAI_EVAL_GITLAB_TOKEN";
  if (!liveEnvironment(env, forge)) return unsupportedResult({ ...base, reason: `no live environment: set ${needs}` });
  const declared = scenario.unsupported?.live?.[forge];
  if (declared) return unsupportedResult({ ...base, reason: declared });
  const flow = FLOWS[forge]?.[scenario.live];
  if (!flow) return unsupportedResult({ ...base, reason: `no ${forge} live flow for "${scenario.live}" yet` });
  try {
    const { checks, extra } = await flow({ scenario, env, deps });
    return settle({ ...base, checks, startedAt, extra });
  } catch (error) {
    return failedResult({ ...base, error });
  }
}
