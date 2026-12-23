/**
 * Defaults a `version: 1` factory.yaml inherits from this Mordecai release.
 *
 * A module written as `{}` means "this table"; every value here is therefore
 * part of the release's behaviour and changes only with a release. The role
 * profiles and the runtime pin are the ones the repository's own factory.yaml
 * runs with, so a v1 file that enables every module is never wider.
 *
 * Pure data. The tables are deep-frozen so a caller cannot mutate the release
 * defaults by accident; normalizeConfig clones before it merges.
 */

export const BUILTIN_EXPERTS = Object.freeze([
  "ux", "security", "qa", "tester", "devops", "architecture", "sre", "product",
]);

/**
 * The vocabulary the called workflows and `scripts/daily-review/*` use for how a scheduled review publishes, by the
 * `modules.scheduledReview.publish` value that selects it. `webhook` has no runtime yet (#151): it publishes nothing
 * beyond the job summary until it does.
 */
export const PUBLISH_RUNTIME_MODE = Object.freeze({ summary: "preview", digest: "digest", issues: "issue", webhook: "preview" });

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
    review: {
      publish: "summary",
      comment: "update",
      check: "none",
      include: [],
      exclude: [],
      skip: { drafts: false, authors: [], labels: [] },
      trigger: ["opened", "ready_for_review"],
      catchUp: "off",
      minSeverity: "low",
      maxFindings: null,
      language: "en",
      limits: { reviewsPerDay: null, maxDiffLines: null },
      experts: [],
    },
    botPullRequests: { authors: ["renovate[bot]", "dependabot[bot]"], action: "review" },
    scheduledReview: {
      schedule: "17 7 * * *",
      timezone: "UTC",
      experts: ["security", "architecture"],
      publish: "digest",
      sink: { webhook: null },
      limits: { maxFindings: null },
      pauseWhenNoiseAbove: null,
    },
    triage: { mode: "advise" },
    delivery: {
      pilot: false,
      repair: true,
      conflicts: "manual",
      checks: { required: [] },
      limits: { ...DELIVERY_LIMITS },
      generatedPaths: [],
      oneWayPaths: [],
      reportFactoryDefects: false,
    },
    merge: { scope: "bots" },
    operations: { url: null, apps: [], recovery: "report" },
  },
});
