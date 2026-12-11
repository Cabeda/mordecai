import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, resolveRole } from "./config.mjs";

export const DELIVERY_LABELS = ["ready-for-agent", "factory:review", "factory:blocked", "needs-human"];

export function setupProblems(config, rules, appId) {
  const problems = [];
  for (const role of Object.keys(config.roles)) resolveRole(config, role);
  if (!rules.some((rule) => rule.type === "pull_request") ||
      !rules.some((rule) => rule.type === "update")) {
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
  if (!checks.some((check) => check.context === "Factory Review" && check.integration_id === Number(appId))) {
    problems.push("Require Factory Review from the configured Reviewer App on the default branch");
  }
  const cap = config.limits?.concurrentChanges;
  if (config.autonomy?.mergeTwoWayDoors || !(Number.isInteger(cap) && cap >= 1)) {
    problems.push("Bootstrap requires manual merges and at least one active change");
  }
  return problems;
}

function main() {
  const { GITHUB_REPOSITORY, DEFAULT_BRANCH, REVIEWER_APP_ID, FACTORY_REVIEW_KEY } = process.env;
  if (!GITHUB_REPOSITORY || !DEFAULT_BRANCH || !REVIEWER_APP_ID) throw new Error("Missing GitHub setup context");
  const gh = (...args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8" }));
  const rules = gh(`repos/${GITHUB_REPOSITORY}/rules/branches/${encodeURIComponent(DEFAULT_BRANCH)}`);
  const problems = setupProblems(loadConfig(), rules, REVIEWER_APP_ID);
  const labels = gh("--paginate", "--slurp", `repos/${GITHUB_REPOSITORY}/labels`).flat().map((label) => label.name);
  for (const label of DELIVERY_LABELS) if (!labels.includes(label)) problems.push(`Create the ${label} label`);
  if ((FACTORY_REVIEW_KEY ?? "").length < 32) problems.push("Configure a separate repository review signing key");
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  else console.log("App permissions, labels, protected branch and review signing are configured.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
