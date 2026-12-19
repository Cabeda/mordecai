/**
 * Defaults a `version: 1` factory.yaml inherits from this Mordecai release.
 *
 * A module written as `{}` means "this table"; every value here is therefore
 * part of the release's behaviour and changes only with a release. The role
 * profiles and the runtime pin are copied from the repository's own
 * factory.yaml, so a v1 file that enables every module resolves to the same
 * authority as the legacy shape — never wider.
 *
 * Pure data. The tables are deep-frozen so a caller cannot mutate the release
 * defaults by accident; normalizeConfig clones before it merges.
 */

export const BUILTIN_EXPERTS = Object.freeze([
  "ux", "security", "qa", "tester", "devops", "architecture", "sre", "product",
]);

export const ROLE_NAMES = Object.freeze([
  "orchestrator", "implementer", "repairer", "integrator", "reviewer", "merger", "janitor", "operator", "sweeper",
]);

/** Repository-level limits a delivery module starts from. */
export const DELIVERY_LIMITS = Object.freeze({
  concurrentChanges: 1,
  attemptsPerTask: 3,
  issuesPerDay: 2,
  riskLabels: Object.freeze([]),
});

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export const RELEASE_DEFAULTS = deepFreeze({
  identity: "master",
  identities: { master: { login: "mordecai-factory[bot]" } },
  roles: {
    orchestrator: { permissions: { issues: "write" } },
    implementer: { permissions: { contents: "write", pull_requests: "write", issues: "write" } },
    repairer: { permissions: { contents: "write", pull_requests: "write", issues: "write", actions: "read" } },
    integrator: { permissions: { contents: "write", pull_requests: "write", issues: "write", actions: "read" } },
    reviewer: { permissions: { contents: "read", pull_requests: "write", issues: "read", checks: "write" } },
    merger: { permissions: { contents: "write", pull_requests: "write", issues: "read" } },
    janitor: { permissions: { contents: "write", pull_requests: "write", issues: "write" } },
    operator: { permissions: { issues: "write", actions: "read" } },
    sweeper: { permissions: { contents: "read", pull_requests: "write", issues: "write" } },
  },
  experts: { orchestratorPrompt: ".opencode/prompts/daily-orchestrator.md" },
  runtime: {
    opencode: "2.4.5",
    browser: "0.45.0",
    modelChain: ["opencode-go/muse-ember-1.1-free", "opencode-go/deepseek-v4.1-flash"],
    compaction: { keepTokens: 16000, buffer: "15%" },
  },
  limits: { ...DELIVERY_LIMITS },
  workspace: { generatedPaths: [] },
  modules: {
    pullRequestReview: { skills: [] },
    dailyReview: { schedule: "17 7 * * *", timezone: "UTC", experts: [...BUILTIN_EXPERTS], publish: "digest" },
    delivery: {
      intake: "off",
      merge: "manual",
      conflicts: "manual",
      checks: { required: [] },
      limits: { ...DELIVERY_LIMITS },
      generatedPaths: [],
      oneWayPaths: [],
    },
    operations: { url: null, apps: [], recovery: "report" },
  },
});
