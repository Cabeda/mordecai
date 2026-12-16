import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { blockedLabel, loadConfig, readyLabel, resolveRole } from "./config.mjs";

export const DELIVERY_LABELS = [readyLabel(), "factory:review", blockedLabel(), "needs-human"];

export function setupProblems(config, rules, appId, doctorRole = "reviewer") {
  const problems = [];
  for (const role of Object.keys(config.roles)) resolveRole(config, role);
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

function main() {
  const { GITHUB_REPOSITORY, DEFAULT_BRANCH, REVIEWER_APP_ID, FACTORY_REVIEW_KEY, FACTORY_DOCTOR_ROLE } = process.env;
  if (!GITHUB_REPOSITORY || !DEFAULT_BRANCH || !REVIEWER_APP_ID) throw new Error("Missing GitHub setup context");
  // The matrix mints one identity per job. The signing key belongs to the
  // reviewer App; the feedback checks must read the implementer App, because
  // that is the role the delivery mint and the detector use.
  const role = FACTORY_DOCTOR_ROLE ?? "reviewer";
  const gh = (...args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8" }));
  const rules = gh(`repos/${GITHUB_REPOSITORY}/rules/branches/${encodeURIComponent(DEFAULT_BRANCH)}`);
  const config = loadConfig();
  const problems = setupProblems(config, rules, REVIEWER_APP_ID, role);
  const labels = gh("--paginate", "--slurp", `repos/${GITHUB_REPOSITORY}/labels`).flat().map((label) => label.name);
  for (const label of DELIVERY_LABELS) if (!labels.includes(label)) problems.push(`Create the ${label} label`);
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
