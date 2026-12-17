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
  appPermissions, ConfigV1Error, cronProblem, GRANTABLE_SCOPES, isV1, legacyModules, modulePermissions, MODULE_NAMES, normalizeConfig,
  rolesEnabledByOverrides, V1_KEYS, validateConfigV1,
} from "../scripts/factory/modules.mjs";
import { explain } from "../scripts/factory/cli/explain.mjs";
import { BUILTIN_EXPERTS, RELEASE_DEFAULTS, ROLE_NAMES } from "../scripts/factory/release-defaults.mjs";
import { permissionExceeds, roleEnabled } from "../scripts/factory/role-permissions.mjs";
import { ConfigError, readConfig } from "../factory-kit/src/config.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

// loadConfig runs in-process here; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const at = (path: string) => join(ROOT, path);
const REVIEW_ONLY = at("examples/v1/review-only.factory.yaml");
const FULL = at("examples/v1/full.factory.yaml");
const CONVOCADOS_V1 = at("examples/v1/convocados.factory.yaml");
const CONVOCADOS_LEGACY = at("examples/convocados.factory.yaml");
const V1_EXAMPLES = [REVIEW_ONLY, FULL, CONVOCADOS_V1];
const LEGACY_FILES = [
  at("factory.yaml"),
  ...readdirSync(at("examples")).filter((name) => name.endsWith(".factory.yaml")).map((name) => at(`examples/${name}`)),
];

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
  for (const value of [undefined, null, 0, 2, "1", { version: "1" }, { version: 2 }, [], { experts: { a: {} } }]) {
    assert.equal(isV1(value), false);
  }
  assert.throws(() => normalizeConfig({ experts: ["qa"] }), /version/);
});

test("a review-only file gives permissions to the reviewer and no other role", () => {
  const config = load(REVIEW_ONLY);
  assert.equal(config.version, 1);
  const permissions = permissionsOf(config);
  assert.deepEqual(permissions.reviewer, { contents: "read", pull_requests: "write", issues: "read", checks: "write" });
  for (const role of ROLE_NAMES.filter((name) => name !== "reviewer")) assert.deepEqual(permissions[role], {}, role);
  assert.deepEqual(Object.keys(config.roles), [...ROLE_NAMES]);
  assert.deepEqual(config.modules.pullRequestReview, { enabled: true, skills: [] });
  for (const name of ["dailyReview", "delivery", "operations"]) assert.equal(config.modules[name].enabled, false, name);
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

test("the full example resolves every module, expert, tool and override", () => {
  const config = load(FULL);
  assert.equal(config.owner, "your-github-login");
  assert.deepEqual(config.modules.pullRequestReview.skills, [".agents/skills/api-compatibility"]);
  assert.deepEqual(config.modules.dailyReview, {
    enabled: true, schedule: "0 8 * * 1-5", timezone: "Europe/Lisbon", experts: ["architecture", "security", "qa"], publish: "issue",
  });
  assert.deepEqual(config.experts, { orchestratorPrompt: ".opencode/prompts/daily-orchestrator.md", lenses: ["architecture", "security", "qa"] });
  assert.deepEqual(config.autonomy, { triageMode: "advise", promoteIssues: false, mergeTwoWayDoors: false, resolveConflicts: false });
  assert.deepEqual(config.delivery, { requiredChecks: ["CI"] });
  assert.deepEqual(config.limits, { concurrentChanges: 1, attemptsPerTask: 3, issuesPerDay: 2, riskLabels: ["database"] });
  assert.deepEqual(config.workspace, { generatedPaths: ["dist/schema.d.ts"] });
  assert.deepEqual(config.operations, { url: "https://app.example.com/api/health", apps: ["web"], recovery: "report" });
  assert.deepEqual(config.customExperts, { architecture: { instructions: ".github/mordecai/architecture.md", tools: ["serviceCatalog"] } });
  assert.deepEqual(config.tools, {
    serviceCatalog: { type: "mcp", url: "https://catalog.internal.example/mcp", tokenFrom: "SERVICE_CATALOG_TOKEN" },
  });
  const permissions = permissionsOf(config);
  assert.deepEqual(permissions.merger, {}, "merge: manual grants the merger nothing");
  assert.deepEqual(permissions.sweeper, { contents: "read", pull_requests: "read", issues: "write" });
  assert.deepEqual(permissions.operator, { issues: "write", actions: "read" });
  assert.equal(config.roles.reviewer.model, "opencode-go/deepseek-v4.1-flash");
  assert.equal(config.sources["modules.dailyReview.schedule"], "file");
  assert.equal(config.sources["overrides.roles.sweeper.permissions.pull_requests"], "file");
});

test("sources say where each resolved value came from", () => {
  const config = load(REVIEW_ONLY);
  assert.equal(config.sources["modules.pullRequestReview.enabled"], "file");
  assert.equal(config.sources["modules.pullRequestReview.skills"], "default");
  assert.equal(config.sources["modules.dailyReview.enabled"], "default");
  assert.equal(config.sources["modules.dailyReview.schedule"], "default");
  assert.equal(config.sources["modules.delivery.merge"], "default");
  assert.equal(config.sources["modules.delivery.limits.concurrentChanges"], "default");
  assert.equal(config.sources["modules.delivery.checks.required"], "default");
  assert.equal(config.sources["modules.operations.recovery"], "default");
  const partial = normalizeConfig(v1({ owner: "acme", modules: { dailyReview: { publish: "preview" } } }));
  assert.equal(partial.sources.owner, "file");
  assert.equal(partial.sources["modules.dailyReview.publish"], "file");
  assert.equal(partial.sources["modules.dailyReview.timezone"], "default");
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

test("legacy files load unchanged apart from the added version and modules keys", () => {
  assert.ok(LEGACY_FILES.length >= 3);
  for (const file of LEGACY_FILES) {
    const raw = parseSimpleYaml(readFileSync(file, "utf8"));
    const { version, modules, ...rest } = load(file);
    assert.equal(version, 0, file);
    assert.deepEqual(rest, raw, file);
    assert.deepEqual(Object.keys(modules), [...MODULE_NAMES]);
  }
});

test("a legacy file gets a modules view of what it effectively enables", () => {
  const convocados = load(CONVOCADOS_LEGACY);
  assert.equal(convocados.modules.pullRequestReview.enabled, true);
  assert.equal(convocados.modules.delivery.enabled, true);
  assert.equal(convocados.modules.delivery.merge, "twoWayDoors");
  assert.equal(convocados.modules.delivery.intake, "handle");
  assert.equal(convocados.modules.delivery.conflicts, "resolve");
  assert.deepEqual(convocados.modules.delivery.generatedPaths, [".astro/types.d.ts"]);
  assert.equal(convocados.modules.operations.enabled, true);
  assert.equal(convocados.modules.operations.url, "https://convocados.cabeda.dev/api/health");
  assert.equal(convocados.modules.dailyReview.experts.length, 8);
  const root = load(at("factory.yaml"));
  assert.equal(root.modules.delivery.merge, "manual");
  assert.equal(root.modules.operations.enabled, false);
  assert.deepEqual(legacyModules({ roles: {} }).pullRequestReview, { enabled: false, skills: [] });
});

test("version: 0 loads as the legacy shape, exactly like a file with no version", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-v0-"));
  try {
    const body = readFileSync(at("factory.yaml"), "utf8").replace(/^version:.*\n/m, "");
    writeFileSync(join(dir, "plain.yaml"), body);
    writeFileSync(join(dir, "zero.yaml"), `version: 0\n${body}`);
    const { version: a, modules: ma, ...plain } = load(join(dir, "plain.yaml"));
    const { version: b, modules: mb, ...zero } = load(join(dir, "zero.yaml"));
    assert.deepEqual(zero, plain);
    assert.deepEqual(mb, ma);
    assert.equal(a, 0);
    assert.equal(b, 0);
    // version: 1 with legacy keys stays an error.
    writeFileSync(join(dir, "one.yaml"), `version: 1\n${body}`);
    assert.throws(() => load(join(dir, "one.yaml")), /legacy key/);
    // ... and says how to convert it; an error that has nothing to do with legacy keys does not.
    assert.throws(() => load(join(dir, "one.yaml")), (error: Error) =>
      error.message.endsWith("\nrun `mordecai sync --migrate --sha <commit> --runtime PATH` to convert this file"));
    writeFileSync(join(dir, "typo.yaml"), "version: 1\nbogus: 1\n");
    assert.throws(() => load(join(dir, "typo.yaml")), (error: Error) => /unknown key/.test(error.message) && !/sync --migrate/.test(error.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown keys suggest a close allowed key (edit distance 2), and only then", () => {
  const near = issuesOf(v1({ modules: { delivery: { merg: "manual" } } }));
  assert.match(near.find((i: any) => i.path === "modules.delivery.merg")!.message, /did you mean "merge"\?/);
  const top = issuesOf(v1({ modulez: {} }));
  assert.match(top.find((i: any) => i.path === "modulez")!.message, /did you mean "modules"\?/);
  // Two edits (a transposition) still suggest; three do not.
  const two = issuesOf(v1({ modules: { delivery: { mrege: "manual" } }, modulse: {} }));
  assert.match(two.find((i: any) => i.path === "modules.delivery.mrege")!.message, /did you mean "merge"\?/);
  assert.match(two.find((i: any) => i.path === "modulse")!.message, /did you mean "modules"\?/);
  const three = issuesOf(v1({ modules: { delivery: { mrxgxe: "manual" } }, modulesxxx: {} }));
  assert.doesNotMatch(three.find((i: any) => i.path === "modules.delivery.mrxgxe")!.message, /did you mean/);
  assert.doesNotMatch(three.find((i: any) => i.path === "modulesxxx")!.message, /did you mean/);
  const far = issuesOf(v1({ modules: { delivery: { zzzzzzzz: 1 } } }));
  assert.doesNotMatch(far.find((i: any) => i.path === "modules.delivery.zzzzzzzz")!.message, /did you mean/);
});

test("an unsupported version is an error, not a legacy file", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-v1-"));
  try {
    const file = join(dir, "factory.yaml");
    writeFileSync(file, "version: 2\nmodules:\n  pullRequestReview: {}\n");
    assert.throws(() => loadConfig(file, {}), /Unsupported factory config version: 2/);
    writeFileSync(file, 'version: "1"\n');
    assert.throws(() => loadConfig(file, {}), /Unsupported factory config version/);
    writeFileSync(file, "version: 1\nmodules:\n  pullRequestReview: {}\n");
    assert.equal(loadConfig(file, {}).version, 1);
    writeFileSync(join(dir, "factory.json"), JSON.stringify({ version: 1, modules: { pullRequestReview: {} } }));
    assert.equal(loadConfig(join(dir, "factory.json"), {}).modules.pullRequestReview.enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the v1 Convocados file resolves to the same policy as the legacy one", () => {
  const legacy = load(CONVOCADOS_LEGACY);
  const modular = load(CONVOCADOS_V1);
  assert.deepEqual(permissionsOf(modular), permissionsOf(legacy));
  assert.deepEqual(Object.keys(modular.roles), Object.keys(legacy.roles));
  const { triageMode: _explicit, ...autonomy } = modular.autonomy;
  assert.deepEqual(autonomy, legacy.autonomy);
  assert.equal(triageMode(modular), triageMode(legacy));
  assert.deepEqual(modular.limits, legacy.limits);
  assert.deepEqual(modular.experts, legacy.experts);
  assert.deepEqual(modular.experts.lenses, legacy.experts.lenses);
  assert.deepEqual(modular.workspace, legacy.workspace);
  assert.deepEqual(modular.operations, legacy.operations);
  assert.equal(modular.owner, legacy.owner);
  assert.deepEqual(modular.runtime, legacy.runtime);
  assert.deepEqual(modular.modules.delivery, { ...legacy.modules.delivery, requiredChecks: [] });
  // The App identity is a deployment value (FACTORY_APP_SLUG), not part of the policy.
  assert.equal(load(CONVOCADOS_V1, { FACTORY_APP_SLUG: "convocados-master" }).identities.master.login, legacy.identities.master.login);
});

test("the release runtime pin equals the repository's own factory.yaml", () => {
  const root = load(at("factory.yaml"));
  assert.deepEqual(RELEASE_DEFAULTS.runtime, root.runtime);
  assert.deepEqual(RELEASE_DEFAULTS.identities, root.identities);
  assert.deepEqual(RELEASE_DEFAULTS.roles, root.roles);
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
    dailyIssue: { issues: "write" },
    dailyPreview: { issues: "read" },
    delivery: { contents: "write", pull_requests: "write", issues: "write", checks: "write", actions: "read" },
    operations: { issues: "write", actions: "read" },
  };
  const rank: Record<string, number> = { read: 1, write: 2 };
  const union = (...parts: Record<string, string>[]) => {
    const out: Record<string, string> = {};
    for (const part of parts) for (const [scope, level] of Object.entries(part)) if (!out[scope] || rank[level] > rank[out[scope]]) out[scope] = level;
    return out;
  };
  for (let mask = 0; mask < 16; mask++) {
    for (const publish of ["digest", "preview"]) {
      for (const merge of ["manual", "twoWayDoors"]) {
        const modules: Record<string, unknown> = {};
        const parts: Record<string, string>[] = [];
        if (mask & 1) { modules.pullRequestReview = {}; parts.push(need.review); }
        if (mask & 2) { modules.dailyReview = { publish }; parts.push(publish === "preview" ? need.dailyPreview : need.dailyIssue); }
        if (mask & 4) { modules.delivery = { merge }; parts.push(need.delivery); }
        if (mask & 8) { modules.operations = { url: "https://example.com/health" }; parts.push(need.operations); }
        const config = normalizeConfig(v1({ modules }));
        const label = `${mask}/${publish}/${merge}`;
        assert.deepEqual(appPermissions(config.modules), union(...parts), label);
        assert.deepEqual(permissionsOf(config), modulePermissions(config.modules), label);
        assert.equal(Object.keys(config.roles.merger.permissions).length > 0, Boolean(mask & 4) && merge === "twoWayDoors", `merger ${label}`);
        assert.equal(Object.keys(config.roles.reviewer.permissions).length > 0, Boolean(mask & 5), `reviewer ${label}`);
        assert.equal(Object.keys(config.roles.operator.permissions).length > 0, Boolean(mask & 8), `operator ${label}`);
        assert.equal(Object.keys(config.roles.orchestrator.permissions).length > 0, Boolean(mask & 2), `orchestrator ${label}`);
      }
    }
  }
  assert.deepEqual(appPermissions(normalizeConfig(v1({})).modules), {});
});

test("v1 settings map onto the internal autonomy, limits and checks", () => {
  const config = normalizeConfig(v1({
    modules: {
      delivery: {
        intake: "handle", merge: "twoWayDoors", conflicts: "resolve", checks: { required: ["CI / a", "CI / b"] },
        limits: { concurrentChanges: 2, concurrentReviews: 4, issuesPerDay: 0 }, generatedPaths: ["gen/**"],
      },
    },
    overrides: { limits: { attemptsPerTask: 9 } },
  }));
  assert.deepEqual(config.autonomy, { triageMode: "handle", promoteIssues: true, mergeTwoWayDoors: true, resolveConflicts: true });
  assert.deepEqual(config.limits, { concurrentChanges: 2, attemptsPerTask: 9, issuesPerDay: 0, riskLabels: [], concurrentReviews: 4 });
  assert.deepEqual(config.delivery.requiredChecks, ["CI / a", "CI / b"]);
  assert.equal(config.sources["overrides.limits.attemptsPerTask"], "file");
  assert.equal(config.sources["modules.delivery.limits.attemptsPerTask"], "default");
  assert.deepEqual(permissionsOf(config).merger, { contents: "write", pull_requests: "write", issues: "read" });
  assert.equal(normalizeConfig(v1({ modules: { delivery: {} } })).autonomy.triageMode, "off");
});

test("overrides merge last: runtime, per-role model and owner grants", () => {
  const config = normalizeConfig(v1({
    modules: { pullRequestReview: {}, dailyReview: {} },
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

test("a custom expert can be used by the daily review", () => {
  const config = normalizeConfig(v1({
    modules: { dailyReview: { experts: ["api-compat", "security"] } },
    experts: { "api-compat": { instructions: "docs/experts/api.md" } },
  }));
  // The runtime lens list has agents behind every name: a custom expert is validated, not run, so it is not in it (yet).
  assert.deepEqual(config.experts.lenses, ["security"]);
  assert.deepEqual(config.modules.dailyReview.experts, ["api-compat", "security"], "the file's own list is kept");
  assert.deepEqual(config.customExperts["api-compat"], { instructions: "docs/experts/api.md", tools: [] });
  assert.deepEqual(BUILTIN_EXPERTS.length, 8);
  // A custom expert named like a built-in overrides it by design, and the built-in still runs.
  const override = normalizeConfig(v1({
    modules: { dailyReview: { experts: ["qa", "api-compat"] } },
    experts: { qa: { instructions: "docs/experts/qa.md" }, "api-compat": { instructions: "docs/experts/api.md" } },
  }));
  assert.deepEqual(override.experts.lenses, ["qa"]);
  // explain lists the custom one once, as not executed, and never among the experts that run.
  const text = explain(config, { release: "v1.6.0" });
  assert.match(text, /^ {2}Experts {6}security$/m);
  assert.match(text, /^ {15}api-compat: custom, instructions docs\/experts\/api\.md \(validated, not executed yet\)$/m);
  assert.doesNotMatch(text, /Experts +api-compat|security, api-compat|api-compat, security/);
  const onlyCustom = normalizeConfig(v1({ modules: { dailyReview: { experts: ["api-compat"] } }, experts: { "api-compat": { instructions: "docs/experts/api.md" } } }));
  assert.deepEqual(onlyCustom.experts.lenses, []);
  assert.match(explain(onlyCustom, { release: "v1.6.0" }), /^ {2}Experts {6}none run yet/m);
});

test("a module key with no value says to write {}", () => {
  const nulls = parseSimpleYaml("version: 1\nmodules:\n  dailyReview:\n  pullRequestReview: {}\n");
  expectIssue(nulls, "modules.dailyReview", /\{\}/);
  expectIssue(parseSimpleYaml("version: 1\nmodules:\n"), "modules", /\{\}/);
  expectIssue(parseSimpleYaml("version: 1\nmodules:\n  delivery:\n    checks:\n"), "modules.delivery.checks", /\{\}/);
  expectIssue(parseSimpleYaml("version: 1\ntools:\n"), "tools", /\{\}/);
  expectIssue(parseSimpleYaml("version: 1\noverrides:\n"), "overrides", /\{\}/);
  expectIssue(v1({ modules: { delivery: true } }), "modules.delivery", /map/);
  expectIssue(v1({ modules: { delivery: [] } }), "modules.delivery", /map/);
});

test("unknown keys are errors that name their path", () => {
  expectIssue(v1({ surprise: 1 }), "surprise", /unknown key/);
  expectIssue(v1({ modules: { review: {} } }), "modules.review", /unknown key/);
  expectIssue(v1({ modules: { delivery: { merg: "manual" } } }), "modules.delivery.merg", /unknown key/);
  expectIssue(v1({ modules: { delivery: { checks: { all: [] } } } }), "modules.delivery.checks.all", /unknown key/);
  expectIssue(v1({ modules: { delivery: { limits: { speed: 1 } } } }), "modules.delivery.limits.speed", /unknown key/);
  expectIssue(v1({ tools: { t: { type: "mcp", url: "https://a.example", tokenFrom: "A_B", extra: 1 } } }), "tools.t.extra", /unknown key/);
  expectIssue(v1({ experts: { qa: { instructions: "a.md", extra: 1 } } }), "experts.qa.extra", /unknown key/);
  expectIssue(v1({ overrides: { other: {} } }), "overrides.other", /unknown key/);
  expectIssue(v1({ overrides: { runtime: { node: "24.0.0" } } }), "overrides.runtime.node", /unknown key/);
  expectIssue(v1({ overrides: { roles: { reviewer: { color: "red" } } } }), "overrides.roles.reviewer.color", /unknown key/);
});

test("legacy top-level keys are errors that name the key", () => {
  for (const key of ["identity", "identities", "roles", "autonomy", "limits", "runtime", "workspace"]) {
    expectIssue(v1({ [key]: key === "identity" ? "master" : {} }), key, /legacy key/);
  }
  assert.deepEqual(issuesOf(v1({ owner: "Cabeda" })), [], "owner is allowed in v1");
  expectIssue(v1({ owner: "not a login" }), "owner", /login/);
  expectIssue(v1({ experts: ["qa", "security"] }), "experts", /map/);
});

test("tokenFrom must be a secret name, never a value or a reserved secret", () => {
  const tool = (tokenFrom: unknown) => v1({ tools: { catalog: { type: "mcp", url: "https://catalog.example/mcp", tokenFrom } } });
  assert.deepEqual(issuesOf(tool("SERVICE_CATALOG_TOKEN")), []);
  for (const value of ["ghp_abc123SECRETvalue", "service_token", "9TOKEN", "TOKEN VALUE", "", 42]) {
    expectIssue(tool(value), "tools.catalog.tokenFrom", /secret NAME/);
  }
  expectIssue(tool("FACTORY_APP_KEY"), "tools.catalog.tokenFrom", /FACTORY_/);
  expectIssue(tool("GITHUB_TOKEN"), "tools.catalog.tokenFrom", /GITHUB_/);
  expectIssue(v1({ tools: { catalog: { type: "mcp", url: "https://catalog.example/mcp" } } }), "tools.catalog.tokenFrom", /required/);
});

test("tool definitions are checked", () => {
  const tool = (extra: Record<string, unknown>) => v1({ tools: { catalog: { type: "mcp", url: "https://catalog.example/mcp", tokenFrom: "A_B", ...extra } } });
  expectIssue(tool({ url: "http://catalog.example/mcp" }), "tools.catalog.url", /https/);
  expectIssue(tool({ url: "https://user:pw@catalog.example/mcp" }), "tools.catalog.url", /credentials/);
  expectIssue(tool({ url: "https://catalog.example/mcp?token=abc" }), "tools.catalog.url", /query/);
  expectIssue(tool({ url: "not a url" }), "tools.catalog.url", /https/);
  expectIssue(tool({ type: "http" }), "tools.catalog.type", /mcp/);
  expectIssue(v1({ tools: { "bad name": { type: "mcp", url: "https://a.example", tokenFrom: "A_B" } } }), "tools.bad name", /tool name/);
  expectIssue(v1({ tools: { catalog: { url: "https://a.example", tokenFrom: "A_B" } } }), "tools.catalog.type", /required/);
});

test("custom expert instructions must be a repository-relative .md path", () => {
  const expert = (instructions: unknown) => v1({ experts: { architecture: { instructions } } });
  assert.deepEqual(issuesOf(expert(".github/mordecai/architecture.md")), []);
  for (const value of ["/etc/passwd.md", "../outside.md", "docs/../../x.md", "docs/a.txt", "docs\\a.md", "~/a.md", "C:/a.md", "", 5]) {
    expectIssue(expert(value), "experts.architecture.instructions", /./);
  }
  expectIssue(v1({ experts: { architecture: {} } }), "experts.architecture.instructions", /required/);
  expectIssue(v1({ experts: { architecture: null } }), "experts.architecture", /^has no value; write instructions: <path to a \.md file> \(or remove the key\)$/);
});

test("custom expert names and tool references are checked", () => {
  for (const name of ["Bad", "a", "x_y", "9a", "UPPER"]) {
    expectIssue(v1({ experts: { [name]: { instructions: "a.md" } } }), `experts.${name}`, /expert name/);
  }
  expectIssue(v1({ experts: { qa: { instructions: "a.md", tools: ["missing"] } } }), "experts.qa.tools[0]", /unknown tool "missing"/);
  assert.deepEqual(issuesOf(v1({
    experts: { qa: { instructions: "a.md", tools: ["t"] } }, tools: { t: { type: "mcp", url: "https://a.example", tokenFrom: "A_B" } },
  })), []);
});

test("dailyReview.experts must be built in or defined", () => {
  expectIssue(v1({ modules: { dailyReview: { experts: ["security", "nope"] } } }), "modules.dailyReview.experts[1]", /unknown expert "nope"/);
  expectIssue(v1({ modules: { dailyReview: { experts: [] } } }), "modules.dailyReview.experts", /at least 1/);
  expectIssue(v1({ modules: { dailyReview: { experts: ["qa", "qa"] } } }), "modules.dailyReview.experts", /duplicates/);
  expectIssue(v1({ modules: { dailyReview: { experts: "qa" } } }), "modules.dailyReview.experts", /list/);
  expectIssue(v1({ modules: { dailyReview: { experts: ["Not_Valid"] } } }), "modules.dailyReview.experts[0]", /expert name/);
  assert.deepEqual(issuesOf(v1({ modules: { dailyReview: { experts: [...BUILTIN_EXPERTS] } } })), []);
});

test("the cron schedule needs five valid fields and the timezone must be accepted by Intl", () => {
  const daily = (extra: Record<string, unknown>) => v1({ modules: { dailyReview: extra } });
  for (const good of ["0 8 * * 1-5", "17 7 * * *", "*/15 * * * *", "0 0 1 JAN MON", "0 9 * * MON-FRI", "5,35 8 * * 1,3,5"]) {
    assert.deepEqual(issuesOf(daily({ schedule: good })), [], good);
    assert.equal(cronProblem(good), null, good);
  }
  for (const bad of ["0 8 * *", "0 8 * * * *", "@daily", "", "60 8 * * *", "0 24 * * *", "0 8 32 * *", "0 8 * 13 *", "0 8 * * 7", "0 8 * * 5-1", "0 8 */0 * *", "x 8 * * *"]) {
    expectIssue(daily({ schedule: bad }), "modules.dailyReview.schedule", /invalid cron/);
  }
  expectIssue(daily({ schedule: 5 }), "modules.dailyReview.schedule", /cron/);
  assert.deepEqual(issuesOf(daily({ timezone: "Europe/Lisbon" })), []);
  assert.deepEqual(issuesOf(daily({ timezone: "UTC" })), []);
  for (const bad of ["Mars/Phobos", "+01:00", "Lisbon time", "", 1]) {
    expectIssue(daily({ timezone: bad }), "modules.dailyReview.timezone", /time zone/);
  }
});

test("enumerations and limits are checked", () => {
  expectIssue(v1({ modules: { dailyReview: { publish: "post" } } }), "modules.dailyReview.publish", /preview, digest, issue/);
  expectIssue(v1({ modules: { delivery: { intake: "auto" } } }), "modules.delivery.intake", /off, advise, handle/);
  expectIssue(v1({ modules: { delivery: { merge: "auto" } } }), "modules.delivery.merge", /manual, twoWayDoors/);
  expectIssue(v1({ modules: { delivery: { conflicts: true } } }), "modules.delivery.conflicts", /manual, resolve/);
  expectIssue(v1({ modules: { operations: { url: "https://a.example", recovery: "reboot" } } }), "modules.operations.recovery", /report, restart-once/);
  expectIssue(v1({ modules: { delivery: { limits: { concurrentChanges: 0 } } } }), "modules.delivery.limits.concurrentChanges", />= 1/);
  expectIssue(v1({ modules: { delivery: { limits: { issuesPerDay: -1 } } } }), "modules.delivery.limits.issuesPerDay", />= 0/);
  expectIssue(v1({ modules: { delivery: { limits: { attemptsPerTask: "3" } } } }), "modules.delivery.limits.attemptsPerTask", /integer/);
  expectIssue(v1({ modules: { delivery: { limits: { riskLabels: ["a,b"] } } } }), "modules.delivery.limits.riskLabels[0]", /label/);
  expectIssue(v1({ overrides: { limits: { concurrentReviews: 0 } } }), "overrides.limits.concurrentReviews", />= 1/);
  expectIssue(v1({ modules: { delivery: { merge: null } } }), "modules.delivery.merge", /no value/);
});

test("paths in skills and generatedPaths must be repository-relative", () => {
  expectIssue(v1({ modules: { pullRequestReview: { skills: ["../skills"] } } }), "modules.pullRequestReview.skills[0]", /\.\./);
  expectIssue(v1({ modules: { pullRequestReview: { skills: ["/abs"] } } }), "modules.pullRequestReview.skills[0]", /absolute/);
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
  const modules = { pullRequestReview: {}, delivery: {} };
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
  const roleOverride = (role: string, permissions: Record<string, unknown>, modules: Record<string, unknown> = { pullRequestReview: {}, delivery: {} }) =>
    v1({ modules, overrides: { roles: { [role]: { permissions } } } });
  assert.deepEqual(issuesOf(roleOverride("sweeper", { pull_requests: "read" })), []);
  assert.deepEqual(issuesOf(roleOverride("orchestrator", { discussions: "write" })), []);
  expectIssue(roleOverride("reviewer", { contents: "write" }), "overrides.roles.reviewer.permissions.contents", /cannot raise/);
  // A merger no module enables (delivery with merge: manual) may be granted, up to its release profile and no further.
  assert.deepEqual(issuesOf(roleOverride("merger", { contents: "write", pull_requests: "write", issues: "read" })), []);
  expectIssue(roleOverride("merger", { issues: "write" }), "overrides.roles.merger.permissions.issues", /cannot raise issues above read, the release profile for merger/);
  expectIssue(roleOverride("reviewer", { administration: "write" }), "overrides.roles.reviewer.permissions.administration", /cannot be granted from factory\.yaml/);
  expectIssue(roleOverride("reviewer", { workflows: "read" }), "overrides.roles.reviewer.permissions.workflows", /cannot be granted from factory\.yaml/);
  expectIssue(roleOverride("reviewer", { Contents: "read" }), "overrides.roles.reviewer.permissions.Contents", /scope/);
  expectIssue(roleOverride("reviewer", { contents: "admin" }), "overrides.roles.reviewer.permissions.contents", /read, write, none/);
  expectIssue(v1({ overrides: { roles: { janitor2: {} } } }), "overrides.roles.janitor2", /unknown role/);
  expectIssue(v1({ overrides: { roles: { reviewer: { model: "no-slash" } } } }), "overrides.roles.reviewer.model", /provider\/model/);
  expectIssue(v1({ overrides: { roles: { reviewer: null } } }), "overrides.roles.reviewer", /\{\}/);
  expectIssue(v1({ overrides: { runtime: { opencode: "latest" } } }), "overrides.runtime.opencode", /pinned/);
  expectIssue(v1({ overrides: { runtime: { modelChain: ["a/b", "a/b"] } } }), "overrides.runtime.modelChain", /duplicated/);
  expectIssue(v1({ overrides: { runtime: { compaction: { buffer: "lots" } } } }), "overrides.runtime.compaction.buffer", /percentage/);
});

test("override grants are an allowlist: every scope outside it is refused with its key path, whatever the level", () => {
  const roleOverride = (role: string, permissions: Record<string, unknown>) =>
    v1({ modules: { pullRequestReview: {}, delivery: {}, dailyReview: {}, operations: { url: "https://a.example/health" } }, overrides: { roles: { [role]: { permissions } } } });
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
  // A latent role (the merger, no twoWayDoors) is refused the same way.
  expectIssue(roleOverride("merger", { workflows: "read" }), "overrides.roles.merger.permissions.workflows", /cannot be granted/);
});

test("every problem is reported at once", () => {
  const raw = v1({ roles: {}, modules: { delivery: { merge: "x" }, dailyReview: { publish: "y" } }, tools: { t: { type: "mcp" } } });
  const paths = issuesOf(raw).map((issue: { path: string }) => issue.path);
  for (const path of ["roles", "modules.delivery.merge", "modules.dailyReview.publish", "tools.t.url", "tools.t.tokenFrom"]) {
    assert.ok(paths.includes(path), `${path} in ${paths.join(", ")}`);
  }
  assert.throws(() => normalizeConfig(raw), (error: any) => error.issues.length >= 5 && error.message.split("\n").length === error.issues.length);
});

test("the default release tables are frozen and consistent with the contract", () => {
  assert.throws(() => { (RELEASE_DEFAULTS as any).roles.reviewer.permissions.contents = "write"; }, TypeError);
  assert.deepEqual(RELEASE_DEFAULTS.modules.dailyReview, {
    schedule: "17 7 * * *", timezone: "UTC", experts: [...BUILTIN_EXPERTS], publish: "digest",
  });
  assert.deepEqual(RELEASE_DEFAULTS.modules.delivery.limits, { concurrentChanges: 1, attemptsPerTask: 3, issuesPerDay: 2, riskLabels: [] });
  assert.deepEqual(RELEASE_DEFAULTS.modules.operations, { url: null, apps: [], recovery: "report" });
  assert.deepEqual(RELEASE_DEFAULTS.modules.pullRequestReview, { skills: [] });
  assert.equal(RELEASE_DEFAULTS.modules.delivery.intake, "off");
  assert.equal(RELEASE_DEFAULTS.modules.delivery.merge, "manual");
  assert.equal(RELEASE_DEFAULTS.modules.delivery.conflicts, "manual");
  // Custom defaults are honoured: a defaults table is the only source of role profiles.
  const custom = structuredClone(RELEASE_DEFAULTS);
  custom.roles.reviewer.permissions = { contents: "read" } as any;
  assert.deepEqual(normalizeConfig(v1({ modules: { pullRequestReview: {} } }), custom).roles.reviewer.permissions, { contents: "read" });
});

test("applyFactoryEnvOverrides without a sources map leaves legacy configs untouched", () => {
  const config: any = { identity: "master", identities: { master: { login: "x[bot]" } }, runtime: { modelChain: ["a/b"] }, limits: {} };
  applyFactoryEnvOverrides(config, { FACTORY_CONCURRENT_CHANGES: "2", FACTORY_OWNER: "acme" });
  assert.equal(config.limits.concurrentChanges, 2);
  assert.equal(Object.hasOwn(config, "sources"), false);
});

test("scripts/smoke-config.mjs passes for every legacy and v1 example", () => {
  for (const file of [...LEGACY_FILES, ...V1_EXAMPLES]) {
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
  const modules = schema.properties.modules;
  assert.deepEqual(keys(modules), expected(V1_KEYS.modules));
  assert.deepEqual(keys(modules.properties.pullRequestReview), expected(V1_KEYS.pullRequestReview));
  assert.deepEqual(keys(modules.properties.dailyReview), expected(V1_KEYS.dailyReview));
  assert.deepEqual(keys(modules.properties.delivery), expected(V1_KEYS.delivery));
  assert.deepEqual(keys(modules.properties.delivery.properties.checks), expected(V1_KEYS.checks));
  assert.deepEqual(keys(modules.properties.operations), expected(V1_KEYS.operations));
  assert.deepEqual(keys(schema.$defs.limits), expected(V1_KEYS.limits));
  assert.deepEqual(keys(schema.properties.experts.additionalProperties), expected(V1_KEYS.expert));
  assert.deepEqual(keys(schema.properties.tools.additionalProperties), expected(V1_KEYS.tool));
  assert.deepEqual(keys(schema.properties.overrides), expected(V1_KEYS.overrides));
  assert.deepEqual(keys(schema.properties.overrides.properties.roles.additionalProperties), expected(V1_KEYS.role));
  assert.deepEqual(keys(schema.properties.overrides.properties.runtime), expected(V1_KEYS.runtime));
  assert.deepEqual(keys(schema.properties.overrides.properties.runtime.properties.compaction), expected(V1_KEYS.compaction));
  assert.deepEqual(schema.properties.overrides.properties.roles.propertyNames.enum, [...ROLE_NAMES]);
  assert.deepEqual(schema.properties.overrides.properties.roles.additionalProperties.properties.permissions.propertyNames.enum, [...GRANTABLE_SCOPES]);
  assert.deepEqual(schema.required, ["version"]);
  for (const [name, values] of Object.entries({ publish: ["preview", "digest", "issue"], intake: ["off", "advise", "handle"] })) {
    const node = name === "publish" ? modules.properties.dailyReview.properties.publish : modules.properties.delivery.properties.intake;
    assert.deepEqual(node.enum, values);
  }
});

test("factory-kit's validator is the runtime validator, and its CLI keeps its exit codes", () => {
  const cli = at("factory-kit/src/cli.ts");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, encoding: "utf8", env: cleanEnv() });
  for (const file of V1_EXAMPLES) {
    const ok = run("validate", "--config", file);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^valid: /);
  }
  assert.match(run("validate", "--config", REVIEW_ONLY).stdout, /pullRequestReview/);
  const dir = mkdtempSync(join(tmpdir(), "factory-kit-"));
  try {
    const bad = join(dir, "bad.yaml");
    writeFileSync(bad, "version: 1\nroles:\n  reviewer: {}\nmodules:\n  dailyReview:\n");
    const invalid = run("validate", "--config", bad);
    assert.equal(invalid.status, 3);
    assert.match(invalid.stderr, /^roles: legacy key/m);
    assert.match(invalid.stderr, /^modules\.dailyReview: .*\{\}/m);
    const legacy = run("validate", "--config", at("factory.yaml"));
    assert.equal(legacy.status, 3);
    assert.match(legacy.stderr, /version: 1/);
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

const legacyBody = () => readFileSync(at("factory.yaml"), "utf8").replace(/^version:.*\n/m, "");

test("`version:` with no value and `version: \"0\"` load as legacy, like a missing key", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-v-null-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const body = legacyBody();
  writeFileSync(join(dir, "plain.yaml"), body);
  const { version: _, modules: plainModules, ...plain } = load(join(dir, "plain.yaml"));
  for (const [name, prefix] of [["empty", "version:\n"], ["quoted", 'version: "0"\n'], ["number", "version: 0\n"]]) {
    writeFileSync(join(dir, `${name}.yaml`), `${prefix}${body}`);
    const { version, modules, ...rest } = load(join(dir, `${name}.yaml`));
    assert.equal(version, 0, name);
    assert.deepEqual(rest, plain, name);
    assert.deepEqual(modules, plainModules, name);
  }
  // Anything else is still not a legacy file.
  writeFileSync(join(dir, "other.yaml"), `version: "2"\n${body}`);
  assert.throws(() => load(join(dir, "other.yaml")), /Unsupported factory config version: "2"/);
});

test("a legacy file with a top-level modules: key says to switch to version 1", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-legacy-modules-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const message = "modules: requires version: 1 at the top of factory.yaml; run `mordecai sync --migrate --sha <commit> --runtime PATH` to convert this file.";
  for (const prefix of ["", "version:\n", "version: 0\n", 'version: "0"\n']) {
    writeFileSync(join(dir, "factory.yaml"), `${prefix}modules:\n  pullRequestReview: {}\n${legacyBody()}`);
    assert.throws(() => load(join(dir, "factory.yaml")), (error: Error) => error.message === message, JSON.stringify(prefix));
  }
  // With version: 1 the same key is the module map.
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  assert.equal(load(join(dir, "factory.yaml")).modules.pullRequestReview.enabled, true);
});

test("a runtime checked out inside the consumer reads the consumer's factory.yaml from an empty working directory", (context) => {
  const consumer = mkdtempSync(join(tmpdir(), "factory-consumer-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "factory-elsewhere-"));
  context.after(() => { rmSync(consumer, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); });
  writeFileSync(join(consumer, "factory.yaml"), 'version: 1\nmodules:\n  dailyReview:\n    schedule: "5 4 * * 2"\n');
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
     process.stdout.write(JSON.stringify({ version: config.version, schedule: config.modules.dailyReview.schedule, enabled: config.modules.dailyReview.enabled }));`,
  ], { cwd: elsewhere, encoding: "utf8", env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { version: 1, schedule: "5 4 * * 2", enabled: true });
});

test("top-level unknown keys are reported in the same pass as module and section errors", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-one-pass-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = v1({
    bogus: 1, identity: "x", owner: "not a login",
    modules: { delivery: { intake: "sometimes" }, pullRequestReview: { skils: [] } },
    experts: { architecture: {} }, overrides: { roles: { nope: {} } },
  });
  const paths = issuesOf(raw).map((issue: { path: string }) => issue.path);
  assert.deepEqual(paths, ["bogus", "identity", "owner", "experts.architecture.instructions", "modules.pullRequestReview.skils", "modules.delivery.intake", "overrides.roles.nope"]);
  // The loader prints every one of them, not the first.
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nbogus: 1\nmodules:\n  delivery:\n    intake: sometimes\n  pullRequestReview:\n    skils: []\n");
  assert.throws(() => load(join(dir, "factory.yaml")), (error: Error) =>
    error.message.split("\n").length === 3 && /^bogus: unknown key/.test(error.message) &&
    /modules\.pullRequestReview\.skils: unknown key .*did you mean "skills"/.test(error.message) && /modules\.delivery\.intake: expected one of/.test(error.message));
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

test("customExpertWarnings says nothing when the daily review is disabled, however the experts are named", () => {
  const custom = { architecture: { instructions: ".github/mordecai/architecture.md", tools: [] }, billing: { instructions: ".github/mordecai/billing.md", tools: [] } };
  const config = (enabled: boolean) => ({
    customExperts: custom,
    modules: { dailyReview: { enabled, experts: ["architecture", "billing"] } },
    sources: { "modules.dailyReview.experts": "file" },
  });
  // Enabled, the same configuration warns about the override and about the custom expert; disabled, about neither.
  assert.deepEqual(customExpertWarnings(config(true)), [
    "experts.architecture overrides the built-in architecture expert; in this release the built-in still runs and .github/mordecai/architecture.md is not read",
    "dailyReview.experts: billing is a custom expert; custom experts are validated but not run in this release",
  ]);
  assert.deepEqual(customExpertWarnings(config(false)), []);
  assert.deepEqual(customExpertWarnings({ customExperts: custom, modules: {} }), []);
  assert.deepEqual(customExpertWarnings({ customExperts: custom }), []);
  assert.deepEqual(customExpertWarnings(undefined), []);
});

// ---- a role no module derives can be kept by an override, up to its release profile ----

test("overrides.roles grants a role no enabled module derives, up to the release profile; explain marks it `enabled by overrides`", () => {
  const modules = { pullRequestReview: {}, delivery: {} }; // merge: manual, so nothing derives the merger; no operations, so nothing derives the operator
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
  assert.deepEqual(rolesEnabledByOverrides({ ...kept, version: 0 }), [], "a legacy config's roles are the file's own");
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
    () => parseSimpleYaml("version: 1\nmodules:\n  dailyReview: {}\n  delivery: {}\n  dailyReview:\n    publish: issue\n"),
    { message: "duplicate key: dailyReview under modules (line 5); it is already enabled above — edit that block instead of adding another" },
  );
  assert.throws(() => parseSimpleYaml("modules:\n  delivery:\n    merge: manual\n    merge: twoWayDoors\n"), { message: "duplicate key: merge under modules.delivery (line 4)" });
  assert.throws(() => parseSimpleYaml("owner: a\nowner: b\n"), { message: "duplicate key: owner (line 2)" });
  // A list under a key is not a map: the parent path still follows the key that opened the block.
  assert.throws(() => parseSimpleYaml("version: 1\nmodules:\n  delivery:\n    generatedPaths:\n      - a\n  delivery: {}\n"), { message: /^duplicate key: delivery under modules \(line 6\)/ });
});
