import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyFactoryEnvOverrides, customExpertWarnings, loadConfig, resolveRole, triageMode } from "../scripts/factory/config.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import {
  appPermissions, ConfigV1Error, cronProblem, GRANTABLE_SCOPES, isV1, modulePermissions, MODULE_NAMES, normalizeConfig,
  notYetActive, NOT_YET_ACTIVE, rolesEnabledByOverrides, V1_KEYS, validateConfigV1,
} from "../scripts/factory/modules.mjs";
import { explain } from "../scripts/factory/cli/explain.mjs";
import { BUILTIN_EXPERTS, PUBLISH_RUNTIME_MODE, RELEASE_DEFAULTS, ROLE_NAMES } from "../scripts/factory/release-defaults.mjs";
import { permissionExceeds, roleEnabled } from "../scripts/factory/role-permissions.mjs";
import { ConfigError, readConfig } from "../factory-kit/src/config.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

// loadConfig runs in-process here; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const at = (path: string) => join(ROOT, path);
const REVIEW_ONLY = at("examples/v1/review-only.factory.yaml");
const FULL = at("examples/v1/full.factory.yaml");
const WEB_APP_V1 = at("examples/v1/web-app.factory.yaml");
const V1_EXAMPLES = [REVIEW_ONLY, FULL, WEB_APP_V1];

const load = (file: string, env: Record<string, string> = {}): any => loadConfig(file, env);
const v1 = (body: Record<string, unknown>) => ({ version: 1, ...body });
const issuesOf = (raw: unknown) => validateConfigV1(raw);

/** Assert a problem is reported at exactly `path`, with a message matching `message`. */
function expectIssue(raw: unknown, path: string, message: RegExp) {
  const issues = issuesOf(raw);
  const hit = issues.find((issue: { path: string; message: string }) => issue.path === path);
  assert.ok(hit, `no issue at ${path}; got ${JSON.stringify(issues)}`);
  assert.match(hit.message, message);
  assert.throws(() => normalizeConfig(raw), (error: any) => error instanceof ConfigV1Error && error.message.includes(`${path}: `));
}

const permissionsOf = (config: any) => Object.fromEntries(ROLE_NAMES.map((role) => [role, config.roles[role].permissions]));

test("v1 is detected by `version: 1` only", () => {
  assert.equal(isV1({ version: 1 }), true);
  for (const value of [undefined, null, 0, 2, "1", { version: "1" }, { version: 2 }, [], { modules: {} }]) {
    assert.equal(isV1(value), false);
  }
  assert.throws(() => normalizeConfig({ modules: {} }), /version/);
});

test("a review-only file gives permissions to the reviewer and no other role", () => {
  const config = load(REVIEW_ONLY);
  assert.equal(config.version, 1);
  const permissions = permissionsOf(config);
  assert.deepEqual(permissions.reviewer, { contents: "read", pull_requests: "write", issues: "read", checks: "write" });
  for (const role of ROLE_NAMES.filter((name) => name !== "reviewer")) assert.deepEqual(permissions[role], {}, role);
  assert.deepEqual(Object.keys(config.roles), [...ROLE_NAMES]);
  assert.deepEqual(config.modules.review, { enabled: true, ...RELEASE_DEFAULTS.modules.review });
  for (const name of MODULE_NAMES.filter((entry) => entry !== "review")) assert.equal(config.modules[name].enabled, false, name);
  assert.equal(config.autonomy.mergeTwoWayDoors, false);
  assert.equal(config.operations, undefined);
  assert.deepEqual(appPermissions(config.modules), { contents: "read", pull_requests: "write", issues: "read", checks: "write" });
});

test("disabled roles keep their entry, so resolveRole and every bot-login list keep working", () => {
  const config = load(REVIEW_ONLY);
  for (const role of ROLE_NAMES) {
    assert.deepEqual(resolveRole(config, role), { identity: "master", login: "mordecai-factory[bot]" });
  }
  // The token action's ceiling check skips an empty profile and mints nothing it requests:
  // a request for any scope of a disabled role is refused.
  assert.equal(Object.keys(config.roles.merger.permissions).length, 0);
  assert.equal(config.roles.merger.permissions.contents, undefined);
  assert.equal(permissionExceeds("read", "read"), false);
});

test("the full example resolves every module, setting and override", () => {
  const config = load(FULL);
  assert.equal(config.owner, "your-github-login");
  assert.deepEqual(config.model, { endpoint: "https://llm-gateway.example.com/v1", tokenFrom: "LLM_TOKEN" });
  assert.deepEqual(config.budget, { monthlyUsd: 20, until: "monthly", onExceed: "pause" });
  assert.deepEqual(config.labels, { finding: "type::bug", digest: "type::report", ready: "ready-for-agent" });
  assert.equal(config.runtime.repository, "example-org/mordecai-mirror");
  assert.deepEqual(config.forge, { gitlab: { host: "gitlab.example.com", componentPath: "platform/mordecai" } });
  assert.deepEqual(config.inbox, { mention: ["your-github-login"] });
  assert.deepEqual(config.trust, { autoPromote: false });
  assert.deepEqual(config.modules.review, {
    enabled: true, publish: "summary", comment: "update", check: "none", include: ["services/payments/**"], exclude: ["**/*.lock", "**/generated/**"],
    skip: { drafts: true, authors: ["renovate[bot]"], labels: ["no-ai-review"] }, trigger: ["opened", "ready_for_review"], catchUp: "off",
    minSeverity: "medium", maxFindings: 5, language: "en", limits: { reviewsPerDay: 20, maxDiffLines: 1500 }, experts: ["security"],
  });
  assert.deepEqual(config.modules.botPullRequests, { enabled: true, authors: ["renovate[bot]", "dependabot[bot]"], action: "review" });
  assert.deepEqual(config.modules.scheduledReview, {
    enabled: true, schedule: "0 8 * * 1", timezone: "Europe/Lisbon", experts: ["security", "architecture"], publish: "digest",
    sink: { webhook: null }, limits: { maxFindings: 5 }, pauseWhenNoiseAbove: 0.5,
  });
  assert.deepEqual(config.modules.triage, { enabled: true, mode: "advise" });
  assert.deepEqual(config.modules.merge, { enabled: true, scope: "twoWayDoors" });
  assert.deepEqual(config.experts, { orchestratorPrompt: ".opencode/prompts/daily-orchestrator.md", lenses: ["security", "architecture"] });
  assert.deepEqual(config.autonomy, { triageMode: "advise", promoteIssues: false, mergeTwoWayDoors: true, resolveConflicts: false });
  assert.deepEqual(config.delivery, { requiredChecks: ["CI"], oneWayPaths: ["db/migrations/"] });
  assert.deepEqual(config.limits, { concurrentChanges: 1, attemptsPerTask: 3, issuesPerDay: 2, riskLabels: ["database"] });
  assert.deepEqual(config.workspace, { generatedPaths: ["dist/schema.d.ts"] });
  assert.deepEqual(config.operations, { url: "https://app.example.com/api/health", apps: ["web"], recovery: "report" });
  assert.deepEqual(config.feedback, { reportFactoryDefects: false });
  const permissions = permissionsOf(config);
  assert.deepEqual(permissions.merger, RELEASE_DEFAULTS.roles.merger.permissions, "scope: twoWayDoors grants the merger");
  assert.deepEqual(permissions.orchestrator, { issues: "write" }, "digest and triage both write issues");
  assert.deepEqual(permissions.sweeper, { contents: "read", pull_requests: "read", issues: "write" });
  assert.deepEqual(permissions.operator, { issues: "write", actions: "read" });
  assert.equal(config.sources["modules.scheduledReview.schedule"], "file");
  assert.equal(config.sources["model.endpoint"], "file");
  assert.equal(config.sources["overrides.roles.sweeper.permissions.pull_requests"], "file");
});

test("sources say where each resolved value came from", () => {
  const config = load(REVIEW_ONLY);
  assert.equal(config.sources["modules.review.enabled"], "file");
  assert.equal(config.sources["modules.review.publish"], "default");
  assert.equal(config.sources["modules.scheduledReview.enabled"], "default");
  assert.equal(config.sources["modules.scheduledReview.schedule"], "default");
  assert.equal(config.sources["modules.delivery.conflicts"], "default");
  assert.equal(config.sources["modules.merge.enabled"], "default");
  assert.equal(config.sources["modules.delivery.limits.concurrentChanges"], "default");
  assert.equal(config.sources["modules.delivery.checks.required"], "default");
  assert.equal(config.sources["modules.operations.recovery"], "default");
  const partial = normalizeConfig(v1({ owner: "acme", modules: { scheduledReview: { publish: "summary" } } }));
  assert.equal(partial.sources.owner, "file");
  assert.equal(partial.sources["modules.scheduledReview.publish"], "file");
  assert.equal(partial.sources["modules.scheduledReview.timezone"], "default");
  for (const value of Object.values(partial.sources)) assert.ok(value === "file" || value === "default");
});

test("env overrides still apply on v1 and are recorded as sources", () => {
  const config = load(FULL, {
    FACTORY_MODEL: "opencode-go/deepseek-v4.1-flash",
    FACTORY_CONCURRENT_CHANGES: "7",
    FACTORY_APP_SLUG: "acme-mordecai",
    FACTORY_OWNER: "acme",
    FACTORY_RISK_LABELS: "db, infra",
  });
  // FACTORY_MODEL replaces the head; it equalled the second chain entry, which is deduplicated.
  assert.deepEqual(config.runtime.modelChain, ["opencode-go/deepseek-v4.1-flash"]);
  assert.equal(load(REVIEW_ONLY, { FACTORY_MODEL: "acme/big-model" }).runtime.modelChain[0], "acme/big-model");
  assert.equal(config.limits.concurrentChanges, 7);
  assert.equal(config.modules.delivery.limits.concurrentChanges, 7, "the modules view reports effective limits");
  assert.deepEqual(config.limits.riskLabels, ["db", "infra"]);
  assert.equal(config.identities.master.login, "acme-mordecai[bot]");
  assert.equal(resolveRole(config, "reviewer").login, "acme-mordecai[bot]");
  assert.equal(config.owner, "acme");
  assert.equal(config.sources["modules.delivery.limits.concurrentChanges"], "env");
  assert.equal(config.sources["overrides.runtime.modelChain"], "env");
  assert.equal(config.sources["identities.master.login"], "env");
  assert.equal(config.sources.owner, "env");
  assert.throws(() => load(FULL, { FACTORY_APP_SLUG: "Bad Slug" }), /FACTORY_APP_SLUG/);
  assert.throws(() => load(FULL, { FACTORY_CONCURRENT_CHANGES: "0" }), /FACTORY_CONCURRENT_CHANGES/);
  const bare = load(REVIEW_ONLY, { FACTORY_MODEL: "deepseek-v4.1-flash", FACTORY_ISSUES_PER_DAY: "0", FACTORY_ATTEMPTS_PER_TASK: "4" });
  assert.equal(bare.runtime.modelChain[0], "opencode-go/deepseek-v4.1-flash");
  assert.equal(bare.limits.issuesPerDay, 0);
  assert.equal(bare.limits.attemptsPerTask, 4);
  // The release defaults themselves are never mutated by an override.
  assert.equal(RELEASE_DEFAULTS.runtime.modelChain[0], "opencode-go/muse-ember-1.1-free");
  assert.equal(RELEASE_DEFAULTS.limits.concurrentChanges, 1);
});

test("loading a file twice yields independent configs", () => {
  const first = load(FULL);
  first.roles.reviewer.permissions.contents = "write";
  first.runtime.modelChain.push("x/y");
  const second = load(FULL);
  assert.equal(second.roles.reviewer.permissions.contents, "read");
  assert.equal(second.runtime.modelChain.length, 2);
});

test("unknown keys suggest a close allowed key (edit distance 2), and only then", () => {
  const near = issuesOf(v1({ modules: { delivery: { repai: true } } }));
  assert.match(near.find((i: any) => i.path === "modules.delivery.repai")!.message, /did you mean "repair"\?/);
  const top = issuesOf(v1({ modulez: {} }));
  assert.match(top.find((i: any) => i.path === "modulez")!.message, /did you mean "modules"\?/);
  // Two edits (a transposition) still suggest; three do not.
  const two = issuesOf(v1({ modules: { delivery: { reapir: true } }, modulse: {} }));
  assert.match(two.find((i: any) => i.path === "modules.delivery.reapir")!.message, /did you mean "repair"\?/);
  assert.match(two.find((i: any) => i.path === "modulse")!.message, /did you mean "modules"\?/);
  const three = issuesOf(v1({ modules: { delivery: { rxpxxr: true } }, modulesxxx: {} }));
  assert.doesNotMatch(three.find((i: any) => i.path === "modules.delivery.rxpxxr")!.message, /did you mean/);
  assert.doesNotMatch(three.find((i: any) => i.path === "modulesxxx")!.message, /did you mean/);
  const far = issuesOf(v1({ modules: { delivery: { zzzzzzzz: 1 } } }));
  assert.doesNotMatch(far.find((i: any) => i.path === "modules.delivery.zzzzzzzz")!.message, /did you mean/);
});

test("an unsupported version is an error, and so is a file with no version", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-v1-"));
  try {
    const file = join(dir, "factory.yaml");
    writeFileSync(file, "version: 2\nmodules:\n  review: {}\n");
    assert.throws(() => loadConfig(file, {}), /Unsupported factory config version: 2/);
    writeFileSync(file, 'version: "1"\n');
    assert.throws(() => loadConfig(file, {}), /Unsupported factory config version/);
    writeFileSync(file, "version: 0\n");
    assert.throws(() => loadConfig(file, {}), /Unsupported factory config version: 0/);
    // No version, or `version:` with no value: refused, with the line to add. There is no older shape to read.
    for (const text of ["modules:\n  review: {}\n", "version:\nmodules:\n  review: {}\n", "identity: master\nroles: {}\n"]) {
      writeFileSync(file, text);
      assert.throws(() => loadConfig(file, {}), (error: Error) => /^factory\.yaml needs a `version: 1` line/.test(error.message), JSON.stringify(text));
    }
    writeFileSync(file, "version: 1\nmodules:\n  review: {}\n");
    assert.equal(loadConfig(file, {}).version, 1);
    writeFileSync(join(dir, "factory.json"), JSON.stringify({ version: 1, modules: { review: {} } }));
    assert.equal(loadConfig(join(dir, "factory.json"), {}).modules.review.enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the keys of the old shape and the old module names are errors that say where the key went", () => {
  for (const key of ["identity", "identities", "roles", "autonomy", "limits", "workspace", "delivery", "operations", "feedback"]) {
    expectIssue(v1({ [key]: key === "identity" ? "master" : {} }), key, /not a key in version 1/);
  }
  expectIssue(v1({ runtime: { modelChain: ["a/b"] } }), "runtime.modelChain", /moved to overrides\.runtime\.modelChain/);
  expectIssue(v1({ modules: { pullRequestReview: {} } }), "modules.pullRequestReview", /renamed to review; the old name is not accepted/);
  expectIssue(v1({ modules: { dailyReview: {} } }), "modules.dailyReview", /renamed to scheduledReview; the old name is not accepted/);
  expectIssue(v1({ modules: { delivery: { intake: "handle" } } }), "modules.delivery.intake", /moved to modules\.triage\.mode/);
  expectIssue(v1({ modules: { delivery: { merge: "twoWayDoors" } } }), "modules.delivery.merge", /moved to modules\.merge\.scope/);
  // No alias: the renamed module is not enabled by the old name.
  assert.throws(() => normalizeConfig(v1({ modules: { pullRequestReview: {} } })), ConfigV1Error);
});

test("tools, skills, a role model and the custom-expert map are rejected, pointing at #157", () => {
  for (const [raw, path] of [
    [v1({ tools: { t: { type: "mcp", url: "https://a.example", tokenFrom: "A_B" } } }), "tools"],
    [v1({ skills: [".agents/skills/x"] }), "skills"],
    [v1({ modules: { review: { skills: [".agents/skills/x"] } } }), "modules.review.skills"],
    [v1({ overrides: { roles: { reviewer: { model: "opencode-go/x" } } } }), "overrides.roles.reviewer.model"],
  ] as const) {
    expectIssue(raw, path, /#157/);
  }
  expectIssue(v1({ experts: { api: { instructions: "docs/api.md" } } }), "experts", /\.mordecai\/experts\/<name>\.md/);
  expectIssue(v1({ experts: { api: { instructions: "docs/api.md" } } }), "experts", /#159/);
});

test("the web-app example resolves to the policy its header describes", () => {
  const config = load(WEB_APP_V1, { FACTORY_APP_SLUG: "web-app-factory" });
  assert.deepEqual(config.autonomy, { triageMode: "handle", promoteIssues: true, mergeTwoWayDoors: true, resolveConflicts: true });
  assert.equal(triageMode(config), "handle");
  assert.deepEqual(config.limits, { concurrentChanges: 3, attemptsPerTask: 10, issuesPerDay: 6, riskLabels: ["database"] });
  assert.deepEqual(config.experts.lenses, ["ux", "architecture", "qa", "tester", "security", "devops", "sre", "product"]);
  assert.equal(config.modules.scheduledReview.publish, "issues");
  assert.deepEqual(config.operations, { url: "https://app.example.com/api/health", apps: ["app", "app-scheduler"], recovery: "restart-once" });
  // The App identity is a deployment value (FACTORY_APP_SLUG), not part of the policy.
  assert.equal(config.identities.master.login, "web-app-factory[bot]");
  assert.equal(load(WEB_APP_V1).identities.master.login, "mordecai-factory[bot]");
});

test("the release runtime pin and role profiles equal what the repository's own factory.yaml runs with", () => {
  const root = load(at("factory.yaml"));
  assert.deepEqual(RELEASE_DEFAULTS.runtime, root.runtime);
  assert.deepEqual(RELEASE_DEFAULTS.identities, root.identities);
  assert.deepEqual(RELEASE_DEFAULTS.roles, root.roles);
});

test("the repository's own factory.yaml keeps the policy its legacy file had", () => {
  const root = load(at("factory.yaml"));
  assert.deepEqual(root.limits, { concurrentChanges: 10, concurrentReviews: 10, attemptsPerTask: 10, issuesPerDay: 100, riskLabels: [] });
  assert.deepEqual(root.autonomy, { triageMode: "off", promoteIssues: false, mergeTwoWayDoors: false, resolveConflicts: false });
  assert.deepEqual(root.experts, { orchestratorPrompt: ".opencode/prompts/daily-orchestrator.md", lenses: ["security", "qa", "tester", "devops"] });
  assert.deepEqual(root.workspace, { generatedPaths: [] });
  assert.equal(root.modules.scheduledReview.publish, "issues");
  assert.equal(root.operations, undefined);
  for (const role of ROLE_NAMES) assert.equal(roleEnabled(root, role), true, `${role} keeps its permissions`);
  assert.deepEqual(rolesEnabledByOverrides(root), ["merger", "operator"]);
});

test("every example parses with the runtime's dependency-free parser and validates", () => {
  for (const file of V1_EXAMPLES) {
    const raw = parseSimpleYaml(readFileSync(file, "utf8"));
    assert.deepEqual(issuesOf(raw), [], file);
    assert.equal(readConfig(file).version, 1);
  }
});

test("modulePermissions and appPermissions union for every combination of modules", () => {
  const need: Record<string, Record<string, string>> = {
    review: { contents: "read", pull_requests: "write", issues: "read", checks: "write" },
    scheduledWrite: { issues: "write" },
    scheduledSummary: { issues: "read" },
    triage: { issues: "write" },
    delivery: { contents: "write", pull_requests: "write", issues: "write", checks: "write", actions: "read" },
    operations: { issues: "write", actions: "read" },
    merger: { contents: "write", pull_requests: "write", issues: "read" },
  };
  const rank: Record<string, number> = { read: 1, write: 2 };
  const union = (...parts: Record<string, string>[]) => {
    const out: Record<string, string> = {};
    for (const part of parts) for (const [scope, level] of Object.entries(part)) if (!out[scope] || rank[level] > rank[out[scope]]) out[scope] = level;
    return out;
  };
  for (let mask = 0; mask < 32; mask++) {
    for (const publish of ["digest", "summary"]) {
      for (const scope of ["bots", "twoWayDoors"]) {
        const modules: Record<string, unknown> = {};
        const parts: Record<string, string>[] = [];
        if (mask & 1) { modules.review = {}; parts.push(need.review); }
        if (mask & 2) { modules.scheduledReview = { publish }; parts.push(publish === "summary" ? need.scheduledSummary : need.scheduledWrite); }
        if (mask & 4) { modules.delivery = {}; parts.push(need.delivery); }
        if (mask & 8) { modules.operations = { url: "https://example.com/health" }; parts.push(need.operations); }
        if (mask & 16) { modules.triage = {}; parts.push(need.triage); }
        // Merging needs review: only add the merge module where the file would be valid.
        const merges = Boolean(mask & 5);
        if (merges) modules.merge = { scope };
        if (merges && scope === "twoWayDoors") parts.push(need.merger);
        const config = normalizeConfig(v1({ modules }));
        const label = `${mask}/${publish}/${scope}`;
        assert.deepEqual(appPermissions(config.modules), union(...parts), label);
        assert.deepEqual(permissionsOf(config), modulePermissions(config.modules), label);
        assert.equal(Object.keys(config.roles.merger.permissions).length > 0, merges && scope === "twoWayDoors", `merger ${label}`);
        assert.equal(Object.keys(config.roles.reviewer.permissions).length > 0, Boolean(mask & 5), `reviewer ${label}`);
        assert.equal(Object.keys(config.roles.operator.permissions).length > 0, Boolean(mask & 8), `operator ${label}`);
        assert.equal(Object.keys(config.roles.orchestrator.permissions).length > 0, Boolean(mask & 18), `orchestrator ${label}`);
        // Triage holds issues: write and nothing else.
        if (mask === 16) assert.deepEqual(config.roles.orchestrator.permissions, { issues: "write" });
      }
    }
  }
  assert.deepEqual(appPermissions(normalizeConfig(v1({})).modules), {});
});

test("triage holds issues: write and nothing else, whatever else is on", () => {
  const triage = normalizeConfig(v1({ modules: { triage: { mode: "handle" } } }));
  assert.deepEqual(permissionsOf(triage).orchestrator, { issues: "write" });
  assert.deepEqual(appPermissions(triage.modules), { issues: "write" });
  for (const role of ROLE_NAMES.filter((name) => name !== "orchestrator")) assert.deepEqual(permissionsOf(triage)[role], {}, role);
  assert.equal(triage.autonomy.triageMode, "handle");
  assert.equal(triage.autonomy.promoteIssues, true);
  // A summary-only scheduled review holds issues: read; triage raises it to write.
  const both = normalizeConfig(v1({ modules: { scheduledReview: { publish: "summary" }, triage: {} } }));
  assert.deepEqual(permissionsOf(both).orchestrator, { issues: "write" });
  assert.deepEqual(permissionsOf(normalizeConfig(v1({ modules: { scheduledReview: { publish: "summary" } } }))).orchestrator, { issues: "read" });
  // Without modules.triage nothing offers issues.
  assert.equal(normalizeConfig(v1({ modules: { delivery: {} } })).autonomy.triageMode, "off");
  assert.equal(triageMode(normalizeConfig(v1({ modules: { triage: {} } }))), "advise");
});

test("v1 settings map onto the internal autonomy, limits and checks", () => {
  const config = normalizeConfig(v1({
    modules: {
      review: {},
      triage: { mode: "handle" },
      merge: { scope: "twoWayDoors" },
      delivery: {
        conflicts: "resolve", checks: { required: ["CI / a", "CI / b"] },
        limits: { concurrentChanges: 2, concurrentReviews: 4, issuesPerDay: 0 }, generatedPaths: ["gen/**"], reportFactoryDefects: true,
      },
    },
    overrides: { limits: { attemptsPerTask: 9 } },
  }));
  assert.deepEqual(config.autonomy, { triageMode: "handle", promoteIssues: true, mergeTwoWayDoors: true, resolveConflicts: true });
  assert.deepEqual(config.limits, { concurrentChanges: 2, attemptsPerTask: 9, issuesPerDay: 0, riskLabels: [], concurrentReviews: 4 });
  assert.deepEqual(config.delivery.requiredChecks, ["CI / a", "CI / b"]);
  assert.deepEqual(config.feedback, { reportFactoryDefects: true });
  assert.equal(config.sources["overrides.limits.attemptsPerTask"], "file");
  assert.equal(config.sources["modules.delivery.limits.attemptsPerTask"], "default");
  assert.deepEqual(permissionsOf(config).merger, { contents: "write", pull_requests: "write", issues: "read" });
  const plain = normalizeConfig(v1({ modules: { delivery: {} } }));
  assert.deepEqual(plain.autonomy, { triageMode: "off", promoteIssues: false, mergeTwoWayDoors: false, resolveConflicts: false });
  assert.deepEqual(plain.feedback, { reportFactoryDefects: false });
});

test("a scope-bots merge asks for no merge authority, and merging needs review", () => {
  const bots = normalizeConfig(v1({ modules: { review: {}, merge: {} } }));
  assert.equal(bots.modules.merge.scope, "bots");
  assert.equal(bots.autonomy.mergeTwoWayDoors, false);
  assert.deepEqual(permissionsOf(bots).merger, {});
  assert.equal(normalizeConfig(v1({ modules: { delivery: {}, merge: { scope: "twoWayDoors" } } })).autonomy.mergeTwoWayDoors, true, "delivery runs review");
  expectIssue(v1({ modules: { merge: {} } }), "modules.merge", /merging needs review/);
  expectIssue(v1({ modules: { merge: { scope: "everything" } } }), "modules.merge.scope", /bots, twoWayDoors/);
  expectIssue(v1({ modules: { review: {}, botPullRequests: { action: "merge-when-green" } } }), "modules.botPullRequests.action", /needs modules\.merge/);
  assert.deepEqual(issuesOf(v1({ modules: { review: {}, merge: {}, botPullRequests: { action: "merge-when-green" } } })), []);
});

test("overrides merge last: runtime, per-role model and owner grants", () => {
  const config = normalizeConfig(v1({
    modules: { review: {}, scheduledReview: {} },
    overrides: {
      runtime: { modelChain: ["a/b", "c/d"], compaction: { keepTokens: 8000 } },
      roles: { orchestrator: { permissions: { discussions: "write", issues: "none" } }, reviewer: { permissions: { checks: "none" } } },
    },
  }));
  assert.deepEqual(config.runtime.modelChain, ["a/b", "c/d"]);
  assert.deepEqual(config.runtime.compaction, { keepTokens: 8000, buffer: "15%" });
  assert.equal(config.runtime.opencode, RELEASE_DEFAULTS.runtime.opencode);
  assert.deepEqual(config.roles.orchestrator.permissions, { discussions: "write" });
  assert.deepEqual(config.roles.reviewer.permissions, { contents: "read", pull_requests: "write", issues: "read" });
  assert.equal(config.sources["overrides.roles.orchestrator.permissions.discussions"], "file");
});

test("a custom expert name is accepted by shape and not run", () => {
  const config = normalizeConfig(v1({ modules: { scheduledReview: { experts: ["api-compat", "security"] } } }));
  // The runtime lens list has agents behind every name: a custom expert is accepted, not run, so it is not in it (yet).
  assert.deepEqual(config.experts.lenses, ["security"]);
  assert.deepEqual(config.modules.scheduledReview.experts, ["api-compat", "security"], "the file's own list is kept");
  assert.equal(BUILTIN_EXPERTS.length, 8);
  // explain lists the custom one as not executed, and never among the experts that run.
  const text = explain(config, { release: "v1.6.0" });
  assert.match(text, /^ {2}Experts {6}security$/m);
  assert.match(text, /^ {15}api-compat: custom, \.mordecai\/experts\/api-compat\.md; accepted, not yet active \(#159\)$/m);
  assert.doesNotMatch(text, /Experts +api-compat|security, api-compat|api-compat, security/);
  const onlyCustom = normalizeConfig(v1({ modules: { scheduledReview: { experts: ["api-compat"] } } }));
  assert.deepEqual(onlyCustom.experts.lenses, []);
  assert.match(explain(onlyCustom, { release: "v1.6.0" }), /^ {2}Experts {6}none run yet/m);
  // Only the shape of the name is checked: the file is not looked up.
  for (const bad of ["Bad", "a", "x_y", "9a", "UPPER", "with space"]) {
    expectIssue(v1({ modules: { scheduledReview: { experts: [bad] } } }), "modules.scheduledReview.experts[0]", /expert name/);
    expectIssue(v1({ modules: { review: { experts: [bad] } } }), "modules.review.experts[0]", /expert name/);
  }
  assert.deepEqual(issuesOf(v1({ modules: { review: { experts: ["security", "api-v2", "my-expert-3"] } } })), []);
  // A custom name that is also a built-in name is the built-in.
  assert.deepEqual(normalizeConfig(v1({ modules: { scheduledReview: { experts: ["qa"] } } })).experts.lenses, ["qa"]);
});

test("a module key with no value says to write {}", () => {
  const nulls = parseSimpleYaml("version: 1\nmodules:\n  scheduledReview:\n  review: {}\n");
  expectIssue(nulls, "modules.scheduledReview", /\{\}/);
  expectIssue(parseSimpleYaml("version: 1\nmodules:\n"), "modules", /\{\}/);
  expectIssue(parseSimpleYaml("version: 1\nmodules:\n  delivery:\n    checks:\n"), "modules.delivery.checks", /\{\}/);
  expectIssue(parseSimpleYaml("version: 1\nmodel:\n"), "model", /endpoint and tokenFrom/);
  expectIssue(parseSimpleYaml("version: 1\nbudget:\n"), "budget", /monthlyUsd/);
  expectIssue(parseSimpleYaml("version: 1\noverrides:\n"), "overrides", /\{\}/);
  expectIssue(v1({ modules: { delivery: true } }), "modules.delivery", /map/);
  expectIssue(v1({ modules: { delivery: [] } }), "modules.delivery", /map/);
});

test("unknown keys are errors that name their path", () => {
  expectIssue(v1({ surprise: 1 }), "surprise", /unknown key/);
  expectIssue(v1({ modules: { bogus: {} } }), "modules.bogus", /unknown key/);
  expectIssue(v1({ modules: { delivery: { merg: "manual" } } }), "modules.delivery.merg", /unknown key/);
  expectIssue(v1({ modules: { delivery: { checks: { all: [] } } } }), "modules.delivery.checks.all", /unknown key/);
  expectIssue(v1({ modules: { delivery: { limits: { speed: 1 } } } }), "modules.delivery.limits.speed", /unknown key/);
  expectIssue(v1({ model: { endpoint: "https://a.example", tokenFrom: "A_B", extra: 1 } }), "model.extra", /unknown key/);
  expectIssue(v1({ modules: { review: { skip: { colour: 1 } } } }), "modules.review.skip.colour", /unknown key/);
  expectIssue(v1({ forge: { github: {} } }), "forge.github", /unknown key/);
  expectIssue(v1({ overrides: { other: {} } }), "overrides.other", /unknown key/);
  expectIssue(v1({ overrides: { runtime: { node: "24.0.0" } } }), "overrides.runtime.node", /unknown key/);
  expectIssue(v1({ overrides: { roles: { reviewer: { color: "red" } } } }), "overrides.roles.reviewer.color", /unknown key/);
});

test("owner is a GitHub login", () => {
  assert.deepEqual(issuesOf(v1({ owner: "owner" })), [], "owner is allowed in v1");
  expectIssue(v1({ owner: "not a login" }), "owner", /login/);
});

test("model.tokenFrom must be a secret name, never a value or a reserved secret; the endpoint is an https URL", () => {
  const model = (extra: Record<string, unknown>) => v1({ model: { endpoint: "https://llm.example.com/v1", tokenFrom: "LLM_TOKEN", ...extra } });
  assert.deepEqual(issuesOf(model({})), []);
  for (const value of ["ghp_abc123SECRETvalue", "service_token", "9TOKEN", "TOKEN VALUE", "", 42]) {
    expectIssue(model({ tokenFrom: value }), "model.tokenFrom", /secret NAME/);
  }
  expectIssue(model({ tokenFrom: "FACTORY_APP_KEY" }), "model.tokenFrom", /FACTORY_/);
  expectIssue(model({ tokenFrom: "GITHUB_TOKEN" }), "model.tokenFrom", /GITHUB_/);
  expectIssue(model({ endpoint: "http://llm.example.com/v1" }), "model.endpoint", /https/);
  expectIssue(model({ endpoint: "https://user:pw@llm.example.com/v1" }), "model.endpoint", /credentials/);
  expectIssue(model({ endpoint: "https://llm.example.com/v1?key=abc" }), "model.endpoint", /query/);
  expectIssue(model({ endpoint: "not a url" }), "model.endpoint", /https/);
  expectIssue(v1({ model: { endpoint: "https://llm.example.com/v1" } }), "model.tokenFrom", /required/);
  expectIssue(v1({ model: { tokenFrom: "LLM_TOKEN" } }), "model.endpoint", /required/);
});

test("budget needs a positive monthlyUsd; until and onExceed are enumerations", () => {
  const budget = (extra: Record<string, unknown>) => v1({ budget: { monthlyUsd: 20, ...extra } });
  assert.deepEqual(issuesOf(budget({})), []);
  assert.deepEqual(issuesOf(v1({ budget: { monthlyUsd: 0.5, until: "quota", onExceed: "pause" } })), []);
  const config = normalizeConfig(budget({}));
  assert.deepEqual(config.budget, { monthlyUsd: 20, until: "monthly", onExceed: "pause" }, "until and onExceed default");
  assert.equal(config.sources["budget.until"], "default");
  for (const bad of [0, -1, "20", Number.NaN, null]) expectIssue(v1({ budget: { monthlyUsd: bad } }), "budget.monthlyUsd", /./);
  expectIssue(v1({ budget: {} }), "budget.monthlyUsd", /required/);
  expectIssue(budget({ until: "weekly" }), "budget.until", /quota, monthly/);
  expectIssue(budget({ onExceed: "stop" }), "budget.onExceed", /pause/);
});

test("labels map logical names to your own, scoped GitLab labels included", () => {
  assert.deepEqual(issuesOf(v1({ labels: { finding: "type::bug", digest: "type::report", ready: "ready-for-agent", blocked: "on hold" } })), []);
  assert.deepEqual(normalizeConfig(v1({ labels: { finding: "type::bug" } })).labels, { finding: "type::bug" });
  expectIssue(v1({ labels: { finding: "a,b" } }), "labels.finding", /label name/);
  expectIssue(v1({ labels: { finding: "" } }), "labels.finding", /label name/);
  expectIssue(v1({ labels: { finding: "x".repeat(256) } }), "labels.finding", /label name/);
  expectIssue(v1({ labels: { mystery: "x" } }), "labels.mystery", /unknown key/);
  assert.equal(normalizeConfig(v1({})).labels, undefined, "no labels key, no labels");
});

test("runtime.repository, forge.gitlab, inbox and trust are validated", () => {
  assert.equal(normalizeConfig(v1({ runtime: { repository: "example-org/mordecai-mirror" } })).runtime.repository, "example-org/mordecai-mirror");
  assert.equal(normalizeConfig(v1({})).runtime.repository, undefined);
  for (const bad of ["no-slash", "a/b/c", "https://github.com/a/b", "", 3]) expectIssue(v1({ runtime: { repository: bad } }), "runtime.repository", /owner\/name/);
  assert.deepEqual(issuesOf(v1({ forge: { gitlab: { host: "gitlab.example.com:8443", componentPath: "platform/tools/mordecai" } } })), []);
  expectIssue(v1({ forge: { gitlab: { host: "https://gitlab.example.com" } } }), "forge.gitlab.host", /host name/);
  expectIssue(v1({ forge: { gitlab: { host: "gitlab.example.com/x" } } }), "forge.gitlab.host", /host name/);
  expectIssue(v1({ forge: { gitlab: { componentPath: "mordecai" } } }), "forge.gitlab.componentPath", /group\/project/);
  expectIssue(v1({ forge: { gitlab: { componentPath: "../x/y" } } }), "forge.gitlab.componentPath", /group\/project/);
  assert.deepEqual(normalizeConfig(v1({ inbox: { mention: ["your-login", "example-org/maintainers"] } })).inbox, { mention: ["your-login", "example-org/maintainers"] });
  assert.deepEqual(normalizeConfig(v1({ inbox: {} })).inbox, { mention: [] }, "nobody by default");
  expectIssue(v1({ inbox: { mention: ["@someone"] } }), "inbox.mention[0]", /login/);
  expectIssue(v1({ inbox: { mention: ["a", "a"] } }), "inbox.mention", /duplicates/);
  assert.deepEqual(normalizeConfig(v1({ trust: {} })).trust, { autoPromote: false });
  assert.deepEqual(normalizeConfig(v1({ trust: { autoPromote: false } })).trust, { autoPromote: false });
  expectIssue(v1({ trust: { autoPromote: true } }), "trust.autoPromote", /must be false/);
  expectIssue(v1({ trust: { autoPromote: "no" } }), "trust.autoPromote", /false/);
});

test("review controls are validated and default to the quiet choices", () => {
  const defaults = normalizeConfig(v1({ modules: { review: {} } })).modules.review;
  assert.deepEqual(defaults, { enabled: true, ...RELEASE_DEFAULTS.modules.review });
  assert.equal(defaults.publish, "summary");
  assert.equal(defaults.comment, "update");
  assert.equal(defaults.check, "none");
  assert.equal(defaults.catchUp, "off");
  const review = (extra: Record<string, unknown>) => v1({ modules: { review: extra } });
  assert.deepEqual(issuesOf(review({
    publish: "comment", comment: "none", check: "neutral", include: ["a/**", "b/"], exclude: ["**/*.lock"],
    skip: { drafts: true, authors: ["renovate[bot]", "maintainer"], labels: ["no-ai-review", "type::skip"] },
    trigger: ["opened", "ready_for_review", "push", "manual", "label:ai-review"], catchUp: "hourly", minSeverity: "high", maxFindings: 3,
    language: "pt-PT", limits: { reviewsPerDay: 5, maxDiffLines: 400 }, experts: ["security", "custom-one"],
  })), []);
  expectIssue(review({ publish: "silent" }), "modules.review.publish", /summary, comment/);
  expectIssue(review({ comment: "edit" }), "modules.review.comment", /update, new, none/);
  expectIssue(review({ check: "" }), "modules.review.check", /check context/);
  expectIssue(review({ include: ["/abs"] }), "modules.review.include[0]", /absolute/);
  expectIssue(review({ exclude: ["a/../b"] }), "modules.review.exclude[0]", /\.\./);
  expectIssue(review({ skip: { drafts: "yes" } }), "modules.review.skip.drafts", /true or false/);
  expectIssue(review({ skip: { authors: ["bad author!"] } }), "modules.review.skip.authors[0]", /author login/);
  expectIssue(review({ trigger: ["opened", "synchronize"] }), "modules.review.trigger[1]", /label:<name>/);
  expectIssue(review({ trigger: [] }), "modules.review.trigger", /at least 1/);
  expectIssue(review({ trigger: ["label:"] }), "modules.review.trigger[0]", /label:<name>/);
  expectIssue(review({ catchUp: "daily" }), "modules.review.catchUp", /off, hourly or a five-field cron/);
  expectIssue(review({ catchUp: "0 25 * * *" }), "modules.review.catchUp", /outside 0-23/);
  assert.equal(normalizeConfig(review({ catchUp: "*/30   * * * *" })).modules.review.catchUp, "*/30 * * * *");
  expectIssue(review({ minSeverity: "urgent" }), "modules.review.minSeverity", /critical, high, medium, low, info/);
  expectIssue(review({ maxFindings: 0 }), "modules.review.maxFindings", />= 1/);
  expectIssue(review({ language: "English" }), "modules.review.language", /language tag/);
  expectIssue(review({ limits: { reviewsPerDay: 0 } }), "modules.review.limits.reviewsPerDay", />= 1/);
  expectIssue(review({ limits: { maxDiffLines: "big" } }), "modules.review.limits.maxDiffLines", /integer/);
  expectIssue(review({ limits: { perHour: 1 } }), "modules.review.limits.perHour", /unknown key/);
});

test("botPullRequests, scheduledReview and triage keys are validated", () => {
  const bots = (extra: Record<string, unknown>) => v1({ modules: { botPullRequests: extra } });
  assert.deepEqual(normalizeConfig(bots({})).modules.botPullRequests, { enabled: true, authors: ["renovate[bot]", "dependabot[bot]"], action: "review" });
  assert.deepEqual(issuesOf(bots({ authors: ["renovate[bot]"], action: "label" })), []);
  expectIssue(bots({ authors: [] }), "modules.botPullRequests.authors", /at least 1/);
  expectIssue(bots({ action: "close" }), "modules.botPullRequests.action", /review, label, merge-when-green/);
  const scheduled = (extra: Record<string, unknown>) => v1({ modules: { scheduledReview: extra } });
  assert.deepEqual(normalizeConfig(scheduled({})).modules.scheduledReview, { enabled: true, ...RELEASE_DEFAULTS.modules.scheduledReview });
  assert.deepEqual(normalizeConfig(scheduled({})).modules.scheduledReview.experts, ["security", "architecture"], "two default experts");
  assert.deepEqual(issuesOf(scheduled({ publish: "webhook", sink: { webhook: "https://bridge.example.com/hooks/x" }, limits: { maxFindings: 5 }, pauseWhenNoiseAbove: 0 })), []);
  for (const publish of ["summary", "digest", "issues"]) assert.deepEqual(issuesOf(scheduled({ publish })), [], publish);
  expectIssue(scheduled({ publish: "preview" }), "modules.scheduledReview.publish", /summary, digest, issues, webhook/);
  expectIssue(scheduled({ publish: "issue" }), "modules.scheduledReview.publish", /summary, digest, issues, webhook/);
  expectIssue(scheduled({ publish: "webhook" }), "modules.scheduledReview.sink.webhook", /required when publish is webhook/);
  expectIssue(scheduled({ sink: { webhook: "http://bridge.example.com" } }), "modules.scheduledReview.sink.webhook", /https/);
  expectIssue(scheduled({ limits: { maxFindings: 0 } }), "modules.scheduledReview.limits.maxFindings", />= 1/);
  for (const bad of [-0.1, 1.5, "half"]) expectIssue(scheduled({ pauseWhenNoiseAbove: bad }), "modules.scheduledReview.pauseWhenNoiseAbove", /from 0 to 1/);
  assert.deepEqual(issuesOf(scheduled({ pauseWhenNoiseAbove: 1 })), []);
  const triage = (extra: Record<string, unknown>) => v1({ modules: { triage: extra } });
  assert.equal(normalizeConfig(triage({})).modules.triage.mode, "advise");
  assert.deepEqual(issuesOf(triage({ mode: "handle" })), []);
  expectIssue(triage({ mode: "off" }), "modules.triage.mode", /advise, handle/);
  expectIssue(triage({ role: "janitor" }), "modules.triage.role", /unknown key/);
  const delivery = (extra: Record<string, unknown>) => v1({ modules: { delivery: extra } });
  assert.deepEqual(normalizeConfig(delivery({})).modules.delivery.pilot, false);
  assert.deepEqual(normalizeConfig(delivery({})).modules.delivery.repair, true);
  expectIssue(delivery({ pilot: "yes" }), "modules.delivery.pilot", /true or false/);
  expectIssue(delivery({ repair: 1 }), "modules.delivery.repair", /true or false/);
  expectIssue(delivery({ reportFactoryDefects: "true" }), "modules.delivery.reportFactoryDefects", /true or false/);
});

test("NOT_YET_ACTIVE names the issue for each key whose runtime is not built", () => {
  const expected: Record<string, number> = {
    "modules.review.publish": 144, "modules.review.comment": 143, "modules.review.check": 143, "modules.review.include": 143, "modules.review.exclude": 143,
    "modules.review.skip.authors": 143, "modules.review.trigger": 143, "modules.review.catchUp": 143, "modules.review.minSeverity": 143,
    "modules.review.maxFindings": 143, "modules.review.language": 143, "modules.review.limits.maxDiffLines": 143, "modules.review.experts": 159,
    "model.endpoint": 146, "model.tokenFrom": 146, "budget.monthlyUsd": 146, "labels.finding": 151, "forge.gitlab.host": 153,
    "inbox.mention": 158, "trust.autoPromote": 156, "modules.botPullRequests.authors": 152, "modules.botPullRequests.action": 152,
    "modules.scheduledReview.limits.maxFindings": 150, "modules.scheduledReview.pauseWhenNoiseAbove": 150, "modules.scheduledReview.sink.webhook": 151,
    "modules.triage.mode": 155,
  };
  for (const [path, issue] of Object.entries(expected)) assert.equal(notYetActive(path, undefined), issue, path);
  // Values that do run.
  assert.equal(notYetActive("modules.scheduledReview.publish", "digest"), undefined);
  assert.equal(notYetActive("modules.scheduledReview.publish", "webhook"), 151);
  assert.equal(notYetActive("modules.scheduledReview.experts", ["security", "qa"]), undefined);
  assert.equal(notYetActive("modules.scheduledReview.experts", ["security", "mine"]), 159);
  assert.equal(notYetActive("modules.merge.scope", "twoWayDoors"), undefined);
  assert.equal(notYetActive("modules.merge.scope", "bots"), 152);
  assert.equal(notYetActive("modules.delivery.pilot", true), null, "no issue assigned yet");
  // Keys that run today are not listed.
  for (const path of ["modules.scheduledReview.schedule", "modules.scheduledReview.timezone", "modules.delivery.conflicts", "modules.delivery.limits.concurrentChanges",
    "modules.delivery.oneWayPaths", "modules.delivery.reportFactoryDefects", "modules.operations.url", "runtime.repository", "overrides.runtime.modelChain"]) {
    assert.equal(notYetActive(path, undefined), undefined, path);
  }
  assert.ok(NOT_YET_ACTIVE.length >= 20);
  // PUBLISH_RUNTIME_MODE covers every value the configuration accepts.
  assert.deepEqual(Object.keys(PUBLISH_RUNTIME_MODE).sort(), ["digest", "issues", "summary", "webhook"]);
});

test("the cron schedule needs five valid fields and the timezone must be accepted by Intl", () => {
  const daily = (extra: Record<string, unknown>) => v1({ modules: { scheduledReview: extra } });
  for (const good of ["0 8 * * 1-5", "17 7 * * *", "*/15 * * * *", "0 0 1 JAN MON", "0 9 * * MON-FRI", "5,35 8 * * 1,3,5"]) {
    assert.deepEqual(issuesOf(daily({ schedule: good })), [], good);
    assert.equal(cronProblem(good), null, good);
  }
  for (const bad of ["0 8 * *", "0 8 * * * *", "@daily", "", "60 8 * * *", "0 24 * * *", "0 8 32 * *", "0 8 * 13 *", "0 8 * * 7", "0 8 * * 5-1", "0 8 */0 * *", "x 8 * * *"]) {
    expectIssue(daily({ schedule: bad }), "modules.scheduledReview.schedule", /invalid cron/);
  }
  expectIssue(daily({ schedule: 5 }), "modules.scheduledReview.schedule", /cron/);
  assert.deepEqual(issuesOf(daily({ timezone: "Europe/Lisbon" })), []);
  assert.deepEqual(issuesOf(daily({ timezone: "UTC" })), []);
  for (const bad of ["Mars/Phobos", "+01:00", "Lisbon time", "", 1]) {
    expectIssue(daily({ timezone: bad }), "modules.scheduledReview.timezone", /time zone/);
  }
});

test("enumerations and limits are checked", () => {
  expectIssue(v1({ modules: { delivery: { conflicts: true } } }), "modules.delivery.conflicts", /manual, resolve/);
  expectIssue(v1({ modules: { operations: { url: "https://a.example", recovery: "reboot" } } }), "modules.operations.recovery", /report, restart-once/);
  expectIssue(v1({ modules: { delivery: { limits: { concurrentChanges: 0 } } } }), "modules.delivery.limits.concurrentChanges", />= 1/);
  expectIssue(v1({ modules: { delivery: { limits: { issuesPerDay: -1 } } } }), "modules.delivery.limits.issuesPerDay", />= 0/);
  expectIssue(v1({ modules: { delivery: { limits: { attemptsPerTask: "3" } } } }), "modules.delivery.limits.attemptsPerTask", /integer/);
  expectIssue(v1({ modules: { delivery: { limits: { riskLabels: ["a,b"] } } } }), "modules.delivery.limits.riskLabels[0]", /label/);
  expectIssue(v1({ overrides: { limits: { concurrentReviews: 0 } } }), "overrides.limits.concurrentReviews", />= 1/);
  expectIssue(v1({ modules: { delivery: { conflicts: null } } }), "modules.delivery.conflicts", /no value/);
});

test("generatedPaths must be repository-relative", () => {
  expectIssue(v1({ modules: { delivery: { generatedPaths: ["a/../../b"] } } }), "modules.delivery.generatedPaths[0]", /\.\./);
  expectIssue(v1({ modules: { delivery: { checks: { required: [""] } } } }), "modules.delivery.checks.required[0]", /check name/);
});

test("operations needs an https health URL when enabled", () => {
  expectIssue(v1({ modules: { operations: {} } }), "modules.operations.url", /required/);
  expectIssue(v1({ modules: { operations: { url: "http://a.example/health" } } }), "modules.operations.url", /https/);
  expectIssue(v1({ modules: { operations: { url: "https://a.example/health", apps: ["bad app"] } } }), "modules.operations.apps[0]", /app name/);
  assert.deepEqual(issuesOf(v1({ modules: {} })), []);
});

test("an override equal to the granted level is accepted and changes nothing; a higher one still fails", () => {
  const modules = { review: {}, delivery: {} };
  const base = normalizeConfig(v1({ modules }));
  for (const role of ROLE_NAMES) {
    for (const [scope, granted] of Object.entries(base.roles[role].permissions as Record<string, string>)) {
      const same = v1({ modules, overrides: { roles: { [role]: { permissions: { [scope]: granted } } } } });
      assert.deepEqual(issuesOf(same), [], `${role}.${scope}=${granted}`);
      assert.deepEqual(permissionsOf(normalizeConfig(same)), permissionsOf(base), `${role}.${scope}=${granted}`);
    }
  }
  assert.equal(base.roles.reviewer.permissions.contents, "read");
  expectIssue(v1({ modules, overrides: { roles: { reviewer: { permissions: { contents: "write" } } } } }),
    "overrides.roles.reviewer.permissions.contents", /cannot raise/);
});

test("overrides can only lower role permissions or add a scope no release profile carries", () => {
  const roleOverride = (role: string, permissions: Record<string, unknown>, modules: Record<string, unknown> = { review: {}, delivery: {} }) =>
    v1({ modules, overrides: { roles: { [role]: { permissions } } } });
  assert.deepEqual(issuesOf(roleOverride("sweeper", { pull_requests: "read" })), []);
  assert.deepEqual(issuesOf(roleOverride("orchestrator", { discussions: "write" })), []);
  expectIssue(roleOverride("reviewer", { contents: "write" }), "overrides.roles.reviewer.permissions.contents", /cannot raise/);
  // A merger no module enables (no merge module) may be granted, up to its release profile and no further.
  assert.deepEqual(issuesOf(roleOverride("merger", { contents: "write", pull_requests: "write", issues: "read" })), []);
  expectIssue(roleOverride("merger", { issues: "write" }), "overrides.roles.merger.permissions.issues", /cannot raise issues above read, the release profile for merger/);
  expectIssue(roleOverride("reviewer", { administration: "write" }), "overrides.roles.reviewer.permissions.administration", /cannot be granted from factory\.yaml/);
  expectIssue(roleOverride("reviewer", { workflows: "read" }), "overrides.roles.reviewer.permissions.workflows", /cannot be granted from factory\.yaml/);
  expectIssue(roleOverride("reviewer", { Contents: "read" }), "overrides.roles.reviewer.permissions.Contents", /scope/);
  expectIssue(roleOverride("reviewer", { contents: "admin" }), "overrides.roles.reviewer.permissions.contents", /read, write, none/);
  expectIssue(v1({ overrides: { roles: { janitor2: {} } } }), "overrides.roles.janitor2", /unknown role/);
  expectIssue(v1({ overrides: { roles: { reviewer: { colour: "red" } } } }), "overrides.roles.reviewer.colour", /unknown key/);
  expectIssue(v1({ overrides: { roles: { reviewer: null } } }), "overrides.roles.reviewer", /\{\}/);
  expectIssue(v1({ overrides: { runtime: { opencode: "latest" } } }), "overrides.runtime.opencode", /pinned/);
  expectIssue(v1({ overrides: { runtime: { modelChain: ["a/b", "a/b"] } } }), "overrides.runtime.modelChain", /duplicated/);
  expectIssue(v1({ overrides: { runtime: { compaction: { buffer: "lots" } } } }), "overrides.runtime.compaction.buffer", /percentage/);
});

test("override grants are an allowlist: every scope outside it is refused with its key path, whatever the level", () => {
  const roleOverride = (role: string, permissions: Record<string, unknown>) =>
    v1({ modules: { review: {}, delivery: {}, scheduledReview: {}, operations: { url: "https://a.example/health" } }, overrides: { roles: { [role]: { permissions } } } });
  for (const scope of [
    "organization_administration", "members", "dependabot_secrets", "codespaces_secrets", "environments", "repository_hooks",
    "administration", "workflows", "secrets", "packages", "deployments", "pages", "security_events", "vulnerability_alerts", "statuses_admin",
  ]) {
    for (const level of ["write", "read", "none"]) {
      expectIssue(roleOverride("orchestrator", { [scope]: level }), `overrides.roles.orchestrator.permissions.${scope}`, /cannot be granted from factory\.yaml \(grantable scopes: contents, pull_requests, issues, checks, actions, discussions, statuses\)/);
    }
  }
  // The allowlist is exactly these seven, and one that no release profile carries is still an explicit owner grant.
  assert.deepEqual([...GRANTABLE_SCOPES], ["contents", "pull_requests", "issues", "checks", "actions", "discussions", "statuses"]);
  for (const scope of ["discussions", "statuses"]) assert.deepEqual(issuesOf(roleOverride("orchestrator", { [scope]: "write" })), [], scope);
  assert.deepEqual(issuesOf(roleOverride("reviewer", { contents: "read", checks: "none" })), []);
  // A latent role (the merger, no twoWayDoors scope) is refused the same way.
  expectIssue(roleOverride("merger", { workflows: "read" }), "overrides.roles.merger.permissions.workflows", /cannot be granted/);
});

test("every problem is reported at once", () => {
  const raw = v1({ roles: {}, modules: { delivery: { conflicts: "x" }, scheduledReview: { publish: "y" } }, model: { endpoint: "http://a.example" } });
  const paths = issuesOf(raw).map((issue: { path: string }) => issue.path);
  for (const path of ["roles", "modules.delivery.conflicts", "modules.scheduledReview.publish", "model.endpoint", "model.tokenFrom"]) {
    assert.ok(paths.includes(path), `${path} in ${paths.join(", ")}`);
  }
  assert.throws(() => normalizeConfig(raw), (error: any) => error.issues.length >= 5 && error.message.split("\n").length === error.issues.length);
});

test("the default release tables are frozen and consistent with the contract", () => {
  assert.throws(() => { (RELEASE_DEFAULTS as any).roles.reviewer.permissions.contents = "write"; }, TypeError);
  assert.deepEqual(RELEASE_DEFAULTS.modules.scheduledReview, {
    schedule: "17 7 * * *", timezone: "UTC", experts: ["security", "architecture"], publish: "digest",
    sink: { webhook: null }, limits: { maxFindings: null }, pauseWhenNoiseAbove: null,
  });
  assert.deepEqual(RELEASE_DEFAULTS.modules.delivery.limits, { concurrentChanges: 1, attemptsPerTask: 3, issuesPerDay: 2, riskLabels: [] });
  assert.deepEqual(RELEASE_DEFAULTS.modules.operations, { url: null, apps: [], recovery: "report" });
  assert.deepEqual(RELEASE_DEFAULTS.modules.triage, { mode: "advise" });
  assert.deepEqual(RELEASE_DEFAULTS.modules.merge, { scope: "bots" });
  assert.equal(RELEASE_DEFAULTS.modules.delivery.conflicts, "manual");
  assert.equal(RELEASE_DEFAULTS.modules.delivery.pilot, false);
  assert.equal(RELEASE_DEFAULTS.modules.delivery.repair, true);
  // Custom defaults are honoured: a defaults table is the only source of role profiles.
  const custom = structuredClone(RELEASE_DEFAULTS);
  custom.roles.reviewer.permissions = { contents: "read" } as any;
  assert.deepEqual(normalizeConfig(v1({ modules: { review: {} } }), custom).roles.reviewer.permissions, { contents: "read" });
});

test("applyFactoryEnvOverrides without a sources map leaves the config's own keys untouched", () => {
  const config: any = { identity: "master", identities: { master: { login: "x[bot]" } }, runtime: { modelChain: ["a/b"] }, limits: {} };
  applyFactoryEnvOverrides(config, { FACTORY_CONCURRENT_CHANGES: "2", FACTORY_OWNER: "acme" });
  assert.equal(config.limits.concurrentChanges, 2);
  assert.equal(Object.hasOwn(config, "sources"), false);
});

test("scripts/smoke-config.mjs passes for the repository's own file and every example", () => {
  for (const file of [at("factory.yaml"), ...V1_EXAMPLES]) {
    const run = spawnSync(process.execPath, [at("scripts/smoke-config.mjs")], {
      cwd: ROOT, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: file }),
    });
    assert.equal(run.status, 0, `${file}\n${run.stderr}`);
    const out = JSON.parse(run.stdout);
    assert.deepEqual(out.modelChain, ["opencode-go/muse-ember-1.1-free", "opencode-go/deepseek-v4.1-flash"], file);
  }
});

test("the JSON Schema accepts exactly the keys the validator accepts", () => {
  const schema = JSON.parse(readFileSync(at("factory-kit/config.schema.json"), "utf8"));
  const keys = (node: any) => Object.keys(node.properties).sort();
  const expected = (list: readonly string[]) => [...list].sort();
  assert.deepEqual(keys(schema), expected(V1_KEYS.top));
  assert.deepEqual(keys(schema.properties.model), expected(V1_KEYS.model));
  assert.deepEqual(keys(schema.properties.budget), expected(V1_KEYS.budget));
  assert.deepEqual(keys(schema.properties.labels), expected(V1_KEYS.labels));
  assert.deepEqual(keys(schema.properties.runtime), expected(V1_KEYS.runtime));
  assert.deepEqual(keys(schema.properties.forge), expected(V1_KEYS.forge));
  assert.deepEqual(keys(schema.properties.forge.properties.gitlab), expected(V1_KEYS.gitlab));
  assert.deepEqual(keys(schema.properties.inbox), expected(V1_KEYS.inbox));
  assert.deepEqual(keys(schema.properties.trust), expected(V1_KEYS.trust));
  const modules = schema.properties.modules;
  assert.deepEqual(keys(modules), expected(V1_KEYS.modules));
  assert.deepEqual(keys(modules.properties.review), expected(V1_KEYS.review));
  assert.deepEqual(keys(modules.properties.review.properties.skip), expected(V1_KEYS.skip));
  assert.deepEqual(keys(modules.properties.review.properties.limits), expected(V1_KEYS.reviewLimits));
  assert.deepEqual(keys(modules.properties.botPullRequests), expected(V1_KEYS.botPullRequests));
  assert.deepEqual(keys(modules.properties.scheduledReview), expected(V1_KEYS.scheduledReview));
  assert.deepEqual(keys(modules.properties.scheduledReview.properties.sink), expected(V1_KEYS.sink));
  assert.deepEqual(keys(modules.properties.scheduledReview.properties.limits), expected(V1_KEYS.scheduledLimits));
  assert.deepEqual(keys(modules.properties.triage), expected(V1_KEYS.triage));
  assert.deepEqual(keys(modules.properties.delivery), expected(V1_KEYS.delivery));
  assert.deepEqual(keys(modules.properties.delivery.properties.checks), expected(V1_KEYS.checks));
  assert.deepEqual(keys(modules.properties.merge), expected(V1_KEYS.merge));
  assert.deepEqual(keys(modules.properties.operations), expected(V1_KEYS.operations));
  assert.deepEqual(keys(schema.$defs.limits), expected(V1_KEYS.limits));
  assert.deepEqual(keys(schema.properties.overrides), expected(V1_KEYS.overrides));
  assert.deepEqual(keys(schema.properties.overrides.properties.roles.additionalProperties), expected(V1_KEYS.role));
  assert.deepEqual(keys(schema.properties.overrides.properties.runtime), expected(V1_KEYS.overridesRuntime));
  assert.deepEqual(keys(schema.properties.overrides.properties.runtime.properties.compaction), expected(V1_KEYS.compaction));
  assert.deepEqual(schema.properties.overrides.properties.roles.propertyNames.enum, [...ROLE_NAMES]);
  assert.deepEqual(schema.properties.overrides.properties.roles.additionalProperties.properties.permissions.propertyNames.enum, [...GRANTABLE_SCOPES]);
  assert.deepEqual(schema.required, ["version"]);
  assert.deepEqual(schema.properties.modules.properties.scheduledReview.properties.publish.enum, ["summary", "digest", "issues", "webhook"]);
  assert.deepEqual(schema.properties.modules.properties.review.properties.publish.enum, ["summary", "comment"]);
  assert.deepEqual(schema.properties.modules.properties.triage.properties.mode.enum, ["advise", "handle"]);
  assert.deepEqual(schema.properties.modules.properties.merge.properties.scope.enum, ["bots", "twoWayDoors"]);
  assert.deepEqual(schema.properties.modules.properties.botPullRequests.properties.action.enum, ["review", "label", "merge-when-green"]);
  assert.deepEqual(schema.properties.budget.properties.until.enum, ["quota", "monthly"]);
  assert.deepEqual(schema.properties.trust.properties.autoPromote, { const: false, description: schema.properties.trust.properties.autoPromote.description });
});

test("factory-kit's validator is the runtime validator, and its CLI keeps its exit codes", () => {
  const cli = at("factory-kit/src/cli.ts");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, encoding: "utf8", env: cleanEnv() });
  for (const file of V1_EXAMPLES) {
    const ok = run("validate", "--config", file);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^valid: /);
  }
  assert.match(run("validate", "--config", REVIEW_ONLY).stdout, /review/);
  const dir = mkdtempSync(join(tmpdir(), "factory-kit-"));
  try {
    const bad = join(dir, "bad.yaml");
    writeFileSync(bad, "version: 1\nroles:\n  reviewer: {}\nmodules:\n  scheduledReview:\n");
    const invalid = run("validate", "--config", bad);
    assert.equal(invalid.status, 3);
    assert.match(invalid.stderr, /^roles: not a key in version 1/m);
    assert.match(invalid.stderr, /^modules\.scheduledReview: .*\{\}/m);
    assert.equal(run("validate", "--config", at("factory.yaml")).status, 0, "the repository's own file is a version 1 file");
    writeFileSync(bad, "identity: master\n");
    const unversioned = run("validate", "--config", bad);
    assert.equal(unversioned.status, 3);
    assert.match(unversioned.stderr, /version: 1/);
    assert.equal(run("validate", "--config", join(dir, "missing.yaml")).status, 3);
    writeFileSync(bad, "version: 1\n\tmodules: {}\n");
    assert.equal(run("validate", "--config", bad).status, 3);
    assert.throws(() => readConfig(bad), ConfigError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const args of [[], ["validate", "--config"], ["validate", "--bogus", "x"], ["check"], ["validate", "--config", REVIEW_ONLY, "extra"]]) {
    assert.equal(run(...args).status, 64, args.join(" "));
  }
});

test("a runtime checked out inside the consumer reads the consumer's factory.yaml from an empty working directory", (context) => {
  const consumer = mkdtempSync(join(tmpdir(), "factory-consumer-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "factory-elsewhere-"));
  context.after(() => { rmSync(consumer, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); });
  writeFileSync(join(consumer, "factory.yaml"), 'version: 1\nmodules:\n  scheduledReview:\n    schedule: "5 4 * * 2"\n');
  // A copy, not a symlink: ROOT is derived from the loader's real path, so it must live under .factory-runtime/.
  const runtimeFactory = join(consumer, ".factory-runtime/scripts/factory");
  mkdirSync(runtimeFactory, { recursive: true });
  for (const name of readdirSync(at("scripts/factory")).filter((entry) => entry.endsWith(".mjs"))) {
    cpSync(at(`scripts/factory/${name}`), join(runtimeFactory, name));
  }
  assert.equal(readdirSync(join(consumer, ".factory-runtime")).includes("factory.yaml"), false, "the runtime holds no policy of its own");
  const result = spawnSync(process.execPath, [
    "--input-type=module", "-e",
    `import { loadConfig } from ${JSON.stringify(join(runtimeFactory, "config.mjs"))};
     const config = loadConfig();
     process.stdout.write(JSON.stringify({ version: config.version, schedule: config.modules.scheduledReview.schedule, enabled: config.modules.scheduledReview.enabled }));`,
  ], { cwd: elsewhere, encoding: "utf8", env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { version: 1, schedule: "5 4 * * 2", enabled: true });
});

test("top-level unknown keys are reported in the same pass as module and section errors", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-one-pass-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = v1({
    bogus: 1, identity: "x", owner: "not a login",
    modules: { delivery: { conflicts: "sometimes" }, review: { skils: [] } },
    experts: { architecture: {} }, overrides: { roles: { nope: {} } },
  });
  const paths = issuesOf(raw).map((issue: { path: string }) => issue.path);
  assert.deepEqual(paths, ["bogus", "identity", "experts", "owner", "modules.review.skils", "modules.delivery.conflicts", "overrides.roles.nope"]);
  // The loader prints every one of them, not the first.
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nbogus: 1\nmodules:\n  delivery:\n    conflicts: sometimes\n  review:\n    skils: []\n");
  assert.throws(() => load(join(dir, "factory.yaml")), (error: Error) =>
    error.message.split("\n").length === 3 && /^bogus: unknown key/.test(error.message) &&
    /modules\.review\.skils: unknown key .*did you mean "skip"/.test(error.message) && /modules\.delivery\.conflicts: expected one of/.test(error.message));
});

test("every checks.required in examples/v1 names a job this repository's own ci.yml reports", () => {
  // A required check that no workflow reports can never pass: delivery would wait on it forever.
  const ci = readFileSync(at(".github/workflows/ci.yml"), "utf8");
  const jobs = ci.slice(ci.indexOf("\njobs:"));
  const reported = new Set<string>();
  for (const match of jobs.matchAll(/^ {2}([\w-]+):\s*$/gm)) reported.add(match[1]);
  for (const match of jobs.matchAll(/^ {4}name:\s*(.+?)\s*$/gm)) reported.add(match[1].replace(/^(["'])(.*)\1$/, "$2"));

  let seen = 0;
  for (const file of V1_EXAMPLES) {
    const required = parseSimpleYaml(readFileSync(file, "utf8")).modules?.delivery?.checks?.required ?? [];
    for (const name of required) {
      seen += 1;
      assert.ok(reported.has(name), `${file}: required check ${JSON.stringify(name)} is not a job of ci.yml (${[...reported].join(", ")})`);
    }
  }
  assert.ok(seen > 0, "at least one example names a required check");
  assert.match(readFileSync(FULL, "utf8"), /required: \["CI"\] +# must match a check your CI reports/);
});

test("customExpertWarnings names a custom scheduled-review expert only when the review is enabled", () => {
  const config = (enabled: boolean, listed = "file") => ({
    modules: { scheduledReview: { enabled, experts: ["architecture", "billing"] } },
    sources: { "modules.scheduledReview.experts": listed },
  });
  assert.deepEqual(customExpertWarnings(config(true)), [
    "scheduledReview.experts: billing is not a built-in expert; custom experts (.mordecai/experts/billing.md) are accepted but not yet active (#159)",
  ]);
  assert.deepEqual(customExpertWarnings(config(false)), []);
  assert.deepEqual(customExpertWarnings({ modules: {} }), []);
  assert.deepEqual(customExpertWarnings({}), []);
  assert.deepEqual(customExpertWarnings(undefined), []);
  // A list of custom names only has nothing to run.
  assert.deepEqual(customExpertWarnings({ modules: { scheduledReview: { enabled: true, experts: ["billing"] } }, sources: { "modules.scheduledReview.experts": "file" } }), [
    "scheduledReview.experts: billing is not a built-in expert; custom experts (.mordecai/experts/billing.md) are accepted but not yet active (#159)",
    "scheduledReview.experts: no built-in expert is listed, so the scheduled review has nothing to run",
  ]);
});

// ---- a role no module derives can be kept by an override, up to its release profile ----

test("overrides.roles grants a role no enabled module derives, up to the release profile; explain marks it `enabled by overrides`", () => {
  const modules = { review: {}, delivery: {} }; // no merge module, so nothing derives the merger; no operations, so nothing derives the operator
  const plain = normalizeConfig(v1({ modules }));
  assert.equal(roleEnabled(plain, "merger"), false);
  assert.deepEqual(rolesEnabledByOverrides(plain), []);
  assert.doesNotMatch(explain(plain, { release: "v1.6.0" }), /enabled by overrides/);

  const kept = normalizeConfig(v1({
    modules,
    overrides: { roles: { merger: { permissions: { ...RELEASE_DEFAULTS.roles.merger.permissions } }, operator: { permissions: { actions: "read" } } } },
  }));
  assert.deepEqual(kept.roles.merger.permissions, RELEASE_DEFAULTS.roles.merger.permissions);
  assert.deepEqual(kept.roles.operator.permissions, { actions: "read" }, "lower than the profile is fine");
  // factory-automerge.yml gates on `role-permissions enabled merger`: this is what keeps it running.
  assert.equal(roleEnabled(kept, "merger"), true);
  assert.deepEqual(rolesEnabledByOverrides(kept), ["merger", "operator"]);
  const text = explain(kept, { release: "v1.6.0" });
  assert.match(text, /^Roles\n {2}merger {7}enabled by overrides \(contents:write, pull_requests:write, issues:read\)/m);
  assert.match(text, /^ {2}operator {5}enabled by overrides \(actions:read\)/m);
  assert.deepEqual(JSON.parse(explain(kept, { release: "v1.6.0", json: true })).rolesEnabledByOverrides.merger, RELEASE_DEFAULTS.roles.merger.permissions);

  // Never above the profile (a level, or administration/workflows/secrets); a derived role keeps its own rule.
  const grant = (role: string, permissions: Record<string, string>, extra: Record<string, unknown> = modules) =>
    v1({ modules: extra, overrides: { roles: { [role]: { permissions } } } });
  expectIssue(grant("merger", { issues: "write" }), "overrides.roles.merger.permissions.issues", /cannot raise issues above read, the release profile for merger/);
  expectIssue(grant("operator", { actions: "write" }), "overrides.roles.operator.permissions.actions", /cannot raise actions above read/);
  for (const scope of ["administration", "workflows", "secrets"]) {
    expectIssue(grant("merger", { [scope]: "read" }), `overrides.roles.merger.permissions.${scope}`, /cannot be granted from factory\.yaml/);
  }
  expectIssue(grant("reviewer", { contents: "write" }), "overrides.roles.reviewer.permissions.contents", /cannot raise contents above read, which the enabled modules grant reviewer/);
  // `none` on a role nothing derives changes nothing.
  assert.deepEqual(issuesOf(grant("merger", { contents: "none" })), []);
});

// ---- a duplicate key says where and what to do about it ----

test("a duplicate module under modules names the module, the line and the fix; other duplicates name their parent", () => {
  assert.throws(
    () => parseSimpleYaml("version: 1\nmodules:\n  scheduledReview: {}\n  delivery: {}\n  scheduledReview:\n    publish: issues\n"),
    { message: "duplicate key: scheduledReview under modules (line 5); it is already enabled above — edit that block instead of adding another" },
  );
  assert.throws(() => parseSimpleYaml("modules:\n  delivery:\n    conflicts: manual\n    conflicts: resolve\n"), { message: "duplicate key: conflicts under modules.delivery (line 4)" });
  assert.throws(() => parseSimpleYaml("owner: a\nowner: b\n"), { message: "duplicate key: owner (line 2)" });
  // A list under a key is not a map: the parent path still follows the key that opened the block.
  assert.throws(() => parseSimpleYaml("version: 1\nmodules:\n  delivery:\n    generatedPaths:\n      - a\n  delivery: {}\n"), { message: /^duplicate key: delivery under modules \(line 6\)/ });
});
