import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { requireRepository } from "./repository.mjs";

/**
 * The generated consumer workflow (`mordecai sync`) gets its own policy, never
 * an extra path in the trusted review policy: one policy has one event list,
 * so adding the caller there would widen the events `factory-reviewer.yml`
 * may run on. Applied only with `--consumer`, so Mordecai's own policy (the
 * default) is unchanged.
 */
export const CONSUMER_WORKFLOW = ".github/workflows/mordecai.yml";
export const CONSUMER_POLICY_NAME = "Mordecai generated workflow";
/** Every event `mordecai sync` can put in the generated caller's `on:`. */
export const CONSUMER_EVENTS = Object.freeze([
  "check_suite", "issue_comment", "issues", "pull_request", "pull_request_review", "pull_request_target",
  "repository_dispatch", "schedule", "workflow_dispatch", "workflow_run",
]);

export function validate(policy) {
  const paths = policy.conditions?.workflow_path?.include;
  if (!Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length ||
      paths.some(path => !/^\.github\/workflows\/[a-z\d][a-z\d-]*\.yml$/.test(path)) ||
      !Array.isArray(policy.conditions.workflow_path.exclude) || policy.conditions.workflow_path.exclude.length) {
    throw new Error("Policy requires explicit workflow paths, without wildcards or exclusions");
  }
  if (!policy.name?.trim() || policy.enforcement !== "active" ||
      policy.rules?.length !== 1 || policy.rules[0].type !== "restrict_action_events") {
    throw new Error("Policy must contain one active event restriction");
  }
  const events = policy.rules[0].parameters?.allowed_events;
  if (!Array.isArray(events) || !events.includes("pull_request_target") || events.some(event => !/^[a-z_]+$/.test(event))) {
    throw new Error("Policy requires explicit event names including pull_request_target");
  }
}

/**
 * The consumer policy for the generated caller. `events` narrows it to the
 * triggers the enabled modules use; it may not name an event the generator
 * cannot emit. Without pull_request_target no policy is needed at all, and
 * `validate` refuses one.
 */
export function consumerPolicy(events = CONSUMER_EVENTS) {
  const unknown = events.filter(event => !CONSUMER_EVENTS.includes(event));
  if (unknown.length) throw new Error(`Consumer policy cannot allow ${unknown.join(", ")}`);
  const policy = {
    name: CONSUMER_POLICY_NAME,
    enforcement: "active",
    conditions: { workflow_path: { include: [CONSUMER_WORKFLOW], exclude: [] } },
    rules: [{ type: "restrict_action_events", parameters: { allowed_events: [...new Set(events)].sort() } }],
  };
  validate(policy);
  return policy;
}

function comparable(policy) {
  return JSON.stringify({
    name: policy.name, enforcement: policy.enforcement,
    include: [...(policy.conditions?.workflow_path?.include ?? [])].sort(),
    exclude: [...(policy.conditions?.workflow_path?.exclude ?? [])].sort(),
    events: [...(policy.rules?.[0]?.parameters?.allowed_events ?? [])].sort(),
  });
}

function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply" && arg !== "--consumer")) {
    throw new Error("Usage: node scripts/factory/actions-policy.mjs [--consumer] [--apply]");
  }
  const desired = args.includes("--consumer")
    ? consumerPolicy()
    : JSON.parse(readFileSync(new URL("../../.github/factory-actions-policy.json", import.meta.url), "utf8"));
  validate(desired);
  const repo = requireRepository();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Invalid GITHUB_REPOSITORY");
  const base = `repos/${repo}/actions/policies`;
  const gh = (endpoint, extra = [], input) => JSON.parse(execFileSync("gh", ["api", endpoint,
    "-H", "X-GitHub-Api-Version: 2026-03-10", ...extra], {
    encoding: "utf8", input: input ? JSON.stringify(input) : undefined, stdio: ["pipe", "pipe", "pipe"],
  }));
  const matches = gh(base, ["--paginate", "--slurp"]).flatMap(page => page.policies).filter(policy => policy.name === desired.name);
  if (matches.length > 1) throw new Error("Multiple matching policies; review them before applying");
  const existing = matches[0];
  if (existing && existing.source_type !== "Repository") throw new Error("Cannot replace an inherited policy");
  if (existing && (!Number.isInteger(existing.id) || existing.id < 1)) throw new Error("Invalid policy ID");
  const current = existing && gh(`${base}/${existing.id}`);
  if (current && (current.rules?.length !== 1 || current.rules[0].type !== "restrict_action_events")) {
    throw new Error("Existing policy has additional restrictions; review manually");
  }
  const action = !current ? "create" : comparable(current) === comparable(desired) ? "unchanged" : "update";
  if (!args.includes("--apply") || action === "unchanged") {
    console.log(JSON.stringify({ action, id: existing?.id, policy: desired }));
    return;
  }
  const result = gh(current ? `${base}/${existing.id}` : base,
    ["--method", current ? "PUT" : "POST", "--input", "-"], desired);
  const observed = gh(`${base}/${result.id}`);
  if (comparable(observed) !== comparable(desired)) throw new Error("Applied policy did not match read-back");
  console.log(JSON.stringify({ action, id: result.id, verified: true }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
