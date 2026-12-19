/**
 * `mordecai init`: adopt Mordecai in one repository, one capability at a time.
 *
 *   mordecai init [--module review|scheduledReview|delivery]...
 *                 [--repo OWNER/REPO]
 *                 [--app-id ID --key-file PATH | --create-app [--name NAME] [--organization ORG] --key-file PATH]
 *                 [--model PROVIDER/MODEL] [--model-key-file PATH]
 *                 [--runtime-ref TAG] [--rulesets] [--yes] [--dry-run]
 *
 * It verifies the GitHub App installation, creates the two protected
 * environments, sets secrets and variables, and opens ONE adoption pull request
 * (branch `mordecai/adopt`) with `factory.yaml` and the generated workflow.
 * It never pushes to the default branch and never overwrites a `factory.yaml`.
 * Re-running resumes: whatever exists is skipped.
 *
 * Secrets: the App key and the model key travel on stdin to `gh secret set`;
 * FACTORY_REVIEW_KEY is generated here and never printed or stored. The only
 * secret ever written to disk is the App PEM the user asked `--create-app`
 * to save (mode 0600, create-only).
 *
 * `io` replaces every side effect that is not a `gh`/`git` call (those are
 * stubbed through PATH in tests): output, prompts, App verification and
 * registration, the pin lookups (`git`, `fetch`), and the explain module.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.mjs";
import { DELIVERY_LABELS, FACTORY_ENVIRONMENTS, bootstrapMigrationSteps } from "../doctor.mjs";
import { parseSimpleYaml } from "../factory-yaml.mjs";
import { appPermissions, normalizeConfig } from "../modules.mjs";
import { RELEASE_DEFAULTS } from "../release-defaults.mjs";
import * as enrollment from "../onboarding/enrollment.mjs";
import { AppKeyError, registerApp } from "../onboarding/github-app.mjs";
import { DEFAULT_REPOSITORY, GITHUB_WORKFLOW_PATH } from "../sync/generate.mjs";
import { parseErrorMessage } from "./flags.mjs";
import { main as sync } from "../sync/cli.mjs";
import { callableFiles, choosePin, defaultFetch, releaseTagOf } from "../sync/pin.mjs";
import { cliRelease, defaultGit, releaseMismatch } from "../sync/release.mjs";

export const INIT_MODULES = ["review", "scheduledReview", "delivery"];
const RUNTIME_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const ADOPTION_BRANCH = enrollment.ADOPTION_BRANCH;

const MODULE_CHOICES = [
  ["review", "review pull requests"],
  ["scheduledReview", "review the codebase daily"],
  ["delivery", "deliver approved issues"],
];

const USAGE = `Usage: mordecai init [options]

  --module NAME            review, scheduledReview or delivery (repeatable)
  --repo OWNER/REPO        default: the repository \`gh repo view\` reports
  --app-id ID              use an existing GitHub App ...
  --key-file PATH          ... with this private key (also where --create-app saves the new key)
  --create-app             register a new App with only the chosen modules' permissions
    --name NAME            App name (default: Mordecai)
    --organization ORG     register it under an organization
  --model PROVIDER/MODEL   default: ${RELEASE_DEFAULTS.runtime.modelChain[0]}
  --model-key-file PATH    the model provider key; read from a file, never from a flag
  --runtime-ref TAG        Mordecai release to pin (default: the newest vX.Y.Z release that accepts workflow_call; if none does, pass --sha and --runtime)
  --sha SHA                pin this commit instead (with --runtime-ref TAG, --runtime checks that TAG is this commit)
  --runtime PATH           a Mordecai checkout: tags resolve there, and the pin is checked for workflow_call there
                           (without it the check reads raw.githubusercontent.com)
  --no-verify-pin          do not check that the pinned commit accepts workflow_call (a note is printed instead)
  --rulesets               delivery only: also create the delivery rulesets
  --yes                    do not ask for confirmation
  --dry-run                print the plan and the pull request body; change nothing
`;

class UsageError extends Error {}

/** A failure that is not a mistake in the flags themselves: the message is shown, the usage block is not. Exit code 2 all the same. */
export class DetectionError extends UsageError {}

/** A flag whose value cannot be used (a bad module, repository, App ID, tag or SHA): one line saying what to fix, no usage block. */
export class ValueError extends DetectionError {}

/** A key file that is missing, empty or unusable: one line saying which, then a pointer to --help (no usage block). */
export class InputFileError extends ValueError {}

const INIT_OPTIONS = {
  module: { type: "string", multiple: true }, repo: { type: "string" },
  "app-id": { type: "string" }, "key-file": { type: "string" }, "create-app": { type: "boolean" },
  name: { type: "string" }, organization: { type: "string" },
  model: { type: "string" }, "model-key-file": { type: "string" }, "runtime-ref": { type: "string" },
  sha: { type: "string" }, runtime: { type: "string" }, "no-verify-pin": { type: "boolean" },
  rulesets: { type: "boolean" }, yes: { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean" },
};

export function parseInitArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: false, options: INIT_OPTIONS });
  } catch (error) {
    throw new UsageError(parseErrorMessage(error, Object.keys(INIT_OPTIONS).map((name) => `--${name}`)));
  }
  const v = parsed.values;
  const options = {
    modules: [...new Set(v.module ?? [])], repo: v.repo, appId: v["app-id"], keyFile: v["key-file"],
    createApp: v["create-app"] === true, name: v.name, organization: v.organization, model: v.model,
    modelKeyFile: v["model-key-file"], runtimeRef: v["runtime-ref"], sha: v.sha, runtime: v.runtime,
    noVerifyPin: v["no-verify-pin"] === true, rulesets: v.rulesets === true,
    yes: v.yes === true, dryRun: v["dry-run"] === true, help: v.help === true,
  };
  for (const name of options.modules) {
    if (!INIT_MODULES.includes(name)) throw new ValueError(`Unknown module "${name}" (want ${INIT_MODULES.join(", ")})`);
  }
  if (options.repo !== undefined && !/^[\w-]+\/[\w.-]+$/.test(options.repo)) throw new ValueError("Specify the repository as OWNER/REPO");
  if (options.appId !== undefined && !/^\d+$/.test(options.appId)) throw new ValueError("--app-id is the numeric GitHub App ID");
  if (options.appId && options.createApp) throw new UsageError("Use either --app-id or --create-app, not both");
  if ((options.name || options.organization) && !options.createApp) throw new UsageError("--name and --organization only apply with --create-app");
  if (options.runtimeRef !== undefined && !/^[A-Za-z0-9._-]+$/.test(options.runtimeRef)) throw new ValueError("--runtime-ref is not a valid tag");
  if (options.sha !== undefined) {
    // Uppercase hex is the same commit; every comparison and the written pin use lowercase.
    if (!/^[0-9a-f]{40}$/i.test(options.sha)) throw new ValueError("--sha must be a full 40-character commit SHA");
    options.sha = options.sha.toLowerCase();
  }
  if (options.rulesets && options.modules.length && !options.modules.includes("delivery")) {
    throw new UsageError("--rulesets only applies to the delivery module");
  }
  return options;
}

// ---- the plan: pure, offline ----

export function modulesYaml(names) {
  return `version: 1\nmodules:\n${names.map((name) => `  ${name}: {}`).join("\n")}\n`;
}

/**
 * Everything `init` would do, without doing it. Throws on an unusable module or model.
 * `keepsFactoryYaml`: the repository already has one, which init keeps and does not add; `existingYaml` is its text,
 * so the explanation describes what that file enables, not what this command line asked for.
 * `pin`: the commit (and release tag, if it has one) the caller will pin; `runtimeRef` is how it is named.
 */
export function buildPlan({ repo, modules, model = RELEASE_DEFAULTS.runtime.modelChain[0], runtimeRef, pin = undefined, rulesets = false, keepsFactoryYaml = false, existingYaml = /** @type {string | undefined} */ (undefined) }) {
  if (!modules.length) throw new UsageError("Choose at least one module");
  if (!runtimeRef) throw new UsageError("buildPlan needs the Mordecai release to pin (runtimeRef)");
  modules = INIT_MODULES.filter((name) => modules.includes(name));
  const yaml = modulesYaml(modules);
  const config = normalizeConfig(parseSimpleYaml(yaml));
  const delivery = modules.includes("delivery");
  return {
    repo, modules: [...modules], model, runtimeRef, pin, factoryYaml: yaml,
    permissions: appPermissions(config.modules),
    environments: [...FACTORY_ENVIRONMENTS],
    secrets: { "factory-publish": ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"], "factory-model": [enrollment.providerSecret(model)] },
    variables: ["FACTORY_APP_ID", "FACTORY_APP_SLUG", "FACTORY_MODEL", "FACTORY_RUNTIME_SHA", "FACTORY_OWNER", "FACTORY_PAUSED=true"],
    labels: delivery ? [...DELIVERY_LABELS] : [],
    rulesets: delivery && rulesets,
    keepsFactoryYaml,
    ...(keepsFactoryYaml && existingYaml !== undefined ? { existingYaml } : {}),
    files: keepsFactoryYaml ? [GITHUB_WORKFLOW_PATH] : ["factory.yaml", GITHUB_WORKFLOW_PATH],
    branch: ADOPTION_BRANCH,
  };
}

const KEPT = "factory.yaml exists; init keeps it unchanged.";

/**
 * What an existing factory.yaml means for this plan: `unsupported` (not version 1; stop), `missing`
 * (it does not enable a chosen module; stop, with the lines to add) or `keep`. Throws when it cannot be parsed.
 * `hasWorkflow`: whether the repository already has the generated workflow (a boolean, or a function asked only when it
 * matters), so the owner who adds a module is told to run `mordecai sync`; without the workflow `mordecai init` creates it.
 * `source`: where the text came from ("in the working tree", "on main"); an unsupported file's message names it.
 */
export function judgeExistingConfig(text, plan, { hasWorkflow = false, source = "in the working tree" } = {}) {
  const existing = parseSimpleYaml(text);
  if (existing?.version !== 1) {
    return { kind: "unsupported", message: `factory.yaml ${source} has no \`version: 1\` line, and this release reads only version 1: init keeps it unchanged; rewrite it as a version 1 file (docs/reference/factory-yaml.md) first.` };
  }
  const enabled = (name) => existing.modules && Object.hasOwn(existing.modules, name) && existing.modules[name] !== null;
  const absent = plan.modules.filter((name) => !enabled(name));
  if (absent.length > 0) {
    return {
      kind: "missing",
      message: `factory.yaml exists and does not enable ${absent.join(", ")}. Add this under modules, then run ${(typeof hasWorkflow === "function" ? hasWorkflow() : hasWorkflow) ? "mordecai sync" : "mordecai init"} again:\n${absent.map((name) => `  ${name}: {}`).join("\n")}`,
    };
  }
  return { kind: "keep", text, message: `${KEPT} ${plan.modules.map((name) => `${name} is already enabled`).join("; ")}` };
}

const list = (values) => values.join(", ");

/** The exact pin: the release and its commit, or the commit and that it has no release tag. */
const pinText = (plan) => {
  if (!plan.pin) return plan.runtimeRef;
  return plan.pin.tag ? `${plan.pin.tag} (commit ${plan.pin.sha})` : `commit ${plan.pin.sha} (untagged commit)`;
};
const permissionList = (permissions) => Object.entries(permissions).map(([scope, level]) => `${scope}:${level}`);

function fallbackSummary(plan) {
  return [`Mordecai ${plan.runtimeRef}`, ...plan.modules.map((name) => `${name}  enabled (release defaults)`),
    `GitHub App permissions: ${list(permissionList(plan.permissions))}`].join("\n") + "\n";
}

/** The `explain` output for the planned configuration; a short summary when explain is unavailable. */
export async function explainPlan(plan, io = {}, app = {}) {
  const directory = mkdtempSync(join(tmpdir(), "mordecai-init-"));
  try {
    // A kept factory.yaml is what runs: explain that one (the same loader `mordecai explain` uses), never a file made of the chosen modules.
    writeFileSync(join(directory, "factory.yaml"), plan.keepsFactoryYaml && plan.existingYaml !== undefined ? plan.existingYaml : plan.factoryYaml);
    const env = app.slug ? { FACTORY_APP_SLUG: app.slug } : {};
    const config = loadConfig(directory, env);
    const module = await (io.explain ?? (() => import("./explain.mjs")))();
    return module.explain(config, { release: plan.runtimeRef, appId: app.id, appSlug: app.slug });
  } catch {
    return fallbackSummary(plan);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * The adoption pull request body. `checks`: names, [] for none found, undefined when not looked up.
 * `configured`: init has just set the repository up (the pull request it opens); a plan, a dry run or the preview before
 * confirmation describes what a real run sets, and nothing in it was read from GitHub.
 */
export function adoptionBody(plan, explainText, checks, { configured = false } = {}) {
  const lines = [
    `## Adopt Mordecai: ${list(plan.modules)}`, "",
    plan.keepsFactoryYaml
      ? "This pull request adds the workflow Mordecai needs. Nothing runs until it is merged, and the"
      : "This pull request adds the two files Mordecai needs. Nothing runs until it is merged, and the",
    "repository stays paused (`FACTORY_PAUSED=true`) until you run `mordecai try`.", "",
    "### What Mordecai will do", "", "```text", explainText.trimEnd(), "```", "",
    "### Files in this pull request", "",
    plan.keepsFactoryYaml
      ? "- `factory.yaml` is already in the repository; this pull request does not touch it."
      : "- `factory.yaml`: the modules above and nothing else; every other value comes from the pinned release.",
    `- \`${GITHUB_WORKFLOW_PATH}\`: generated by \`mordecai sync\` and pinned to Mordecai ${pinText(plan)}. Do not edit it; \`mordecai sync --check\` reports drift.`, "",
    configured ? "### Configured by mordecai init (not in this diff)" : "### Set by mordecai init on a real run (not in this diff; not checked)", "",
    `- Environments: ${list(plan.environments)} (default branch only)`,
    `- Secrets, by name: ${Object.entries(plan.secrets).map(([env, names]) => `${env}: ${list(names)}`).join("; ")}`,
    `- Variables: ${list(plan.variables)}`,
    `- GitHub App permissions requested: ${list(permissionList(plan.permissions))}`, "",
  ];
  if (plan.modules.includes("delivery")) {
    lines.push("### Delivery: required checks", "");
    if (checks === undefined) lines.push("The repository's CI check names are read from the latest default-branch commit when init applies this plan.");
    else if (checks.length) lines.push("Checks found on the latest default-branch commit:", ...checks.map((name) => `- ${name}`));
    else lines.push("no CI checks found — configure them before enabling delivery");
    lines.push("");
  }
  lines.push("### After merging", "", `Run \`mordecai try --repo ${plan.repo}\` to see Mordecai work on your repository.`);
  return `${lines.join("\n")}\n`;
}

/**
 * The flags a real run still needs, from the ones this command line has: `--app-id ID --key-file PATH (or --create-app)`,
 * `--model-key-file PATH`. Empty when the command line already has them all.
 * `configured`: what the repository already has ({ app, model }), when gh could say; those inputs are not needed again.
 */
export function missingInputs(options, configured = {}, { exists = undefined } = {}) {
  const inputs = [];
  // With `exists`, a key file the command line names but that is not there is still needed (--create-app writes the file itself).
  const absent = (path) => path !== undefined && exists !== undefined && !exists(path);
  if (configured.app !== true) {
    const app = [];
    if (options.appId === undefined && !options.createApp) app.push("--app-id ID");
    if (options.keyFile === undefined) app.push("--key-file PATH");
    const text = app.join(" ");
    if (options.appId === undefined && !options.createApp) inputs.push(`${text} (or --create-app)`);
    else if (text) inputs.push(text);
    if (!options.createApp && absent(options.keyFile)) inputs.push(`--key-file PATH (${options.keyFile} does not exist)`);
  }
  if (configured.model !== true) {
    if (options.modelKeyFile === undefined) inputs.push("--model-key-file PATH");
    else if (absent(options.modelKeyFile)) inputs.push(`--model-key-file PATH (${options.modelKeyFile} does not exist)`);
  }
  return inputs;
}

/**
 * What the repository already has for the inputs a real run asks for: the App (its ID variable and its key secret in
 * factory-publish) and the model key (its secret in factory-model). `undefined` when gh cannot say.
 */
function configuredInputs({ repo, plan }) {
  try {
    const variables = enrollment.variables(repo);
    return {
      app: Boolean(variables.FACTORY_APP_ID) && environmentSecrets(repo, "factory-publish").has("FACTORY_APP_KEY"),
      model: environmentSecrets(repo, "factory-model").has(plan.secrets["factory-model"][0]),
    };
  } catch {
    return undefined;
  }
}

/** `unsure`: gh could not say what is already configured, so the inputs are listed with that caveat. */
export function renderPlan(plan, body, { dryRun = true, notes = [], needed = [], unsure = false } = {}) {
  return [
    dryRun ? `mordecai init (dry run) for ${plan.repo}: nothing was changed.` : `mordecai init will set up ${plan.repo}:`,
    ...notes, "",
    `Modules: ${list(plan.modules)}`,
    `GitHub App permissions requested: ${list(permissionList(plan.permissions))}`,
    `Model: ${plan.model} (key stored as ${plan.secrets["factory-model"][0]})`,
    `Environments: ${list(plan.environments)}`,
    ...Object.entries(plan.secrets).map(([env, names]) =>
      `Secrets in ${env}: ${list(names)}${env === "factory-publish" ? " (FACTORY_REVIEW_KEY is generated and never shown)" : ""}`),
    `Variables: ${list(plan.variables)}`,
    ...(plan.labels.length ? [`Labels: ${list(plan.labels)}`] : []),
    ...(plan.rulesets ? ["Rulesets: Mordecai owner updates, Mordecai required checks"] : []),
    `Branch ${plan.branch} and one pull request with these files:`,
    ...plan.files.map((file) => `  ${file}`),
    "", "Pull request body:", "-----", body.trimEnd(), "-----", "",
    ...(needed.length ? [`Inputs still needed for a real run${unsure ? " (if not already configured)" : ""}: ${needed.join(", ")}`, ""] : []),
  ].join("\n");
}

// ---- side effects ----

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

function gitOrigin() {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

/** owner/repo of a github.com remote URL (https, ssh or scp-like), else undefined. */
export function githubRepoFromRemote(url) {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git@)github\.com[/:]([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url).trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/**
 * The repository to act on: what `gh repo view` reports, else the github.com
 * `origin` remote. A failure says why `gh` failed, not just that it did.
 */
export function detectRepository({ gh = enrollment.gh, origin = gitOrigin } = {}) {
  let reason;
  let said;
  try {
    return JSON.parse(gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
    said = error instanceof enrollment.GhAuthError ? error.raw : reason.replace(/^gh \w+ failed:\s*/, "");
  }
  const fromRemote = githubRepoFromRemote(origin());
  if (fromRemote) return fromRemote;
  // Not signed in is the same message every command prints; gh's own text follows it.
  if (enrollment.isAuthFailure(reason)) {
    const [first, ...rest] = enrollment.authMessage(undefined, said).split("\n");
    throw new DetectionError([first, "Or pass --repo OWNER/REPO.", ...rest].join("\n"));
  }
  throw new DetectionError(`Could not detect the repository (${reason}). Or pass --repo OWNER/REPO.`);
}

/**
 * Whether `gh auth status` succeeds, and the first line gh said when it does not.
 * Any failure, including a missing gh, means a real run cannot proceed.
 */
function ghStatus() {
  try {
    enrollment.gh(["auth", "status"]);
    return { ready: true };
  } catch (error) {
    const raw = error instanceof enrollment.GhAuthError ? error.raw : String(error?.message ?? "").replace(/^gh \w+ failed:\s*/, "");
    const said = String(raw ?? "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).find(Boolean);
    return { ready: false, said, raw };
  }
}

function defaultRepository() {
  return detectRepository();
}

function readSecretFile(path, what) {
  if (!existsSync(path)) throw new InputFileError(`${what} file not found: ${path}`);
  const value = readFileSync(path, "utf8");
  if (!value.trim()) throw new InputFileError(`${what} file is empty: ${path}`);
  return value;
}

function environmentExists(repo, env) {
  try {
    enrollment.api(enrollment.repoPath(repo, `environments/${env}`));
    return true;
  } catch (error) {
    if (/HTTP 404\b/.test(error.message)) return false;
    throw error;
  }
}

function environmentSecrets(repo, env) {
  try {
    return enrollment.secrets(repo, env);
  } catch {
    return new Set(); // the environment does not exist yet
  }
}

/** Names of the CI checks on the latest default-branch commit. */
function ciChecks(repo, branch) {
  const head = enrollment.api(enrollment.repoPath(repo, `branches/${encodeURIComponent(branch)}`)).commit.sha;
  const runs = enrollment.api(enrollment.repoPath(repo, `commits/${head}/check-runs?per_page=100`)).check_runs ?? [];
  return [...new Set(runs.map(({ name }) => name))].sort();
}

function openAdoptionPullRequest(repo) {
  const open = JSON.parse(enrollment.gh(["pr", "list", "--repo", repo, "--state", "open", "--head", ADOPTION_BRANCH, "--json", "url"]));
  return open[0]?.url ?? null;
}

async function createAdoptionPullRequest({ repo, branch, plan, writeConfig, app, io, checks }) {
  const directory = mkdtempSync(join(tmpdir(), "mordecai-init-"));
  const cwd = join(directory, "consumer");
  try {
    enrollment.gh(["repo", "clone", repo, cwd, "--", "--branch", branch]);
    enrollment.git(cwd, ["switch", "--create", ADOPTION_BRANCH]);
    if (writeConfig) writeFileSync(join(cwd, "factory.yaml"), plan.factoryYaml, { flag: "wx" });
    let diagnostics = "";
    // The pin was chosen and checked before anything was written; sync writes exactly that one.
    const code = await sync(["--forge", "github"], {
      cwd, stdout: () => {}, stderr: (text) => { diagnostics += text; },
      git: () => ({ status: 1, stdout: "", stderr: "offline" }), verifiedPin: plan.pin, cliRelease: io.cliRelease,
    });
    if (code !== 0) throw new Error(`mordecai sync failed: ${diagnostics.trim().split("\n")[0]}`);
    enrollment.git(cwd, ["add", "--", "factory.yaml", GITHUB_WORKFLOW_PATH]);
    if (!enrollment.git(cwd, ["status", "--porcelain"])) return null;
    let identity = [];
    try { enrollment.git(cwd, ["config", "user.email"]); }
    catch { identity = ["-c", "user.name=Mordecai", "-c", "user.email=mordecai@users.noreply.github.com"]; }
    const title = `Adopt Mordecai: ${list(plan.modules)}`;
    enrollment.git(cwd, [...identity, "commit", "-m", title]);
    const ref = `refs/heads/${ADOPTION_BRANCH}`;
    if (enrollment.git(cwd, ["ls-remote", "--heads", "origin", ref])) {
      enrollment.git(cwd, ["fetch", "origin", ref]);
      if (enrollment.git(cwd, ["rev-parse", "FETCH_HEAD^{tree}"]) !== enrollment.git(cwd, ["rev-parse", "HEAD^{tree}"])) {
        throw new Error(`An existing ${ADOPTION_BRANCH} branch has different content; review or delete it, then re-run`);
      }
    } else {
      enrollment.git(cwd, ["push", "origin", `HEAD:${ref}`]);
    }
    const explainText = await explainPlan(plan, io, app);
    const bodyFile = join(directory, "body.md");
    writeFileSync(bodyFile, adoptionBody(plan, explainText, checks, { configured: true }));
    return enrollment.gh(["pr", "create", "--repo", repo, "--base", branch, "--head", ADOPTION_BRANCH, "--title", title, "--body-file", bodyFile]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function chooseModules(options, prompter) {
  if (options.modules.length) return options.modules;
  if (!prompter.interactive) throw new UsageError("Choose what Mordecai should do: pass --module review|scheduledReview|delivery");
  const menu = MODULE_CHOICES.map(([, label], index) => `  ${index + 1}. ${label}`).join("\n");
  const answer = await prompter.ask(`What should Mordecai do first?\n${menu}\nChoose one or more numbers (comma separated): `);
  const chosen = answer.split(/[\s,]+/).filter(Boolean).map((entry) => MODULE_CHOICES[Number(entry) - 1]?.[0]);
  if (!chosen.length || chosen.includes(undefined)) throw new UsageError("Choose one or more of the listed numbers");
  return [...new Set(chosen)];
}

/** Resolves the App to use, creating it when asked. Returns { app, key } (key null when resuming). */
async function resolveApp({ options, prompter, plan, repo, out, warn, io, current, publishSecrets }) {
  const verify = io.verifyApp ?? enrollment.enrollmentApp;
  let { appId, keyFile } = options;
  if (!appId && !options.createApp && current.FACTORY_APP_ID && current.FACTORY_APP_SLUG && publishSecrets.has("FACTORY_APP_KEY")) {
    out(`Using the App already configured for ${repo} (id ${current.FACTORY_APP_ID}).\n`);
    return { app: { id: Number(current.FACTORY_APP_ID), slug: current.FACTORY_APP_SLUG }, key: null };
  }
  let create = options.createApp;
  if (!appId && !create) {
    if (!prompter.interactive) throw new UsageError("Connect a GitHub App: pass --app-id ID --key-file PATH, or --create-app --key-file PATH");
    create = /^n/i.test(await prompter.ask("Use an existing GitHub App? [Y/n] ")) === true;
    if (!create) appId = await prompter.ask("App ID: ");
  }
  if (!keyFile) {
    if (!prompter.interactive) throw new UsageError("Pass --key-file PATH (the App private key)");
    keyFile = await prompter.ask(create ? "Where should the new App key be saved? " : "Path to the App private key (.pem): ");
  }
  if (create) {
    const name = options.name ?? "Mordecai";
    out(`Registering a GitHub App with only: ${list(permissionList(plan.permissions))}\n`);
    const created = await (io.registerApp ?? registerApp)({ name, organization: options.organization, keyFile, permissions: plan.permissions });
    out(`The App key was saved to ${keyFile}. Keep it private and out of the repository.\n`);
    out(`Install the App on ${repo} only (Only select repositories): ${created.url}\n`);
    if (!prompter.interactive) {
      out(`Then re-run: mordecai init --repo ${repo} ${plan.modules.map((name) => `--module ${name}`).join(" ")} --app-id ${created.id} --key-file ${keyFile}\n`);
      return null;
    }
    await prompter.ask("Press Enter once the App is installed on the repository. ");
    appId = String(created.id);
  }
  const key = readSecretFile(keyFile, "App key");
  let app;
  try {
    app = await verify(repo, appId, key, plan.permissions, warn);
  } catch (error) {
    // A file that cannot sign is the user's to fix (exit 2); GitHub not answering is not (exit 1).
    if (error instanceof AppKeyError) throw new InputFileError(`Cannot read the App private key at ${keyFile}: it must be the .pem file GitHub generated for the App`);
    throw error;
  }
  return { app, key };
}

function reportStep(out, label, done) {
  out(`  ${done ? "+" : "="} ${label}${done ? "" : " (already present)"}\n`);
}

/**
 * The commit init pins, after the same callable check sync makes: the newest release that accepts
 * workflow_call unless --runtime-ref or --sha says otherwise. `existing`: a pin recorded in the repository.
 * A failure is exit 2 with the message and no usage block.
 */
async function initPin({ options, existing = {}, moduleConfig, io, err }) {
  const git = io.git ?? defaultGit;
  const cli = io.cliRelease ?? cliRelease(RUNTIME_ROOT);
  try {
    const { sha, tag } = await choosePin({
      options: { sha: options.sha, upgrade: options.runtimeRef, runtime: options.runtime, noVerifyPin: options.noVerifyPin },
      existing, files: callableFiles(moduleConfig), git, fetch: io.fetch ?? defaultFetch, err, cli,
      command: "init", upgradeFlag: "--runtime-ref",
    });
    // A recorded pin keeps no tag with it: name the release it is (a --runtime checkout was asked already).
    const reused = existing.sha !== undefined && sha === existing.sha && options.sha === undefined && options.runtimeRef === undefined;
    const pin = { sha, tag: tag ?? (reused && !options.runtime ? releaseTagOf({ git, runtime: undefined, sha }) : undefined) };
    const mismatch = releaseMismatch(cli, pin);
    if (mismatch) throw new DetectionError(mismatch);
    return pin;
  } catch (error) {
    throw new DetectionError(error instanceof Error ? error.message : String(error));
  }
}

const runtimeRefOf = ({ sha, tag }) => tag ?? `unreleased (${sha.slice(0, 7)})`;

/**
 * For a dry run: does the repository already have a factory.yaml, in the working
 * tree or (when gh can say) on the default branch? Best effort: a lookup that fails says nothing.
 */
function existingForPreview({ repo, plan, io, ready, notes }) {
  const texts = [];
  const cwd = io.cwd ?? process.cwd();
  const local = join(cwd, "factory.yaml");
  if (existsSync(local)) texts.push({ text: readFileSync(local, "utf8"), source: "in the working tree" });
  let branch;
  if (ready) {
    try {
      branch = enrollment.api(`repos/${repo}`).default_branch;
      const remote = enrollment.fileContent(repo, "factory.yaml", branch);
      if (remote !== null) texts.push({ text: remote, source: `on ${branch}` });
    } catch {
      // The preview is still useful without it.
    }
  }
  // The generated workflow decides what to tell the owner to run after adding a module: sync when it exists, init when it does not.
  const hasWorkflow = () => {
    if (existsSync(join(cwd, GITHUB_WORKFLOW_PATH))) return true;
    try {
      return branch !== undefined && enrollment.fileContent(repo, GITHUB_WORKFLOW_PATH, branch) !== null;
    } catch {
      return false;
    }
  };
  let judged;
  for (const { text, source } of texts) {
    try {
      const next = judgeExistingConfig(text, plan, { hasWorkflow, source });
      // The most blocking answer wins: unsupported, then missing modules, then keep.
      if (!judged || ["keep", "missing", "unsupported"].indexOf(next.kind) > ["keep", "missing", "unsupported"].indexOf(judged.kind)) judged = next;
    } catch (error) {
      notes.push(`note: factory.yaml could not be read (${error instanceof Error ? error.message : String(error)}); fix it before a real run`);
    }
  }
  return judged;
}

/** @returns {Promise<number>} exit code */
export async function main(argv, io = {}) {
  const out = io.stdout ?? ((text) => process.stdout.write(text));
  const err = io.stderr ?? ((text) => process.stderr.write(text));
  const warn = (text) => err(`warning: ${text}\n`);
  const prompter = makePrompter(io);
  try {
    const options = parseInitArgs(argv);
    if (options.help) { out(USAGE); return 0; }
    const modules = await chooseModules(options, prompter);
    // The shape of a factory.yaml in the working directory needs no gh and no repository: one that is not version 1 is refused before the repository is looked up (a dry run refuses it the same way).
    // A file that does not enable a chosen module is refused here too, for the same reason.
    const cwd = io.cwd ?? process.cwd();
    const localYaml = join(cwd, "factory.yaml");
    if (existsSync(localYaml)) {
      let judged;
      try {
        judged = judgeExistingConfig(readFileSync(localYaml, "utf8"), { modules: INIT_MODULES.filter((name) => modules.includes(name)) },
          { hasWorkflow: () => existsSync(join(cwd, GITHUB_WORKFLOW_PATH)) });
      } catch {
        // An unreadable file is reported by the checks that follow, with gh to say what the repository has.
      }
      if (judged?.kind === "unsupported") {
        err(`${judged.message}\n`);
        return 1;
      }
      if (judged?.kind === "missing") throw new DetectionError(judged.message);
    }

    const repo = options.repo ?? (io.defaultRepo ?? defaultRepository)();
    const moduleConfig = normalizeConfig(parseSimpleYaml(modulesYaml(INIT_MODULES.filter((name) => modules.includes(name))))).modules;
    const planFor = (pin, extra = {}) =>
      buildPlan({ repo, modules, model: options.model, runtimeRef: runtimeRefOf(pin), pin, rulesets: options.rulesets, ...extra });

    if (options.dryRun) {
      // A repository that records its pin keeps it (as a real run does), unless this run names another one on purpose.
      // The pin is checked before anything else: an uncallable pin is a real blocker, not a preview detail.
      // Asking gh (sign-in, the recorded pin) comes second, and only when the command line does not already name the pin.
      const explicit = options.sha !== undefined || options.runtimeRef !== undefined;
      let status;
      let recorded;
      if (!explicit) {
        status = (io.ghStatus ?? ghStatus)();
        if (status.ready) {
          try {
            recorded = enrollment.variables(repo).FACTORY_RUNTIME_SHA;
          } catch {
            // Best effort, like the rest of the preview: without it the newest release is planned.
          }
        }
      }
      const pin = await initPin({ options, existing: recorded ? { sha: recorded } : {}, moduleConfig, io, err });
      let plan = planFor(pin);
      // A dry run changes nothing, but the real run needs a signed-in gh; say so now.
      status ??= (io.ghStatus ?? ghStatus)();
      const notes = status.ready ? [] : [`gh: not signed in. A real run needs \`gh auth login\` as an administrator of ${repo}.`,
        ...(status.said ? [`gh said: ${status.said}`] : [])];
      const existing = existingForPreview({ repo, plan, io, ready: status.ready, notes });
      // A file that does not enable a chosen module is no plan to show: the plan would list modules it does not enable.
      if (existing?.kind === "missing") throw new DetectionError(existing.message);
      // The real run stops here too: there is no plan to show until the file is version 1.
      if (existing?.kind === "unsupported") {
        err(`${existing.message}\n`);
        return 1;
      }
      if (existing?.kind === "keep") plan = planFor(pin, { keepsFactoryYaml: true, existingYaml: existing.text });
      if (existing) notes.push(existing.message);
      const explainText = await explainPlan(plan, io);
      // gh knows what is set up already; without it every input is listed, with that caveat.
      const configured = status.ready ? configuredInputs({ repo, plan }) : undefined;
      out(renderPlan(plan, adoptionBody(plan, explainText), { notes, needed: missingInputs(options, configured, { exists: existsSync }), unsure: configured === undefined }));
      return 0;
    }

    // gh must be signed in before anything is read: say so in the one way every command does, with nothing changed.
    const status = (io.ghStatus ?? ghStatus)();
    if (!status.ready) throw new enrollment.GhAuthError(repo, status.raw ?? status.said);

    // Reads first: nothing is changed until the repository, App, pin and inputs check out.
    const info = enrollment.api(`repos/${repo}`);
    if (!info.permissions?.admin || info.archived) {
      throw new Error(`${repo} requires an owner-authenticated gh session with admin access and an active repository`);
    }
    const branch = info.default_branch;
    const existingYaml = enrollment.fileContent(repo, "factory.yaml", branch);
    let writeConfig = true;
    let kept;
    if (existingYaml !== null) {
      const existing = judgeExistingConfig(existingYaml, { repo, modules: INIT_MODULES.filter((name) => modules.includes(name)) },
        { hasWorkflow: () => enrollment.fileContent(repo, GITHUB_WORKFLOW_PATH, branch) !== null, source: `on ${branch}` });
      if (existing.kind === "missing") throw new DetectionError(existing.message);
      if (existing.kind !== "keep") {
        err(`${existing.message}\n`);
        return 1;
      }
      out(`${existing.message}\n`);
      writeConfig = false;
      kept = existing.text;
    }
    const current = enrollment.variables(repo);
    // A repository that already records its pin keeps it, unless this run names another one on purpose.
    const recorded = current.FACTORY_RUNTIME_SHA;
    const explicit = options.sha !== undefined || options.runtimeRef !== undefined;
    const pin = await initPin({ options, existing: recorded && !explicit ? { sha: recorded } : {}, moduleConfig, io, err });
    if (recorded && recorded !== pin.sha) {
      throw new Error(`${repo} already has FACTORY_RUNTIME_SHA=${recorded}, not ${pin.sha}; pin that commit with --sha ${recorded}, or update the variable first`);
    }
    const plan = planFor(pin, { keepsFactoryYaml: !writeConfig, existingYaml: kept });
    const adoptionUrl = openAdoptionPullRequest(repo);
    const bootstrap = enrollment.bootstrapFindings(repo);
    if (bootstrap) warn(`\n${bootstrapMigrationSteps(bootstrap, repo).join("\n")}\n`);
    if (current.FACTORY_PAUSED === "false") throw new Error(`Pause ${repo} (FACTORY_PAUSED=true) before changing its setup`);
    const publishSecrets = environmentSecrets(repo, "factory-publish");
    const modelSecrets = environmentSecrets(repo, "factory-model");
    const modelSecret = plan.secrets["factory-model"][0];
    if (["FACTORY_APP_KEY", "FACTORY_IDENTITIES", "FACTORY_REVIEW_KEY"].some((name) => modelSecrets.has(name)) ||
        ["OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"].some((name) => publishSecrets.has(name))) {
      throw new Error(`${repo} has credentials in the wrong environment`);
    }
    let modelKey;
    if (!modelSecrets.has(modelSecret)) {
      let path = options.modelKeyFile;
      if (!path && prompter.interactive) path = await prompter.ask(`Path to a file holding the ${modelSecret} model key: `);
      if (!path) throw new UsageError(`Pass --model-key-file PATH (the ${modelSecret} model key)`);
      modelKey = readSecretFile(path, "Model key").trim();
    }
    const owner = enrollment.api("user").login;

    const connected = await resolveApp({ options, prompter, plan, repo, out, warn, io, current, publishSecrets });
    if (!connected) return 0;
    const { app, key } = connected;
    if (key === null && !current.FACTORY_APP_ID) throw new Error("No App is configured");

    if (!options.yes && prompter.interactive) {
      const explainText = await explainPlan(plan, io, app);
      out(renderPlan(plan, adoptionBody(plan, explainText), { dryRun: false }));
      if (!/^y/i.test(await prompter.ask("Apply this plan? [y/N] "))) { out("Nothing was changed.\n"); return 0; }
    }

    out(`Setting up ${repo}:\n`);
    for (const env of plan.environments) {
      const existed = environmentExists(repo, env);
      enrollment.ensureEnvironment(repo, env, branch);
      reportStep(out, `environment ${env}`, !existed);
    }
    if (key !== null) reportStep(out, "secret FACTORY_APP_KEY", enrollment.putSecret(repo, "FACTORY_APP_KEY", "factory-publish", key));
    reportStep(out, "secret FACTORY_REVIEW_KEY",
      enrollment.putSecret(repo, "FACTORY_REVIEW_KEY", "factory-publish", () => randomBytes(32).toString("hex")));
    if (modelKey !== undefined) reportStep(out, `secret ${modelSecret}`, enrollment.putSecret(repo, modelSecret, "factory-model", modelKey));
    const wanted = {
      FACTORY_APP_ID: String(app.id), FACTORY_APP_SLUG: app.slug, FACTORY_MODEL: plan.model,
      FACTORY_RUNTIME_SHA: pin.sha, FACTORY_OWNER: owner, FACTORY_PAUSED: "true",
    };
    for (const [name, value] of Object.entries(wanted)) {
      if (current[name] === undefined) {
        enrollment.setVariable(repo, name, value);
        reportStep(out, `variable ${name}`, true);
      } else if (current[name] !== value && ["FACTORY_APP_ID", "FACTORY_APP_SLUG", "FACTORY_OWNER"].includes(name)) {
        throw new Error(`${repo} already has a different ${name}`);
      } else {
        reportStep(out, `variable ${name}`, false);
      }
    }
    if (plan.labels.length) {
      enrollment.ensureLabels(repo);
      out("  = delivery labels (created when missing)\n");
    }
    if (plan.rulesets) {
      enrollment.ensureRules(repo, enrollment.api("user").id, app.id, true);
      out("  = delivery rulesets (created when missing)\n");
    }

    let url = adoptionUrl;
    if (url) {
      out(`The adoption pull request is already open: ${url}\n`);
    } else {
      const checks = plan.modules.includes("delivery") ? ciChecks(repo, branch) : undefined;
      url = await createAdoptionPullRequest({ repo, branch, plan, writeConfig, app, io, checks });
      out(url ? `Opened the adoption pull request: ${url}\n` : "factory.yaml and the generated workflow already match the default branch; nothing to adopt.\n");
    }
    out(`The repository is paused. Review and merge the adoption pull request, then run \`mordecai try --repo ${repo}\`.\n`);
    return 0;
  } catch (error) {
    err(`mordecai init: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError && !(error instanceof DetectionError)) err(`\n${USAGE}`);
    else if (error instanceof InputFileError) err("Run mordecai init --help for options.\n");
    return error instanceof UsageError || error instanceof enrollment.GhAuthError ? 2 : 1;
  } finally {
    prompter.close();
  }
}

export default main;
