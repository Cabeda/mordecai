/**
 * `mordecai try`: see Mordecai work on your repository, right after the
 * adoption pull request from `mordecai init` is merged.
 *
 *   mordecai try [--module pullRequestReview|dailyReview|delivery] [--repo OWNER/REPO]
 *                [--pr N] [--issue N] [--setup-run ID] [--yes]
 *
 * Refuses until the generated workflow is on the default branch. Asks before
 * it sets FACTORY_PAUSED=false (or takes --yes). Then, per module:
 *   pullRequestReview  dispatch a review of one open pull request and link the run
 *   dailyReview        dispatch the daily review in preview mode (no GitHub writes)
 *   delivery           pick one issue and run the existing pilot activation
 *
 * `io` replaces output, prompts, sleeping, the clock (`now`) and the activation flow for tests;
 * `gh` itself is stubbed through PATH.
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { readyLabel } from "../config.mjs";
import { parseSimpleYaml } from "../factory-yaml.mjs";
import { normalizeConfig } from "../modules.mjs";
import * as enrollment from "../onboarding/enrollment.mjs";
import { GITHUB_WORKFLOW_PATH } from "../sync/generate.mjs";
import { pinnedRelease } from "./explain.mjs";
import { parseErrorMessage } from "./flags.mjs";
import { ADOPTION_BRANCH, DetectionError, INIT_MODULES, ValueError, detectRepository } from "./init.mjs";

const WORKFLOW_FILE = GITHUB_WORKFLOW_PATH.split("/").at(-1);
/** Where the runs of the generated workflow are listed, for a dispatch whose run could not be found. */
const workflowUrl = (repo) => `https://github.com/${repo}/actions/workflows/${WORKFLOW_FILE}`;
const JOBS = { pullRequestReview: "pull-request-review", dailyReview: "daily-review" };

const USAGE = `Usage: mordecai try [options]

  --module NAME      pullRequestReview, dailyReview or delivery (default: the first enabled)
  --repo OWNER/REPO  default: the repository \`gh repo view\` reports
  --pr N             pullRequestReview: the open pull request to review
  --issue N          delivery: the pilot issue (an open issue without the ready label)
  --setup-run ID     delivery: the successful factory setup run (see \`mordecai setup\`)
  --yes              do not ask before setting FACTORY_PAUSED=false
`;

class UsageError extends Error {}

const TRY_OPTIONS = {
  module: { type: "string" }, repo: { type: "string" }, pr: { type: "string" }, issue: { type: "string" },
  "setup-run": { type: "string" }, yes: { type: "boolean" }, help: { type: "boolean" },
};

export function parseTryArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: false, options: TRY_OPTIONS });
  } catch (error) {
    throw new UsageError(parseErrorMessage(error, Object.keys(TRY_OPTIONS).map((name) => `--${name}`)));
  }
  const v = parsed.values;
  const options = { module: v.module, repo: v.repo, pr: v.pr, issue: v.issue, setupRun: v["setup-run"], yes: v.yes === true, help: v.help === true };
  if (options.module !== undefined && !INIT_MODULES.includes(options.module)) {
    throw new ValueError(`Unknown module "${options.module}" (want ${INIT_MODULES.join(", ")})`);
  }
  if (options.repo !== undefined && !/^[\w-]+\/[\w.-]+$/.test(options.repo)) throw new ValueError("Specify the repository as OWNER/REPO");
  for (const name of ["pr", "issue", "setupRun"]) {
    if (options[name] !== undefined && !/^[1-9]\d*$/.test(options[name])) throw new ValueError(`--${name === "setupRun" ? "setup-run" : name} must be a number`);
  }
  return options;
}

function makePrompter(io) {
  if (io.ask) return { interactive: io.interactive ?? true, ask: io.ask, close() {} };
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let readline;
  return {
    interactive,
    async ask(question) {
      readline ??= createInterface({ input: process.stdin, output: process.stdout });
      return (await readline.question(question)).trim();
    },
    close() { readline?.close(); },
  };
}

// Same detection and message as init; a failure is not a command-line mistake, so no usage block.
const defaultRepository = () => detectRepository();

/** Picks one of `items` (each `{ number, title }`) by `--pr`/`--issue` value or interactively. */
async function choose({ items, wanted, noun, prompter, flag }) {
  if (wanted !== undefined) {
    const found = items.find(({ number }) => String(number) === wanted);
    if (!found) throw new Error(`#${wanted} is not one of the eligible ${noun}s: ${items.map(({ number }) => `#${number}`).join(", ") || "none"}`);
    return found;
  }
  if (items.length === 1) return items[0];
  if (!prompter.interactive) throw new UsageError(`Several ${noun}s are eligible (${items.map(({ number }) => `#${number}`).join(", ")}); pass ${flag} N`);
  const menu = items.map(({ number, title }, index) => `  ${index + 1}. #${number} ${title}`).join("\n");
  const answer = Number(await prompter.ask(`Which ${noun}?\n${menu}\nNumber: `));
  const picked = items[answer - 1];
  if (!picked) throw new UsageError(`Choose one of the listed numbers`);
  return picked;
}

/** Sets FACTORY_PAUSED=false after the owner agrees. Returns false when declined. */
async function resume({ repo, vars, options, prompter, out, err }) {
  if (vars.FACTORY_PAUSED === "false") return true;
  if (!options.yes) {
    if (!prompter.interactive) {
      err(`${repo} is paused (FACTORY_PAUSED=true). Pass --yes to let \`mordecai try\` set it to false.\n`);
      return false;
    }
    const answer = await prompter.ask(`${repo} is paused. Set FACTORY_PAUSED=false so Mordecai may run? [y/N] `);
    if (!/^y/i.test(answer)) { out("Left FACTORY_PAUSED=true. Nothing was changed.\n"); return false; }
  }
  enrollment.setVariable(repo, "FACTORY_PAUSED", "false");
  if (enrollment.variables(repo).FACTORY_PAUSED !== "false") throw new Error("FACTORY_PAUSED did not read back as false");
  out("Set FACTORY_PAUSED=false.\n");
  return true;
}

/** Dispatches one job through the generated workflow and finds its run. Returns the run URL or null. */
async function dispatch({ repo, job, inputs, io }) {
  const sleep = io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const startedAt = (io.now ?? Date.now)();
  enrollment.gh(["workflow", "run", WORKFLOW_FILE, "--repo", repo, "-f", `job=${job}`, ...inputs.flatMap(([name, value]) => ["-f", `${name}=${value}`])]);
  for (let attempt = 0; attempt < (io.attempts ?? 10); attempt++) {
    await sleep(attempt === 0 ? 1000 : 3000);
    const runs = JSON.parse(enrollment.gh(["run", "list", "--repo", repo, "--workflow", WORKFLOW_FILE, "--event", "workflow_dispatch",
      "--limit", "10", "--json", "databaseId,url,createdAt,displayTitle"]));
    // GitHub's clock and ours differ a little: accept runs created within 30 seconds before the dispatch.
    const fresh = runs.filter(({ createdAt }) => Date.parse(createdAt) >= startedAt - 30_000)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    // Only the run this dispatch started: a fresh run with another title is somebody else's, and is never reported as ours.
    const match = fresh.find(({ displayTitle }) => displayTitle?.includes(`mordecai ${job}`));
    if (match) return match.url;
  }
  return null;
}

/** The module `mordecai try` runs by default: one the maintainer chose, not one another module implies. */
const defaultModule = (modules) => INIT_MODULES.find((name) => modules[name].enabled && !modules[name].impliedBy) ?? INIT_MODULES.find((name) => modules[name].enabled);

/**
 * The command that starts adoption again, as it must be typed: the first module factory.yaml enables (else pullRequestReview),
 * and the commit the local mordecai.yml pins when there is one (`pin`).
 */
function initCommand(repo, raw, pin) {
  let module;
  try {
    const parsed = raw === null ? undefined : parseSimpleYaml(raw);
    if (parsed?.version === 1) module = defaultModule(normalizeConfig(parsed).modules);
  } catch {
    // An unreadable factory.yaml names no module; the default stands.
  }
  return `mordecai init --module ${module ?? "pullRequestReview"} --repo ${repo} --sha ${pin ?? "<commit>"} --runtime PATH`;
}

/** @returns {Promise<number>} exit code */
export async function main(argv, io = {}) {
  const out = io.stdout ?? ((text) => process.stdout.write(text));
  const err = io.stderr ?? ((text) => process.stderr.write(text));
  const prompter = makePrompter(io);
  try {
    const options = parseTryArgs(argv);
    if (options.help) { out(USAGE); return 0; }
    const repo = options.repo ?? (io.defaultRepo ?? defaultRepository)();
    const info = enrollment.api(`repos/${repo}`);
    const branch = info.default_branch;

    // The adoption pull request must be merged: the generated workflow is what runs.
    if (enrollment.fileContent(repo, GITHUB_WORKFLOW_PATH, branch) === null) {
      const open = JSON.parse(enrollment.gh(["pr", "list", "--repo", repo, "--state", "open", "--head", ADOPTION_BRANCH, "--json", "url"]));
      err(open.length
        ? `The adoption pull request is not merged yet: ${open[0].url}\nMerge it, then run \`mordecai try\` again.\n`
        : `${GITHUB_WORKFLOW_PATH} is not on ${branch}. Run \`${initCommand(repo, enrollment.fileContent(repo, "factory.yaml", branch), pinnedRelease(io.cwd ?? process.cwd())?.sha)}\`, merge its pull request, then run \`mordecai try\`.\n`);
      return 1;
    }
    const raw = enrollment.fileContent(repo, "factory.yaml", branch);
    if (raw === null || parseSimpleYaml(raw)?.version !== 1) {
      err(`${repo} has no module configuration (factory.yaml version: 1). Run \`mordecai init\` first.\n`);
      return 1;
    }
    const { modules } = normalizeConfig(parseSimpleYaml(raw));
    // Default to a module the maintainer chose, not one another module implies.
    const module = options.module ?? defaultModule(modules);
    if (!module || !modules[module].enabled) {
      err(`${module ?? "No module"} is not enabled in factory.yaml. Enabled: ${INIT_MODULES.filter((name) => modules[name].enabled).join(", ") || "none"}\n`);
      return 1;
    }
    // --issue names a delivery pilot; a module that reviews pull requests or runs on a schedule has none.
    if (options.issue !== undefined && module !== "delivery") {
      throw new ValueError(`--issue is for delivery; ${module} ${module === "pullRequestReview" ? "reviews pull requests (use --pr N)" : "takes no issue"}`);
    }
    const vars = enrollment.variables(repo);
    const missing = ["FACTORY_APP_ID", "FACTORY_APP_SLUG", "FACTORY_MODEL", "FACTORY_RUNTIME_SHA"].filter((name) => !vars[name]);
    if (missing.length) {
      err(`${repo} is missing ${missing.join(", ")}. Run \`${initCommand(repo, raw, pinnedRelease(io.cwd ?? process.cwd())?.sha)}\` again.\n`);
      return 1;
    }

    if (module === "pullRequestReview") {
      const prs = JSON.parse(enrollment.gh(["pr", "list", "--repo", repo, "--state", "open", "--limit", "50",
        "--json", "number,title,url,isDraft,isCrossRepository"])).filter((pr) => !pr.isDraft && !pr.isCrossRepository);
      if (options.pr === undefined && prs.length === 0) {
        if (!await resume({ repo, vars, options, prompter, out, err })) return 1;
        out("There are no open pull requests to review. The next pull request opened in this repository will be reviewed.\n");
        return 0;
      }
      const pr = await choose({ items: prs, wanted: options.pr, noun: "pull request", prompter, flag: "--pr" });
      if (!await resume({ repo, vars, options, prompter, out, err })) return 1;
      const url = await dispatch({ repo, job: JOBS[module], inputs: [["pr", pr.number]], io });
      out(url ? `Started the review of #${pr.number}: ${url}\n` : `Dispatched the review of #${pr.number}; follow it at ${workflowUrl(repo)}\n`);
      out(`The review comment will appear on ${pr.url} when the run finishes.\n`);
      return 0;
    }

    if (module === "dailyReview") {
      if (!await resume({ repo, vars, options, prompter, out, err })) return 1;
      const url = await dispatch({ repo, job: JOBS[module], inputs: [["publish", "preview"]], io });
      out(url ? `Started the daily review in preview mode: ${url}\n` : `Dispatched the daily review in preview mode; follow it at ${workflowUrl(repo)}\n`);
      out("Preview writes nothing to GitHub: the report appears in the run summary.\n");
      return 0;
    }

    // delivery
    const ready = readyLabel();
    const issues = JSON.parse(enrollment.gh(["issue", "list", "--repo", repo, "--state", "open", "--limit", "50", "--json", "number,title,url,labels"]))
      .filter((issue) => !issue.labels.some(({ name }) => name === ready));
    if (!issues.length) {
      out(`There is no open issue without ${ready}. Open one small, well-specified issue, then run \`mordecai try --module delivery\` again.\n`);
      return 0;
    }
    const issue = await choose({ items: issues, wanted: options.issue, noun: "issue", prompter, flag: "--issue" });
    if (options.setupRun === undefined) {
      out(`Delivery activation needs a successful setup run first. Run \`mordecai setup --repo ${repo}\`, wait for it to pass, then run:\n` +
        `  mordecai try --repo ${repo} --module delivery --issue ${issue.number} --setup-run RUN_ID\n`);
      return 0;
    }
    if (!options.yes) {
      if (!prompter.interactive) { err("Activation sets FACTORY_PAUSED=false. Pass --yes to confirm.\n"); return 1; }
      if (!/^y/i.test(await prompter.ask(`Activate delivery with #${issue.number} as the pilot and set FACTORY_PAUSED=false? [y/N] `))) {
        out("Nothing was changed.\n");
        return 1;
      }
    }
    (io.activate ?? enrollment.activate)(repo, String(issue.number), options.setupRun);
    out(`Delivery is active for pilot issue #${issue.number}: ${issue.url}\nOffer it to Mordecai by adding the ${ready} label.\n`);
    return 0;
  } catch (error) {
    err(`mordecai try: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) err(`\n${USAGE}`);
    return error instanceof UsageError || error instanceof DetectionError || error instanceof enrollment.GhAuthError ? 2 : 1;
  } finally {
    prompter.close();
  }
}

export default main;
