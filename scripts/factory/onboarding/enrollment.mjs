import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BOOTSTRAP_SECRETS, DELIVERY_LABELS, FACTORY_ENVIRONMENTS, bootstrapInstall, bootstrapMigrationSteps,
  moduleProblems, setupProblems } from "../doctor.mjs";
import { applyFactoryEnvOverrides, loadConfig } from "../config.mjs";
import { parseSimpleYaml } from "../factory-yaml.mjs";
import { legacyScopeWarnings } from "../modules.mjs";
import { APP_PERMISSIONS, GitHubUnreachableError, appApi, appJwt, installationProblems, installationWarnings, installUrl } from "./github-app.mjs";

const runtime = fileURLToPath(new URL("../../../", import.meta.url));
const sha = /^[a-f0-9]{40}$/;
const branchName = "codex/mordecai-enrollment";
const factoryEnvironments = FACTORY_ENVIRONMENTS;
const scopedSecrets = BOOTSTRAP_SECRETS;
const doctorFile = fileURLToPath(new URL("../doctor.mjs", import.meta.url));

/** gh's own wording when no account is signed in (or the token is rejected). */
const AUTH_FAILURE = /auth login|not logged in|not signed in|authentication (?:required|failed)|HTTP 401|bad credentials|requires authentication/i;

export function isAuthFailure(text) {
  return AUTH_FAILURE.test(String(text ?? ""));
}

/** The one message every command prints when gh cannot act for the user. `repo` may be unknown. */
export function authMessage(repo, raw) {
  const said = String(raw ?? "").replace(/\s+/g, " ").trim();
  return `gh is not signed in. Run \`gh auth login\` as an administrator of ${repo ?? "the repository"}, then run this command again.` +
    (said ? `\ngh said: ${said}` : "");
}

/** gh is not signed in. Raised by the gh runner for any call, whatever it was doing. */
export class GhAuthError extends Error {
  constructor(repo, raw) {
    super(authMessage(repo, raw));
    this.name = "GhAuthError";
    this.repo = repo;
    this.raw = raw;
  }
}

/** The OWNER/REPO a gh call is about, when its arguments say so. */
function repoOf(args) {
  const flag = args.indexOf("--repo");
  if (flag >= 0 && /^[\w-]+\/[\w.-]+$/.test(args[flag + 1] ?? "")) return args[flag + 1];
  if (args[0] === "repo" && args[1] === "clone" && /^[\w-]+\/[\w.-]+$/.test(args[2] ?? "")) return args[2];
  return args.map((arg) => /^repos\/([\w-]+\/[\w.-]+)/.exec(arg)?.[1]).find(Boolean);
}

export function gh(args, input) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"], timeout: 30_000,
      env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
    }).trim();
  } catch (error) {
    const detail = error.stderr?.toString("utf8").trim();
    // Not signed in is the same problem on every call, so say it the same way.
    // Secret operations never echo gh's text, which could sit next to a value.
    if (isAuthFailure(detail)) throw new GhAuthError(repoOf(args), args[0] === "secret" ? undefined : detail);
    if (args[0] === "secret") throw new Error(`GitHub rejected secret operation for ${args[2] ?? "the requested scope"}`);
    throw new Error(`gh ${args[0]} failed${detail ? `: ${detail}` : ""}`);
  }
}

export function api(path, method = "GET", data) {
  const args = ["api", "-H", "X-GitHub-Api-Version: 2026-03-10", "--method", method, path];
  const result = gh(data ? [...args, "--input", "-"] : args, data ? JSON.stringify(data) : undefined);
  return result ? JSON.parse(result) : null;
}

export function paged(path) {
  return JSON.parse(gh(["api", "--paginate", "--slurp", path])).flat();
}

export function repoPath(repo, path) {
  return `repos/${repo}/${path}`;
}

export function repositoryInfo(repo) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw new Error("Specify each repository as OWNER/REPO");
  const info = api(`repos/${repo}`);
  if (!info.permissions?.admin || info.archived || info.default_branch !== "main") {
    throw new Error(`${repo} requires an owner-authenticated gh session and an active main branch`);
  }
  return info;
}

export function providerSecret(model) {
  if (/^openai\/[\w.+#/-]+$/.test(model)) return "OPENAI_API_KEY";
  if (/^anthropic\/[\w.+#/-]+$/.test(model)) return "ANTHROPIC_API_KEY";
  if (/^opencode(?:-go)?\/[\w.+#/-]+$/.test(model)) return "OPENCODE_API_KEY";
  throw new Error("Choose a supported provider/model for the initial delivery");
}

export function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`git ${args[0]} failed: ${error.stderr?.toString("utf8").trim() || error.message}`);
  }
}

function defaultTree(repo) {
  const tree = api(repoPath(repo, "git/trees/main?recursive=1"));
  if (tree.truncated) throw new Error(`Cannot safely inspect the entire repository tree for ${repo}`);
  return new Set(tree.tree.map(({ path }) => path));
}

function templatePaths() {
  const gitPaths = git(runtime, ["ls-files", "-z", "--", "scripts", "tests", ".opencode", "examples", "docs/factory", ".github", "factory-kit"]);
  return [...gitPaths.split("\0").filter(Boolean), "factory.yaml", "AGENTS.md", "VISION.md"];
}

function readyForEnrollment(paths) {
  return ["factory.yaml", "AGENTS.md", "VISION.md", ".github/workflows/ci.yml",
    ".github/workflows/factory-setup.yml", "scripts/factory/trusted-handoff.ts",
    "scripts/factory/issue-attempt.ts"].every((file) => paths.has(file));
}

export function enrollmentPlan(repo, model) {
  repositoryInfo(repo);
  const paths = defaultTree(repo);
  const secret = model ? providerSecret(model) : null;
  const conflicts = readyForEnrollment(paths) ? [] : templatePaths().filter((file) => paths.has(file));
  return { repo, configMerged: readyForEnrollment(paths), conflicts, environments: factoryEnvironments,
    labels: DELIVERY_LABELS, providerSecret: secret, paused: true, automerge: false, concurrentChanges: 1 };
}

export function safeDestination(root, path, gitlinks = new Set()) {
  const segments = path.split("/");
  if (segments.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid enrollment path");
  }
  for (const [index] of segments.entries()) {
    const relative = segments.slice(0, index + 1).join("/");
    const stat = lstatSync(join(root, relative), { throwIfNoEntry: false });
    if (gitlinks.has(relative) || stat?.isSymbolicLink() ||
        (stat && (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()))) {
      throw new Error(`Unsafe enrollment path: ${relative}`);
    }
  }
  return join(root, path);
}

export function configPullRequest(repo, owner) {
  const open = JSON.parse(gh(["pr", "list", "--repo", repo, "--state", "open", "--head", branchName, "--json", "url"]));
  if (open.length) return open[0].url;
  const plan = enrollmentPlan(repo);
  if (plan.configMerged) return null;
  if (plan.conflicts.length) throw new Error(`Review existing paths before enrolling ${repo}: ${plan.conflicts.join(", ")}`);
  const directory = mkdtempSync(join(tmpdir(), "mordecai-enrollment-"));
  const cwd = join(directory, "consumer");
  try {
    gh(["repo", "clone", repo, cwd, "--", "--branch", "main"]);
    git(cwd, ["switch", "--create", branchName]);
    const gitlinks = new Set(git(cwd, ["ls-files", "--stage", "-z"]).split("\0")
      .filter((entry) => entry.startsWith("160000 ")).map((entry) => entry.split("\t")[1]));
    const targets = templatePaths().map((file) => [file, safeDestination(cwd, file, gitlinks)]);
    const ignore = safeDestination(cwd, ".gitignore", gitlinks);
    for (const [file, target] of targets) {
      if (lstatSync(target, { throwIfNoEntry: false })) {
        throw new Error(`Existing file requires an owner-reviewed integration: ${file}`);
      }
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(runtime, file), target);
    }
    const policy = execFileSync("git", ["show", "HEAD:factory.yaml"], { cwd: runtime, encoding: "utf8" });
    writeFileSync(join(cwd, "factory.yaml"), policy.replace(/^owner: .*$/m, `owner: ${owner}`));
    const additions = [".factory-context/", ".factory-handoff/", ".factory-review/", ".factory-runtime/"].join("\n");
    writeFileSync(join(cwd, ".gitignore"), `\n# Mordecai run artifacts\n${additions}\n`, { flag: "a" });
    git(cwd, ["add", "--", ...templatePaths(), ".gitignore"]);
    git(cwd, ["commit", "-m", "Enroll the repository in Mordecai"]);
    const ref = `refs/heads/${branchName}`;
    if (git(cwd, ["ls-remote", "--heads", "origin", ref])) {
      git(cwd, ["fetch", "origin", ref]);
      if (git(cwd, ["rev-parse", "FETCH_HEAD^{tree}"]) !== git(cwd, ["rev-parse", "HEAD^{tree}"])) {
        throw new Error("An existing enrollment branch requires owner review");
      }
    } else {
      git(cwd, ["push", "origin", `HEAD:${ref}`]);
    }
    return gh(["pr", "create", "--repo", repo, "--draft", "--base", "main", "--head", branchName,
      "--title", "Enroll the repository in Mordecai",
      "--body", "Review the vendored runtime and adapt repository validation before activation. Enrollment starts paused."]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function branchRules(ownerId, appId) {
  if (!Number.isSafeInteger(ownerId) || !Number.isSafeInteger(appId)) throw new Error("Expected numeric GitHub IDs");
  const common = { target: "branch", enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } } };
  return [
    { ...common, name: "Mordecai owner updates",
      // pull_request-mode bypass only permits electing bypass, so normal
      // merges stay BLOCKED ("Cannot update this protected ref"); always
      // auto-applies on sync merges. This ruleset carries only the update
      // rule — content stays gated by the required-checks ruleset, where
      // the owner may elect bypass per merge but never automatically.
      bypass_actors: [{ actor_type: "User", actor_id: ownerId, bypass_mode: "always" },
        { actor_type: "Integration", actor_id: appId, bypass_mode: "always" }],
      // GitHub drops the default update_allows_fetch_and_merge=false on
      // read-back, so the canonical expected form carries no parameters.
      rules: [{ type: "update" }] },
    // Owner-only, pull_request-mode bypass: an author can never approve
    // their own PR, so any approval-shaped gate would be unsatisfiable in
    // a single-owner repo and leave `--admin` as the only merge path.
    // pull_request mode keeps checks authoritative unless the owner
    // explicitly elects bypass for that merge; never automatic.
    { ...common, name: "Mordecai required checks",
      bypass_actors: [{ actor_type: "User", actor_id: ownerId, bypass_mode: "pull_request" }],
      rules: [
        { type: "deletion" },
        { type: "non_fast_forward" },
        { type: "pull_request", parameters: {
          required_approving_review_count: 0, dismiss_stale_reviews_on_push: true,
          require_code_owner_review: false, require_last_push_approval: false,
          required_review_thread_resolution: true, allowed_merge_methods: ["merge", "squash", "rebase"],
          // GitHub materializes these defaults on read-back; pinning them
          // keeps create/read-back identical. The extra-approval setting is
          // inert at zero required approvals (Copilot unattributed PRs only).
          required_reviewers: [], require_extra_approval_for_unattributed_changes: true,
        } },
        { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true,
          do_not_enforce_on_create: false, required_status_checks: [
            { context: "CI", integration_id: 15368 }, { context: "Factory Review", integration_id: appId },
          ] } },
      ] },
  ];
}

export function rulesMatch(expected, existing) {
  const comparable = ({ name, target, enforcement, bypass_actors, conditions, rules }) => ({
    name, target, enforcement,
    bypass: (bypass_actors ?? []).map(({ actor_id, actor_type, bypass_mode }) => [actor_type, actor_id, bypass_mode]).sort(),
    refs: conditions?.ref_name,
    rules: Object.fromEntries((rules ?? []).map(({ type, parameters }) => [type, parameters ?? {}])),
  });
  const a = comparable(expected);
  const b = comparable(existing);
  const sorted = (value) => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
    return value;
  };
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

export function ensureRules(repo, ownerId, appId, apply) {
  const list = paged(repoPath(repo, "rulesets?per_page=100"));
  for (const expected of branchRules(ownerId, appId)) {
    const matches = list.filter((rule) => rule.name === expected.name && rule.source_type === "Repository" &&
      rule.source.toLowerCase() === repo.toLowerCase());
    const endpoint = repoPath(repo, "rulesets");
    if (matches.length > 1) throw new Error(`Multiple rulesets named ${expected.name}`);
    let observed = matches.length ? api(`${endpoint}/${matches[0].id}`) : null;
    if (!observed && apply) {
      const created = api(endpoint, "POST", expected);
      observed = api(`${endpoint}/${created.id}`);
    }
    if (!observed || !rulesMatch(expected, observed)) {
      throw new Error(`${repo} requires owner verification of ruleset ${expected.name}`);
    }
  }
}

export function environmentPolicies(repo, env) {
  const endpoint = repoPath(repo, `environments/${env}`);
  const settings = api(endpoint);
  const policies = api(`${endpoint}/deployment-branch-policies`).branch_policies;
  return { settings, policies };
}

export function environmentIsMainOnly({ settings, policies }, branch = "main") {
  return settings.deployment_branch_policy?.custom_branch_policies === true &&
    settings.deployment_branch_policy?.protected_branches === false &&
    policies.length === 1 && policies[0].name === branch && policies[0].type === "branch";
}

/** Creates the environment limited to `branch` (the default branch), or verifies an existing one. */
export function ensureEnvironment(repo, env, branch = "main") {
  const endpoint = repoPath(repo, `environments/${env}`);
  let settings;
  try { settings = api(endpoint); }
  catch (error) {
    if (!/HTTP 404\b/.test(error.message)) throw error;
    settings = api(endpoint, "PUT", { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
  }
  const policy = settings.deployment_branch_policy;
  if (policy?.custom_branch_policies === true && policy.protected_branches === false) {
    const { branch_policies } = api(`${endpoint}/deployment-branch-policies`);
    if (branch_policies.length === 0) api(`${endpoint}/deployment-branch-policies`, "POST", { name: branch, type: "branch" });
  }
  if (!environmentIsMainOnly(environmentPolicies(repo, env), branch)) {
    throw new Error(`${repo}/${env} must allow only the ${branch} branch`);
  }
}

export function secretRecords(repo, env) {
  const args = ["secret", "list", "--repo", repo, "--app", "actions", "--json", "name,updatedAt"];
  return JSON.parse(gh(env ? [...args, "--env", env] : args));
}

export function secrets(repo, env) {
  return new Set(secretRecords(repo, env).map(({ name }) => name));
}

/** Sets an environment secret unless it exists; the value travels on stdin only. Returns whether it was set. */
export function putSecret(repo, name, env, value) {
  if (secrets(repo, env).has(name)) return false;
  gh(["secret", "set", name, "--repo", repo, "--env", env], typeof value === "function" ? value() : value);
  return true;
}

export function variableRecords(repo) {
  return JSON.parse(gh(["variable", "list", "--repo", repo, "--json", "name,value,updatedAt"]));
}

export function variables(repo) {
  return Object.fromEntries(variableRecords(repo).map(({ name, value }) => [name, value]));
}

export function setupIsFresh(startedAt, settings) {
  const started = Date.parse(startedAt);
  return Number.isFinite(started) && settings.every(({ updatedAt }) => {
    const changed = Date.parse(updatedAt);
    return Number.isFinite(changed) && changed <= started;
  });
}

export function setVariable(repo, name, value) {
  gh(["variable", "set", name, "--repo", repo, "--body", value]);
}

function assertSecretScopes(repo) {
  const repository = secrets(repo);
  if (scopedSecrets.some((name) => repository.has(name))) {
    throw new Error(`Move existing factory credentials into their protected environments for ${repo}`);
  }
  const publish = secrets(repo, "factory-publish");
  const model = secrets(repo, "factory-model");
  if (["FACTORY_APP_KEY", "FACTORY_IDENTITIES", "FACTORY_REVIEW_KEY"].some((name) => model.has(name)) ||
      ["OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"].some((name) => publish.has(name))) {
    throw new Error(`${repo} has credentials in the wrong environment`);
  }
  return { publish, model };
}

function applyReviewPolicy(repo, apply) {
  execFileSync(process.execPath, [join(runtime, "scripts/factory/actions-policy.mjs"), ...(apply ? ["--apply"] : [])],
    { cwd: runtime, env: { ...process.env, GH_HOST: "github.com", GITHUB_REPOSITORY: repo },
      stdio: ["ignore", "pipe", "pipe"] });
}

export function ensureLabels(repo) {
  const labels = new Set(paged(repoPath(repo, "labels?per_page=100")).map(({ name }) => name));
  for (const name of DELIVERY_LABELS) if (!labels.has(name)) {
    api(repoPath(repo, "labels"), "POST", { name, color: "4670a8" });
  }
}

/**
 * Verifies the App and its installation. `required` is the permission set the
 * enabled modules need (default: the full legacy set); extras go to `warn`.
 */
export async function enrollmentApp(repo, id, key, required = APP_PERMISSIONS, warn = console.warn) {
  const jwt = appJwt(id, key);
  const app = await appApi("app", jwt);
  if (app.id !== Number(id)) throw new Error("The private key did not resolve to the selected App");
  let installation;
  try { installation = await appApi(repoPath(repo, "installation"), jwt); }
  catch (error) {
    // No answer at all says nothing about the installation.
    if (error instanceof GitHubUnreachableError) throw error;
    throw new Error(`Select ${repo} on ${installUrl(app.slug)}. ${error.message}`);
  }
  const problems = installationProblems(app, installation, repo, required);
  if (problems.length) throw new Error(problems.join("\n"));
  for (const warning of installationWarnings(app, installation, required)) warn(warning);
  return app;
}

export function enroll(repo, { app, appKey, model, modelKey }) {
  const owner = api("user");
  const plan = enrollmentPlan(repo, model);
  const current = variables(repo);
  if (current.FACTORY_PAUSED === "false") throw new Error(`Pause ${repo} before changing its enrollment`);
  if (current.FACTORY_AUTOMERGE === "true" || current.FACTORY_AUXILIARY === "true") {
    throw new Error(`Disable automerge and auxiliary workflows before enrolling ${repo}`);
  }
  if (!current.FACTORY_PAUSED) setVariable(repo, "FACTORY_PAUSED", "true");
  if (!plan.configMerged) {
    const pr = configPullRequest(repo, owner.login);
    return { repo, configPullRequest: pr, paused: true, next: "Merge the reviewed config PR and repeat enrollment" };
  }

  const head = api(repoPath(repo, "branches/main")).commit.sha;
  const scoped = {
    FACTORY_APP_ID: String(app.id), FACTORY_APP_SLUG: app.slug, FACTORY_MODEL: model,
    FACTORY_RUNTIME_SHA: current.FACTORY_RUNTIME_SHA || head, FACTORY_OWNER: owner.login,
  };
  for (const [name, value] of Object.entries(scoped)) {
    if (current[name] && current[name] !== value) throw new Error(`${repo} already has a different ${name}`);
  }
  for (const env of factoryEnvironments) ensureEnvironment(repo, env);
  const existing = assertSecretScopes(repo);
  if (!modelKey && !existing.model.has(plan.providerSecret)) throw new Error("Supply a model key file or configure the model environment");
  ensureRules(repo, owner.id, app.id, true);
  applyReviewPolicy(repo, true);
  ensureLabels(repo);
  putSecret(repo, "FACTORY_APP_KEY", "factory-publish", appKey);
  putSecret(repo, "FACTORY_REVIEW_KEY", "factory-publish", randomBytes(32).toString("hex"));
  if (modelKey) putSecret(repo, plan.providerSecret, "factory-model", modelKey);
  for (const [name, value] of Object.entries(scoped)) if (!current[name]) setVariable(repo, name, value);
  return { repo, paused: true, ...scoped };
}

export function fileContent(repo, path, ref) {
  try {
    const file = api(repoPath(repo, `contents/${path}?ref=${encodeURIComponent(ref)}`));
    return file?.encoding === "base64" && typeof file.content === "string"
      ? Buffer.from(file.content, "base64").toString("utf8") : null;
  } catch (error) {
    if (/HTTP 404\b/.test(error.message)) return null;
    throw error;
  }
}

/** What `bootstrap.sh` leaves behind (repository secrets, a `Factory` ruleset), or null. */
export function bootstrapFindings(repo) {
  const rulesets = paged(repoPath(repo, "rulesets?per_page=100")).map(({ name }) => name);
  return bootstrapInstall({ repoSecrets: secrets(repo), rulesets });
}

/** The permissions an App installation grants this repository; needs the App's own key. */
export async function installationPermissionsFor(repo, id, key) {
  const installation = await appApi(repoPath(repo, "installation"), appJwt(id, key));
  return installation.permissions ?? null;
}

function moduleSnapshot(repo, branch, vars, config, directory, installationPermissions) {
  const environments = {};
  const scoped = {};
  for (const env of factoryEnvironments) {
    try {
      environments[env] = { exists: true, mainOnly: environmentIsMainOnly(environmentPolicies(repo, env), branch) };
      scoped[env] = [...secrets(repo, env)];
    } catch (error) {
      if (!/HTTP 404\b/.test(error.message)) throw error;
      environments[env] = { exists: false, mainOnly: false };
    }
  }
  let modelSecret = null;
  try { modelSecret = providerSecret(vars.FACTORY_MODEL ?? ""); } catch { /* reported as unsupported */ }
  // The sync check reads the generated file and factory.yaml from a scratch copy of the default branch.
  let workflowProblems;
  const workflow = fileContent(repo, ".github/workflows/mordecai.yml", branch);
  if (workflow !== null) {
    mkdirSync(join(directory, ".github/workflows"), { recursive: true });
    writeFileSync(join(directory, ".github/workflows/mordecai.yml"), workflow);
  }
  try {
    workflowProblems = JSON.parse(execFileSync(process.execPath, [doctorFile, "workflow-check", directory, JSON.stringify(vars)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch (error) {
    workflowProblems = [`Cannot check the generated workflow: ${error.stderr?.toString("utf8").trim() || error.message}`];
  }
  const snapshot = { installationPermissions, environments, secrets: scoped, modelSecret, variables: vars, workflowProblems };
  if (config.modules.delivery.enabled) {
    snapshot.labels = paged(repoPath(repo, "labels?per_page=100")).map(({ name }) => name);
    snapshot.rules = api(repoPath(repo, `rules/branches/${encodeURIComponent(branch)}`));
    snapshot.gateScript = fileContent(repo, "scripts/factory/gate.sh", branch) !== null;
  }
  return snapshot;
}

/**
 * Module-aware check for a `version: 1` repository: only what the enabled
 * modules need. Returns the repository variables, like the legacy check.
 */
function moduleDoctor(repo, branch, raw, vars, { installationPermissions } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "mordecai-doctor-"));
  try {
    writeFileSync(join(directory, "factory.yaml"), raw);
    const config = loadConfig(directory, vars);
    const snapshot = moduleSnapshot(repo, branch, vars, config, directory, installationPermissions);
    const { problems, warnings } = moduleProblems(config, snapshot);
    for (const warning of warnings) console.warn(warning);
    if (problems.length) throw new Error(problems.join("\n"));
    return vars;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The branch `mordecai init` opens its adoption pull request from. */
export const ADOPTION_BRANCH = "mordecai/adopt";

/** The open adoption pull request, or null (also when gh cannot say: the hint is best effort). */
function openAdoptionUrl(repo) {
  try {
    return JSON.parse(gh(["pr", "list", "--repo", repo, "--state", "open", "--head", ADOPTION_BRANCH, "--json", "url"]))[0]?.url ?? null;
  } catch {
    return null;
  }
}

export function doctor(repo, { installationPermissions } = {}) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw new Error("Specify each repository as OWNER/REPO");
  const info = api(`repos/${repo}`);
  if (!info.permissions?.admin || info.archived) {
    throw new Error(`${repo} requires an owner-authenticated gh session and an active repository`);
  }
  const found = bootstrapFindings(repo);
  if (found) throw new Error(bootstrapMigrationSteps(found, repo).join("\n"));
  const raw = fileContent(repo, "factory.yaml", info.default_branch);
  if (raw === null) {
    const url = openAdoptionUrl(repo);
    throw new Error(`factory.yaml is not on ${info.default_branch}. Merge the adoption pull request${url ? ` (${url})` : ""} or run ` +
      `mordecai init --module <m> --repo ${repo} --sha <commit> --runtime PATH`);
  }
  const parsed = parseSimpleYaml(raw);
  // A legacy file keeps working; say what version 1 and the conversion would refuse in it.
  for (const message of legacyScopeWarnings(parsed)) console.warn(`warning: ${message}`);
  if (parsed?.version === 1) {
    return moduleDoctor(repo, info.default_branch, raw, variables(repo), { installationPermissions });
  }
  repositoryInfo(repo);
  if (!readyForEnrollment(defaultTree(repo))) throw new Error(`${repo} has no merged bootstrap`);
  const vars = variables(repo);
  const owner = api("user");
  if (!vars.FACTORY_RUNTIME_SHA || !sha.test(vars.FACTORY_RUNTIME_SHA) ||
      !/^\d+$/.test(vars.FACTORY_APP_ID ?? "") || !vars.FACTORY_APP_SLUG || vars.FACTORY_OWNER !== owner.login ||
      vars.FACTORY_AUTOMERGE === "true" || vars.FACTORY_AUXILIARY === "true") {
    throw new Error("Enrollment variables are missing or unsafe for the pilot");
  }
  const comparison = api(repoPath(repo, `compare/${vars.FACTORY_RUNTIME_SHA}...main`));
  if (!["identical", "ahead"].includes(comparison.status)) throw new Error("The pinned runtime must be on main");
  for (const env of factoryEnvironments) {
    if (!environmentIsMainOnly(environmentPolicies(repo, env))) throw new Error(`${env} must allow only main`);
  }
  const { publish, model } = assertSecretScopes(repo);
  if (!publish.has("FACTORY_APP_KEY") || !publish.has("FACTORY_REVIEW_KEY") || !model.has(providerSecret(vars.FACTORY_MODEL))) {
    throw new Error("Required credentials are missing from the protected environments");
  }
  ensureRules(repo, owner.id, Number(vars.FACTORY_APP_ID), false);
  const pinned = api(repoPath(repo, `contents/factory.yaml?ref=${vars.FACTORY_RUNTIME_SHA}`));
  if (pinned.encoding !== "base64" || typeof pinned.content !== "string") {
    throw new Error("The runtime pin does not contain a readable factory policy");
  }
  const config = applyFactoryEnvOverrides(parseSimpleYaml(Buffer.from(pinned.content, "base64").toString("utf8")), vars);
  const problems = setupProblems(config, api(repoPath(repo, "rules/branches/main")), vars.FACTORY_APP_ID);
  if (problems.length) throw new Error(problems.join("\n"));
  const policyFile = join(runtime, "scripts/factory/actions-policy.mjs");
  const policy = JSON.parse(execFileSync(process.execPath, [policyFile], { cwd: runtime,
    env: { ...process.env, GH_HOST: "github.com", GITHUB_REPOSITORY: repo }, encoding: "utf8" }));
  if (policy.action !== "unchanged") throw new Error("Apply the trusted review event policy");
  return vars;
}

export function startSetupCheck(repo) {
  // factory-setup.yml is not a module job, so it is never routed through the
  // generated caller (scripts/factory/dispatch.mjs): dispatched by its own name.
  return gh(["workflow", "run", "factory-setup.yml", "--repo", repo, "--ref", "main"]);
}

export function activate(repo, issue, setupRun) {
  const vars = doctor(repo);
  if (!/^[1-9]\d*$/.test(issue) || !/^[1-9]\d*$/.test(setupRun)) throw new Error("Specify a pilot issue and successful setup run ID");
  if (vars.FACTORY_PAUSED === "false" && vars.FACTORY_PILOT_ISSUE === issue) return { repo, issue, active: true };
  if (vars.FACTORY_PAUSED !== "true") throw new Error("Activation requires a paused installation");
  const run = api(repoPath(repo, `actions/runs/${setupRun}`));
  const jobs = api(repoPath(repo, `actions/runs/${setupRun}/jobs?per_page=100`)).jobs;
  const main = api(repoPath(repo, "branches/main")).commit.sha;
  const relevantVariables = new Set(["FACTORY_APP_ID", "FACTORY_APP_SLUG", "FACTORY_MODEL", "FACTORY_RUNTIME_SHA", "FACTORY_OWNER"]);
  const settings = [
    ...variableRecords(repo).filter(({ name }) => relevantVariables.has(name)),
    ...secretRecords(repo, "factory-publish").filter(({ name }) => name === "FACTORY_APP_KEY" || name === "FACTORY_REVIEW_KEY"),
    ...secretRecords(repo, "factory-model").filter(({ name }) => name === providerSecret(vars.FACTORY_MODEL)),
  ];
  if (!setupIsFresh(run.run_started_at, settings)) throw new Error("Run setup again after changing the runtime or credentials");
  if (run.path !== ".github/workflows/factory-setup.yml" || run.head_branch !== "main" ||
      run.head_sha !== main || run.event !== "workflow_dispatch" || run.conclusion !== "success" ||
      !jobs.some(({ name, conclusion }) => name === "model" && conclusion === "success") ||
      jobs.filter(({ name, conclusion }) => name.startsWith("doctor (") && conclusion === "success").length !== 9) {
    throw new Error("Run factory setup on the current main and verify all roles and model configuration");
  }
  const target = api(repoPath(repo, `issues/${issue}`));
  if (target.state !== "open" || target.pull_request) throw new Error("Select an open issue for the pilot");
  if (target.labels.some(({ name }) => name === "ready-for-agent")) {
    throw new Error("Select an unoffered pilot issue and apply its owner offer after activation");
  }
  setVariable(repo, "FACTORY_PILOT_ISSUE", issue);
  setVariable(repo, "FACTORY_PAUSED", "false");
  const applied = variables(repo);
  if (applied.FACTORY_PAUSED !== "false" || applied.FACTORY_PILOT_ISSUE !== issue) {
    throw new Error("Activation did not match read-back");
  }
  return { repo, issue, active: true };
}
