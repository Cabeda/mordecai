import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { blockedLabel, loadConfig, readyLabel, resolveRole } from "./config.mjs";
import { appPermissions } from "./modules.mjs";
import { permissionExtras, permissionShortfalls } from "./onboarding/github-app.mjs";

export const DELIVERY_LABELS = [readyLabel(), "factory:review", blockedLabel(), "needs-human"];

/** The two protected environments every module install uses. */
export const FACTORY_ENVIRONMENTS = ["factory-publish", "factory-model"];
/** Repository variables every module install needs; FACTORY_PAUSED and FACTORY_OWNER are checked by their users. */
export const REQUIRED_VARIABLES = ["FACTORY_APP_ID", "FACTORY_APP_SLUG", "FACTORY_MODEL", "FACTORY_RUNTIME_SHA"];
/** Credentials `bootstrap.sh` stored at repository level, where any workflow can read them. */
export const BOOTSTRAP_SECRETS = ["FACTORY_APP_KEY", "FACTORY_IDENTITIES", "FACTORY_REVIEW_KEY",
  "OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
const GENERATED_WORKFLOW = ".github/workflows/mordecai.yml";

/** A config read from a `version: 1` factory.yaml. Legacy configs keep every existing check. */
export function isModuleConfig(config) {
  return config?.version === 1 && config.modules !== undefined;
}

export function setupProblems(config, rules, appId, doctorRole = "reviewer") {
  const problems = [];
  for (const role of Object.keys(config.roles)) resolveRole(config, role);
  // Review modules need no ruleset, label or change cap: only delivery merges
  // and so only delivery needs the protected default branch.
  if (isModuleConfig(config) && !config.modules.delivery.enabled) return problems;
  // Steady-state protection: pull requests plus either the restrict-updates
  // rule or both the deletion and non-fast-forward guards (the shard form the
  // live rulesets use).
  const hasType = (type) => rules.some((rule) => rule.type === type);
  const updatesRestricted = hasType("update") || (hasType("deletion") && hasType("non_fast_forward"));
  if (!hasType("pull_request") || !updatesRestricted) {
    problems.push("Require pull requests and restrict default branch updates to the owner or repository administrators");
  }
  // Single-bot deadlock (dropped in the bootstrap rewrite, restored): a
  // shared implementer/reviewer identity can never be natively approved by
  // its own App, so any required approval count deadlocks delivery.
  const sharedReview = resolveRole(config, "implementer").identity === resolveRole(config, "reviewer").identity;
  if (sharedReview && rules.some((rule) => rule.type === "pull_request" &&
      (rule.parameters?.required_approving_review_count > 0 || rule.parameters?.require_last_push_approval))) {
    problems.push("Single-bot operation requires native approval count zero and last-push approval disabled in every applicable ruleset");
  }
  const checks = rules.flatMap((rule) => rule.parameters?.required_status_checks ?? []);
  if (!checks.some((check) => check.context === "CI" && check.integration_id === 15368)) {
    problems.push("Require CI from GitHub Actions on the default branch");
  }
  // Only the reviewer leg holds the reviewer App's id: the implementer leg
  // mints its own App, and comparing the check to it would fail a correct
  // split-identity setup.
  if (doctorRole === "reviewer" &&
      !checks.some((check) => check.context === "Factory Review" && check.integration_id === Number(appId))) {
    problems.push("Require Factory Review from the configured Reviewer App on the default branch");
  }
  const cap = config.limits?.concurrentChanges;
  if (!(Number.isInteger(cap) && cap >= 1)) {
    problems.push("Bootstrap requires at least one active change");
  }
  // Opt-in feedback is dead without the grant; the runtime only warns, so
  // setup is the one place an owner can see it before the first real defect.
  if (config.feedback?.reportFactoryDefects === true &&
      !["write", "admin"].includes(config.roles?.implementer?.permissions?.discussions)) {
    problems.push("feedback.reportFactoryDefects requires discussions: write on the implementer role");
  }
  return problems;
}

/** The three owner actions, minus the role profile check in setupProblems. */
export function feedbackProblems(config, permissions, repository) {
  const problems = [];
  const warnings = [];
  if (config.feedback?.reportFactoryDefects !== true) return { problems, warnings };
  // The role profile is not enough: factory-token requests every role
  // permission, and GitHub rejects the mint when the App lacks the grant.
  // An unreadable installation is a problem, not a warning: a green setup
  // check must not hide a mint that fails on the next delivery.
  if (!permissions) problems.push("Could not read the App installation permissions");
  else if (!["write", "admin"].includes(permissions.discussions)) {
    problems.push("Grant the App installation discussions: write before enabling feedback.reportFactoryDefects");
  }
  if (!repository || !("hasDiscussionsEnabled" in repository)) {
    problems.push("Could not read the repository Discussions settings");
  } else if (!repository.hasDiscussionsEnabled) {
    warnings.push("feedback.reportFactoryDefects is on but Discussions are disabled");
  } else if (!repository.discussionCategories?.nodes?.some((category) => category.name === "Factory feedback")) {
    warnings.push('feedback.reportFactoryDefects is on but the "Factory feedback" discussion category is missing');
  }
  return { problems, warnings };
}

/**
 * What a module install needs, given a snapshot of the repository.
 *
 * `snapshot`: `installationPermissions` ({scope: level}; null when unreadable, undefined when not checked),
 * `environments` ({name: {exists, mainOnly}}), `secrets` ({"factory-publish": names,
 * "factory-model": names}), `modelSecret` (the provider secret FACTORY_MODEL
 * needs, or null), `variables`, `workflowProblems`, and for delivery `labels`,
 * `rules`, `gateScript`. Pure: the caller gathers the snapshot.
 * @returns {{ problems: string[], warnings: string[] }}
 */
export function moduleProblems(config, snapshot) {
  const problems = [];
  const warnings = [];
  const modules = config.modules;
  const required = appPermissions(modules);
  if (snapshot.installationPermissions === undefined) {
    // Reading an installation needs the App's own key, which a plain `gh` session lacks.
    warnings.push("The App installation permissions were not verified; pass the App key file to check them");
  } else if (!snapshot.installationPermissions) {
    problems.push("Could not read the App installation permissions; install the App on this repository");
  } else {
    for (const shortfall of permissionShortfalls(required, snapshot.installationPermissions)) {
      problems.push(`The App installation requires ${shortfall}`);
    }
    const extras = permissionExtras(required, snapshot.installationPermissions);
    if (extras.length) warnings.push(`The App installation grants more than the enabled modules need (${extras.join(", ")})`);
  }
  for (const name of FACTORY_ENVIRONMENTS) {
    const environment = snapshot.environments?.[name];
    if (!environment?.exists) problems.push(`Create the ${name} environment`);
    else if (!environment.mainOnly) problems.push(`${name} must allow only the default branch`);
  }
  const publish = new Set(snapshot.secrets?.["factory-publish"] ?? []);
  const model = new Set(snapshot.secrets?.["factory-model"] ?? []);
  for (const name of ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"]) {
    if (!publish.has(name)) problems.push(`Set the ${name} secret in the factory-publish environment`);
  }
  if (!snapshot.modelSecret) problems.push("FACTORY_MODEL names no supported provider/model");
  else if (!model.has(snapshot.modelSecret)) problems.push(`Set the ${snapshot.modelSecret} secret in the factory-model environment`);
  const vars = snapshot.variables ?? {};
  for (const name of REQUIRED_VARIABLES) if (!vars[name]) problems.push(`Set the ${name} variable`);
  if (vars.FACTORY_APP_ID && !/^\d+$/.test(vars.FACTORY_APP_ID)) problems.push("FACTORY_APP_ID must be the numeric App ID");
  if (vars.FACTORY_RUNTIME_SHA && !/^[a-f0-9]{40}$/.test(vars.FACTORY_RUNTIME_SHA)) {
    problems.push("FACTORY_RUNTIME_SHA must be a full commit SHA");
  }
  problems.push(...(snapshot.workflowProblems ?? []));
  if (modules.delivery.enabled) {
    const labels = new Set(snapshot.labels ?? []);
    for (const label of DELIVERY_LABELS) if (!labels.has(label)) problems.push(`Create the ${label} label`);
    if (!snapshot.gateScript && !(modules.delivery.requiredChecks?.length > 0)) {
      problems.push("Configure Gate 1: add scripts/factory/gate.sh or modules.delivery.checks.required");
    }
    if (!snapshot.rules) problems.push("Could not read the default branch rules");
    else problems.push(...setupProblems(config, snapshot.rules, vars.FACTORY_APP_ID ?? 0));
  }
  return { problems, warnings };
}

/**
 * Checks the generated workflow in `dir` against its factory.yaml by running
 * `mordecai sync --check` in-process. Never touches the network: a pin that
 * cannot be read from the file is reported instead of resolved, and the pin is
 * not fetched to see whether it accepts workflow_call (`--no-verify-pin`): this is a drift check.
 * @returns {Promise<string[]>}
 */
export async function workflowProblems(dir, { env = {} } = {}) {
  if (!existsSync(join(dir, GENERATED_WORKFLOW))) {
    return [`${GENERATED_WORKFLOW} is missing: merge the adoption pull request or run \`mordecai sync\``];
  }
  const { main: sync } = await import("./sync/cli.mjs");
  let stderr = "";
  const code = await sync(["--check", "--forge", "github", "--no-verify-pin"], {
    cwd: dir, stdout: () => {}, stderr: (text) => { stderr += text; },
    loadConfig: (cwd) => loadConfig(cwd, env),
    git: () => ({ status: 1, stdout: "", stderr: "offline" }),
  });
  if (code === 0) return [];
  if (code === 1) return [`${GENERATED_WORKFLOW} is out of date: run \`mordecai sync\` and commit the result`];
  const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  // A module the file runs but factory.yaml no longer enables: sync would remove it, so the preview refuses. Say what
  // is wrong, not what sync warned about on the way.
  const removed = lines.flatMap((line) => /^warning: (\w+) is enabled in \S+ but not in factory\.yaml; this sync removes it$/.exec(line)?.[1] ?? []);
  if (removed.length > 0) {
    return [`${GENERATED_WORKFLOW} still runs ${removed.join(", ")}, which factory.yaml no longer enables; ` +
      `re-enable ${removed.length === 1 ? "it" : "them"} in factory.yaml, or remove ${removed.length === 1 ? "it" : "them"} from the workflow with \`mordecai sync --yes\``];
  }
  // Notes and warnings come first on stderr; the error is the first line that is neither.
  const error = lines.find((line) => !/^(?:note|warning):/.test(line)) ?? "mordecai sync failed";
  return [`Cannot check ${GENERATED_WORKFLOW}: ${error.replace(/^mordecai sync: /, "")}`];
}

/**
 * A `bootstrap.sh` install keeps credentials in repository secrets and a
 * `Factory` ruleset. Returns what was found, or null for any other install.
 * @param {{ repoSecrets?: Iterable<string>, rulesets?: Iterable<string> }} found
 */
export function bootstrapInstall({ repoSecrets = [], rulesets = [] }) {
  const secrets = [...repoSecrets].filter((name) => BOOTSTRAP_SECRETS.includes(name));
  const ruleset = [...rulesets].includes("Factory");
  return secrets.length || ruleset ? { secrets, ruleset } : null;
}

export function bootstrapMigrationSteps(found, repo) {
  const lines = [
    `${repo} looks like a bootstrap.sh install (${[
      found.secrets.length ? `repository secrets ${found.secrets.join(", ")}` : null,
      found.ruleset ? "a 'Factory' ruleset" : null,
    ].filter(Boolean).join("; ")}).`,
    "bootstrap.sh is deprecated; doctor checks the environment-based install that `mordecai init` creates.",
    "To migrate:",
    `  1. Run \`mordecai init --repo ${repo} --module <pullRequestReview|dailyReview|delivery> --app-id ID --key-file PATH --model-key-file PATH\`.`,
    "     It stores the credentials in the factory-publish and factory-model environments and opens an adoption pull request.",
    "  2. Merge the adoption pull request, then run `mordecai doctor` again.",
  ];
  let step = 3;
  if (found.secrets.length) {
    lines.push(`  ${step++}. Delete the repository-level copies so pull request code cannot read them:`);
    for (const name of found.secrets) lines.push(`       gh secret delete ${name} --repo ${repo}`);
  }
  if (found.ruleset) {
    lines.push(`  ${step}. Remove the 'Factory' ruleset (Settings > Rules) once the new setup is verified; delivery installs get the`,
      "     'Mordecai owner updates' and 'Mordecai required checks' rulesets instead.");
  }
  return lines;
}

async function main() {
  const { GITHUB_REPOSITORY, DEFAULT_BRANCH, REVIEWER_APP_ID, FACTORY_REVIEW_KEY, FACTORY_DOCTOR_ROLE } = process.env;
  if (!GITHUB_REPOSITORY || !DEFAULT_BRANCH || !REVIEWER_APP_ID) throw new Error("Missing GitHub setup context");
  // The matrix mints one identity per job. The signing key belongs to the
  // reviewer App; the feedback checks must read the implementer App, because
  // that is the role the delivery mint and the detector use.
  const role = FACTORY_DOCTOR_ROLE ?? "reviewer";
  const gh = (...args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8" }));
  const config = loadConfig();
  // A review-only module install has no ruleset or delivery labels to check.
  const delivery = !isModuleConfig(config) || config.modules.delivery.enabled;
  const rules = delivery ? gh(`repos/${GITHUB_REPOSITORY}/rules/branches/${encodeURIComponent(DEFAULT_BRANCH)}`) : [];
  const problems = setupProblems(config, rules, REVIEWER_APP_ID, role);
  if (delivery) {
    const labels = gh("--paginate", "--slurp", `repos/${GITHUB_REPOSITORY}/labels`).flat().map((label) => label.name);
    for (const label of DELIVERY_LABELS) if (!labels.includes(label)) problems.push(`Create the ${label} label`);
  }
  if (isModuleConfig(config)) problems.push(...await workflowProblems(process.cwd(), { env: process.env }));
  if (role === "reviewer" && (FACTORY_REVIEW_KEY ?? "").length < 32) {
    problems.push("Configure a separate repository review signing key");
  }
  if (role === "implementer" && config.feedback?.reportFactoryDefects === true) {
    const [owner, name] = GITHUB_REPOSITORY.split("/");
    const query = "query($o:String!,$n:String!){repository(owner:$o,name:$n){hasDiscussionsEnabled discussionCategories(first:100){nodes{name}}}}";
    let permissions = null;
    let repository = null;
    try {
      // `GET /installation` accepts an installation token; the per-repo
      // endpoint needs an App JWT, which this job does not hold.
      permissions = gh("installation").permissions;
    } catch (error) {
      console.warn(`Could not verify the App installation: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      repository = gh("graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`).data.repository;
    } catch (error) {
      console.warn(`Could not verify Discussions: ${error instanceof Error ? error.message : String(error)}`);
    }
    const feedback = feedbackProblems(config, permissions, repository);
    problems.push(...feedback.problems);
    for (const warning of feedback.warnings) console.warn(warning);
  }
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  else console.log("App permissions, labels, protected branch and review signing are configured.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // `doctor.mjs workflow-check DIR [VARS_JSON]`: the synchronous callers (enrollment's doctor) run
  // the in-process check through a child process and read its JSON result.
  const run = process.argv[2] === "workflow-check"
    ? workflowProblems(process.argv[3], { env: JSON.parse(process.argv[4] ?? "{}") })
      .then((found) => console.log(JSON.stringify(found)))
    : main();
  run.catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
