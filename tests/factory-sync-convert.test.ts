import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { applyFactoryEnvOverrides, legacyConfigFrom, loadConfig, resolveRole } from "../scripts/factory/config.mjs";
import { explain } from "../scripts/factory/cli/explain.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { ConfigV1Error, GRANTABLE_SCOPES, MIGRATE_HINT, legacyModules, normalizeConfig } from "../scripts/factory/modules.mjs";
import { roleEnabled } from "../scripts/factory/role-permissions.mjs";
import { main as realMain } from "../scripts/factory/sync/cli.mjs";
import { ConversionRefused, classify, convertLegacy, emitYaml, equivalenceDifferences, equivalenceReport, loginRefusal } from "../scripts/factory/sync/convert.mjs";
import { callableFetch } from "./fixtures/callable.ts";
import { scrubProcessEnv } from "./fixtures/clean-env.ts";

// loadConfig runs in-process here; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const ROOT = join(import.meta.dirname, "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const WORKFLOW = ".github/workflows/mordecai.yml";
type Main = typeof realMain;
type Context = { after: (fn: () => void) => void };

const EXAMPLES = ["examples/web-app.factory.yaml", "examples/dotfiles.factory.yaml", "factory.yaml"];
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const parse = (path: string) => parseSimpleYaml(read(path));

/** What a maintainer exports before converting: version 1 takes the bot login from FACTORY_APP_SLUG. */
const slugEnv = (login: string) => ({ FACTORY_APP_SLUG: login.replace(/\[bot\]$/, "") });
const DOTFILES_ENV = slugEnv("your-app[bot]");
const exampleEnv = (example: string) => slugEnv(loadConfig(join(ROOT, example), {}).identities.master.login);
/** The converted file as the runtime loads it: normalized, then the environment applied. */
const convertedFrom = (yaml: string, env: Record<string, string> = DOTFILES_ENV) => applyFactoryEnvOverrides(normalizeConfig(parseSimpleYaml(yaml)), env);

/** The refusal when FACTORY_APP_SLUG is set to something other than the login the file declares. */
const mismatch = (set: string, login: string, identity = "master") => {
  const slug = login.replace(/\[bot\]$/, "");
  return `FACTORY_APP_SLUG=${set} does not match identities.${identity}.login ${login}. Version 1 takes the login from FACTORY_APP_SLUG. ` +
    `Run again with FACTORY_APP_SLUG=${slug} (and set the repository variable: gh variable set FACTORY_APP_SLUG --body ${slug})`;
};

function scratch(context: Context): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-convert-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function legacyDocument(extra: Record<string, unknown> = {}, roles: Record<string, Record<string, string>> = {}) {
  const base = parse("examples/dotfiles.factory.yaml");
  for (const [role, permissions] of Object.entries(roles)) base.roles[role].permissions = permissions;
  return { ...base, ...extra };
}

const refusalPaths = (raw: unknown): string[] => {
  try {
    convertLegacy(raw);
  } catch (error) {
    assert.ok(error instanceof ConversionRefused, String(error));
    return error.issues.map((issue: { path: string }) => issue.path);
  }
  return [];
};

// ---- the conversion of the three real legacy files ----

for (const example of EXAMPLES) {
  test(`${example} converts to a version 1 file that parses, explains and behaves like the legacy file`, () => {
    const raw = parse(example);
    const { yaml, warnings } = convertLegacy(raw);
    assert.match(yaml, /^version: 1\n/);
    assert.doesNotMatch(yaml, /#/, "no comments");
    assert.equal(convertLegacy(raw).yaml, yaml, "deterministic");

    // The existing parser reads it, and it is a valid version 1 file.
    const env = exampleEnv(example);
    const converted = convertedFrom(yaml, env);
    const legacy = loadConfig(join(ROOT, example), env);
    assert.deepEqual(equivalenceDifferences(legacy, converted), []);
    // Every role the legacy file enables stays enabled (the workflows gate on this, not on the module), and logs in as before.
    for (const role of Object.keys(legacy.roles)) {
      assert.equal(roleEnabled(converted, role), roleEnabled(legacy, role), `${example}: ${role} enabled`);
      assert.equal(resolveRole(converted, role).login, resolveRole(legacy, role).login, `${example}: ${role} login`);
    }
    assert.deepEqual(converted.roles, legacy.roles);

    // Every key the legacy file says survives, role by role (the gate is not the only witness).
    assert.deepEqual(converted.limits, { ...legacy.limits, ...(legacy.limits.riskLabels ? {} : { riskLabels: [] }) });
    assert.deepEqual(converted.experts.lenses, legacy.experts.lenses);
    assert.deepEqual(converted.workspace.generatedPaths, legacy.workspace.generatedPaths);
    assert.equal(converted.owner, legacy.owner);
    assert.deepEqual(converted.runtime, legacy.runtime);
    assert.deepEqual(converted.operations, legacy.operations);
    assert.deepEqual(converted.autonomy.promoteIssues, legacy.autonomy.promoteIssues === true);

    // The identity goes, and the warning names the login and where it comes from now.
    const login = legacy.identities.master.login;
    assert.ok(warnings.some((line) => line.includes(login) && line.includes("FACTORY_APP_SLUG")), warnings.join("\n"));

    // It loads and explains like any version 1 file.
    const dir = mkdtempSync(join(tmpdir(), "mordecai-convert-explain-"));
    try {
      writeFileSync(join(dir, "factory.yaml"), yaml);
      const text = explain(loadConfig(join(dir, "factory.yaml"), {}), { release: "v1.6.0" });
      assert.match(text, /^Mordecai v1\.6\.0 · factory\.yaml v1\n/);
      assert.match(text, /pullRequestReview {2}enabled/);
      assert.equal(/delivery {11}enabled/.test(text), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("the web-app conversion is exactly this file, and means what the hand-written version 1 example means", () => {
  const { yaml, warnings } = convertLegacy(parse("examples/web-app.factory.yaml"));
  assert.equal(yaml, `version: 1
owner: owner
modules:
  pullRequestReview: {}
  dailyReview:
    experts: [ux, architecture, qa, tester, security, devops, sre, product]
    publish: issue
  delivery:
    intake: handle
    merge: twoWayDoors
    conflicts: resolve
    limits:
      concurrentChanges: 3
      attemptsPerTask: 10
      issuesPerDay: 6
      riskLabels: [database]
    generatedPaths: [src/generated/types.d.ts]
  operations:
    url: https://app.example.com/api/health
    apps: [app, app-scheduler]
    recovery: restart-once
overrides:
  roles:
    orchestrator:
      permissions:
        discussions: write
    sweeper:
      permissions:
        pull_requests: read
`);
  // Every value the legacy file sets that the release default would change, then the dropped identity.
  assert.deepEqual(warnings, [
    "dailyReview.publish: issue (legacy behaviour; the release default is digest)",
    "delivery.intake: handle (legacy behaviour; the release default is off)",
    "delivery.merge: twoWayDoors (legacy behaviour; the release default is manual)",
    "delivery.conflicts: resolve (legacy behaviour; the release default is manual)",
    "delivery.limits.concurrentChanges: 3 (legacy behaviour; the release default is 1)",
    "delivery.limits.attemptsPerTask: 10 (legacy behaviour; the release default is 3)",
    "delivery.limits.issuesPerDay: 6 (legacy behaviour; the release default is 2)",
    'delivery.limits.riskLabels: ["database"] (legacy behaviour; the release default is [])',
    'delivery.generatedPaths: ["src/generated/types.d.ts"] (legacy behaviour; the release default is [])',
    "identities.master.login web-app-factory[bot] is dropped: version 1 has no identity key, and FACTORY_APP_SLUG provides the bot login (set it to web-app-factory)",
  ]);
  const written = normalizeConfig(parseSimpleYaml(yaml));
  const example = normalizeConfig(parse("examples/v1/web-app.factory.yaml"));
  for (const key of ["roles", "autonomy", "limits", "experts", "runtime", "workspace", "delivery", "operations", "owner", "modules"]) {
    assert.deepEqual(written[key], example[key], key);
  }
});

test("a grant no enabled module would use is carried as an explicit override, never dropped: the workflows gate on the role", () => {
  for (const example of ["examples/dotfiles.factory.yaml", "factory.yaml"]) {
    const raw = parse(example);
    const { yaml, warnings } = convertLegacy(raw);
    assert.deepEqual(warnings.filter((line) => /dropped/.test(line) && !/identit/.test(line)), [], "no grant is dropped");
    const overrides = parseSimpleYaml(yaml).overrides.roles;
    // The merger holds what the release profile gives it although autonomy.mergeTwoWayDoors is false; so does the operator without operations.
    assert.deepEqual(overrides.merger, { permissions: { contents: "write", issues: "read", pull_requests: "write" } }, example);
    assert.deepEqual(overrides.operator, { permissions: { actions: "read", issues: "write" } }, example);
    const converted = convertedFrom(yaml, exampleEnv(example));
    assert.deepEqual(converted.roles.merger.permissions, raw.roles.merger.permissions);
    assert.deepEqual(converted.roles.operator.permissions, raw.roles.operator.permissions);
    assert.equal(roleEnabled(converted, "merger"), true, `${example}: factory-automerge.yml gates on \`role-permissions enabled merger\``);
    assert.equal(converted.modules.delivery.merge, "manual", "the module still says manual: the role is the owner's explicit grant");
  }
});

test("a latent grant above the release profile is refused, one the release profile does not carry is an explicit grant", () => {
  assert.deepEqual(refusalPaths(legacyDocument({}, { merger: { contents: "write", pull_requests: "write", issues: "write" } })), ["roles.merger.permissions.issues"]);
  const { yaml } = convertLegacy(legacyDocument({}, { operator: { issues: "write", discussions: "read" } }));
  assert.deepEqual(parseSimpleYaml(yaml).overrides.roles.operator, { permissions: { discussions: "read", issues: "write" } });
});

// ---- roles and runtime: only what differs from what the modules derive ----

test("role permissions become overrides only where they differ: lowered, removed, or a scope no release profile has", () => {
  const raw = legacyDocument({}, {
    reviewer: { contents: "read", pull_requests: "write", issues: "read", checks: "read" },
    repairer: { contents: "write", pull_requests: "write", issues: "write" },
    orchestrator: { issues: "write", discussions: "write" },
  });
  const { yaml } = convertLegacy(raw);
  const overrides = parseSimpleYaml(yaml).overrides.roles;
  assert.deepEqual(overrides.reviewer, { permissions: { checks: "read" } });
  assert.deepEqual(overrides.repairer, { permissions: { actions: "none" } });
  assert.deepEqual(overrides.orchestrator, { permissions: { discussions: "write" } });
  // merger and operator are held by the legacy file though no module uses them: explicit grants.
  assert.deepEqual(Object.keys(overrides).sort(), ["merger", "operator", "orchestrator", "repairer", "reviewer", "sweeper"]);
  const converted = convertedFrom(yaml);
  assert.deepEqual(converted.roles.repairer.permissions, { contents: "write", pull_requests: "write", issues: "write" });
  assert.deepEqual(equivalenceDifferences({ ...loadFrom(raw) }, converted), []);
});

/** The legacy config a parsed file describes, without touching the disk, under the environment the migration runs in. */
function loadFrom(raw: any, env: Record<string, string> = DOTFILES_ENV) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-convert-load-"));
  try {
    const file = join(dir, "factory.json");
    writeFileSync(file, JSON.stringify(raw));
    return loadConfig(file, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a role model carries over, and a runtime pin is written only where it differs from the release", () => {
  const same = legacyDocument();
  assert.equal(parseSimpleYaml(convertLegacy(same).yaml).overrides?.runtime, undefined, "a runtime equal to the release default says nothing");

  const raw = legacyDocument({
    runtime: {
      opencode: "2.5.0", browser: "0.45.0",
      modelChain: ["acme/model-a", "opencode-go/deepseek-v4.1-flash"],
      compaction: { keepTokens: 8000, buffer: "15%" },
    },
  });
  raw.roles.reviewer.model = "acme/reviewer-1";
  const { yaml } = convertLegacy(raw);
  const document = parseSimpleYaml(yaml);
  assert.deepEqual(document.overrides.runtime, {
    opencode: "2.5.0",
    modelChain: ["acme/model-a", "opencode-go/deepseek-v4.1-flash"],
    compaction: { keepTokens: 8000 },
  });
  assert.deepEqual(document.overrides.roles.reviewer, { model: "acme/reviewer-1" });
  const converted = convertedFrom(yaml);
  assert.deepEqual(equivalenceDifferences(loadFrom(raw), converted), []);
  assert.equal(converted.runtime.compaction.buffer, "15%");
});

test("limits, checks and generated paths follow delivery; without delivery limits become overrides and the rest is refused", () => {
  const withDelivery = legacyDocument({ limits: { concurrentChanges: 2, attemptsPerTask: 4, issuesPerDay: 5, riskLabels: ["db"] }, delivery: { requiredChecks: ["Build (linux)"] }, workspace: { generatedPaths: ["dist/x.js"] } });
  const document = parseSimpleYaml(convertLegacy(withDelivery).yaml);
  assert.deepEqual(document.modules.delivery.limits, { concurrentChanges: 2, attemptsPerTask: 4, issuesPerDay: 5, riskLabels: ["db"] });
  assert.deepEqual(document.modules.delivery.checks, { required: ["Build (linux)"] });
  assert.deepEqual(document.modules.delivery.generatedPaths, ["dist/x.js"]);

  const reviewOnly = legacyDocument({ limits: { concurrentChanges: 2, attemptsPerTask: 4, issuesPerDay: 5 } });
  for (const role of ["implementer", "repairer", "integrator", "janitor", "sweeper"]) reviewOnly.roles[role].permissions = {};
  reviewOnly.autonomy = { promoteIssues: false, mergeTwoWayDoors: false, resolveConflicts: false };
  const review = parseSimpleYaml(convertLegacy(reviewOnly).yaml);
  assert.equal(review.modules.delivery, undefined);
  assert.deepEqual(review.overrides.limits, { concurrentChanges: 2, attemptsPerTask: 4, issuesPerDay: 5 });
  assert.deepEqual(equivalenceDifferences(loadFrom(reviewOnly), applyFactoryEnvOverrides(normalizeConfig(review), DOTFILES_ENV)), []);

  reviewOnly.workspace = { generatedPaths: ["dist/x.js"] };
  reviewOnly.delivery = { requiredChecks: ["Build"] };
  reviewOnly.autonomy = { promoteIssues: true };
  assert.deepEqual(refusalPaths(reviewOnly).sort(), ["autonomy.triageMode", "delivery.requiredChecks", "workspace.generatedPaths"]);
});

// ---- what version 1 cannot say is refused, naming the key path ----

test("a file whose roles cannot be expressed is refused with the key path of each one", () => {
  // Above the release profile: version 1 can only lower a permission.
  assert.deepEqual(refusalPaths(legacyDocument({}, { reviewer: { contents: "write", pull_requests: "write", issues: "read", checks: "write" } })), ["roles.reviewer.permissions.contents"]);
  // Never grantable, and not a level version 1 knows.
  assert.deepEqual(refusalPaths(legacyDocument({}, { orchestrator: { issues: "write", workflows: "write" } })), ["roles.orchestrator.permissions.workflows"]);
  assert.deepEqual(refusalPaths(legacyDocument({}, { orchestrator: { issues: "admin" } })), ["roles.orchestrator.permissions.issues"]);
  // One bot login: a role on another identity has no version 1 spelling.
  const split = legacyDocument();
  split.roles.reviewer.identity = "reviewer";
  assert.deepEqual(refusalPaths(split), ["identity reviewer"]);
  // Several at once, in one report.
  const several = legacyDocument({}, { reviewer: { contents: "write" }, merger: { administration: "write" } });
  assert.deepEqual(refusalPaths(several).sort(), ["roles.merger.permissions.administration", "roles.reviewer.permissions.contents"]);
  assert.throws(() => convertLegacy(several), (error: Error) => error instanceof ConversionRefused && /^roles\.reviewer\.permissions\.contents: write is above the read the release profile gives reviewer/m.test(error.message));
});

test("other legacy settings version 1 has no place for are refused with their key path", () => {
  assert.deepEqual(refusalPaths(legacyDocument({ experts: { orchestratorPrompt: "custom.md", lenses: ["security"] } })), ["experts.orchestratorPrompt"]);
  assert.deepEqual(refusalPaths(legacyDocument({ experts: { orchestratorPrompt: ".opencode/prompts/daily-orchestrator.md", lenses: ["security", "billing"] } })), ["experts.lenses[1]"]);
  assert.deepEqual(refusalPaths(legacyDocument({ feedback: { reportFactoryDefects: true } })), ["feedback"]);
  assert.deepEqual(refusalPaths(legacyDocument({ autonomy: { triageMode: "sometimes" } })), ["autonomy.triageMode"]);
  assert.deepEqual(refusalPaths(legacyDocument({ autonomy: { promoteIssues: true, speed: "fast" } })), ["autonomy.speed"]);
  assert.deepEqual(refusalPaths(legacyDocument({ limits: { concurrentChanges: 1, cap: 4 } })), ["limits.cap"]);
  assert.deepEqual(refusalPaths(legacyDocument({ runtime: { opencode: "2.4.5", gpu: true } })), ["runtime.gpu"]);
  assert.deepEqual(refusalPaths(legacyDocument({ overrides: {} })), ["overrides"]);
  assert.deepEqual(refusalPaths(legacyDocument({ owner: "not a login" })), ["owner"]);
  assert.deepEqual(refusalPaths(legacyDocument({ operations: { apps: ["x"] } })), ["modules.operations.url"]);
  assert.deepEqual(refusalPaths([]), ["(file)"]);
});

// ---- a stray modules: block next to legacy keys ----

test("a stray modules: block that agrees with the conversion is kept as the author wrote it; one that conflicts refuses naming the keys", () => {
  const { yaml: plain } = convertLegacy(legacyDocument());
  const modules = parseSimpleYaml(plain).modules;

  const agreeing = legacyDocument({ modules: { ...modules, dailyReview: { ...modules.dailyReview, schedule: "5 4 * * 2" } } });
  const kept = parseSimpleYaml(convertLegacy(agreeing).yaml);
  assert.equal(kept.modules.dailyReview.schedule, "5 4 * * 2", "the block's own keys are kept");
  assert.deepEqual(kept.modules.delivery, modules.delivery);
  assert.deepEqual(kept.overrides, parseSimpleYaml(plain).overrides);

  // A version: 1 file that still carries legacy keys is the same case.
  assert.equal(classify({ version: 1, ...agreeing }), "mixed");
  assert.equal(classify(agreeing), "mixed");
  assert.equal(classify({ version: 1, modules }), "v1");
  assert.equal(classify({ modules }), "versionless");
  assert.equal(classify(legacyDocument()), "legacy");
  assert.equal(classify({ version: 2 }), "other");

  const conflicting = legacyDocument({ modules: { pullRequestReview: {}, delivery: { intake: "off", merge: "twoWayDoors", limits: { concurrentChanges: 9 } }, operations: { url: "https://example.com/health" } } });
  const paths = refusalPaths(conflicting);
  // conflicts and the other two limits are the same on both sides, so they are not conflicts.
  assert.deepEqual(paths, [
    "modules.dailyReview", "modules.delivery.intake", "modules.delivery.merge", "modules.delivery.limits.concurrentChanges", "modules.operations",
  ]);
  assert.throws(() => convertLegacy(conflicting), /modules\.delivery\.merge: the modules: block says "twoWayDoors", the legacy keys say "manual"/);
  assert.throws(() => convertLegacy(conflicting), /modules\.dailyReview: the legacy keys enable it, but the modules: block does not/);
  // A block that is not valid version 1 is refused for that.
  assert.deepEqual(refusalPaths(legacyDocument({ modules: { pullRequestReview: { skils: [] } } })), ["modules.pullRequestReview.skils"]);
});

// ---- the plan and --apply, through the real CLI code path ----

/** The environment a maintainer runs in: FACTORY_APP_SLUG is the slug of the login the repository's file names. */
function envOf(dir: string): Record<string, string> {
  for (const name of ["factory.yaml", "factory.json"]) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    const raw = name.endsWith(".json") ? JSON.parse(readFileSync(file, "utf8")) : parseSimpleYaml(readFileSync(file, "utf8"));
    const login = raw.identities?.[raw.identity ?? "master"]?.login;
    if (typeof login === "string") return slugEnv(login);
  }
  return {};
}

function run(dir: string, argv: string[], main: Main = realMain, env: Record<string, string> = envOf(dir)) {
  const out: string[] = [];
  const err: string[] = [];
  return main(["--forge", "github", "--sha", SHA, ...argv], {
    cwd: dir, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), env,
    git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch, migrateSource: { read: async () => null },
  } as any).then((status: number) => ({ status, out: out.join(""), err: err.join("") }));
}

const files = (dir: string) => ({ config: readFileSync(join(dir, "factory.yaml"), "utf8"), hasWorkflow: existsSync(join(dir, WORKFLOW)) });

test("--migrate prints the conversion and the converted file; --apply writes both in one go, and a second run has nothing to migrate", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), read("examples/web-app.factory.yaml"));
  const expected = convertLegacy(parse("examples/web-app.factory.yaml"));

  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 0, plan.err);
  assert.match(plan.out, /^ {2}convert {3}factory\.yaml \(legacy → version 1\)$/m);
  assert.ok(plan.out.includes(`Converted factory.yaml:\n-----\n${expected.yaml}-----\n`), plan.out);
  assert.match(plan.out, /^ {2}add {7}\.github\/workflows\/mordecai\.yml$/m);
  assert.match(plan.out, /Conversion notes:\n {2}- dailyReview\.publish: issue \(legacy behaviour; the release default is digest\)\n/);
  assert.match(plan.out, /^ {2}- identities\.master\.login web-app-factory\[bot\] is dropped: .*FACTORY_APP_SLUG/m);
  assert.match(plan.out, /comments are not carried over; git history keeps them/);
  assert.match(plan.out, /This was a plan\. Re-run with --apply/);
  assert.equal(files(dir).config, read("examples/web-app.factory.yaml"), "a plan writes nothing");
  assert.equal(files(dir).hasWorkflow, false);

  const apply = await run(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 0, apply.err);
  assert.match(apply.out, /^converted factory\.yaml to version 1$/m);
  assert.match(apply.out, /^wrote \.github\/workflows\/mordecai\.yml$/m);
  assert.equal(files(dir).config, expected.yaml);
  assert.equal(files(dir).hasWorkflow, true);
  // The converted file is an ordinary version 1 file: the loader, the equivalence and sync --check agree.
  assert.equal(loadConfig(join(dir, "factory.yaml"), {}).version, 1);
  const check = await run(dir, ["--check"]);
  assert.equal(check.status, 0, check.err + check.out);

  const again = await run(dir, ["--migrate"]);
  assert.equal(again.status, 0, again.err);
  assert.equal(again.out, "Nothing to migrate.\nNo copied factory-*.yml workflows found.\n");
});

test("a factory.json converts to JSON, parsed back to exactly the YAML conversion", async (context) => {
  const dir = scratch(context);
  const legacy = parse("examples/web-app.factory.yaml");
  writeFileSync(join(dir, "factory.json"), JSON.stringify(legacy));
  const expected = convertLegacy(legacy);

  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 0, plan.err);
  assert.match(plan.out, /^ {2}convert {3}factory\.json \(legacy → version 1\)$/m);
  assert.doesNotMatch(plan.out, /comments are not carried over/);
  const apply = await run(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 0, apply.err);
  const text = readFileSync(join(dir, "factory.json"), "utf8");
  assert.equal(text, `${JSON.stringify(parseSimpleYaml(expected.yaml), null, 2)}\n`);
  assert.deepEqual(Object.keys(JSON.parse(text)).slice(0, 2), ["version", "owner"], "version first");
  const env = exampleEnv("examples/web-app.factory.yaml");
  assert.deepEqual(equivalenceDifferences(loadFrom(legacy, env), loadConfig(join(dir, "factory.json"), env)), []);
  assert.equal(existsSync(join(dir, "factory.yaml")), false, "no YAML file appears");
  assert.equal((await run(dir, ["--check"])).status, 0);
});

/**
 * The behavior under test, against any `main`: a legacy file whose conversion would behave differently is printed with
 * its differences and --apply refuses (exit 2) without writing anything. Here: delivery with no attemptsPerTask, which
 * version 1 would fill in from the release.
 */
async function refusesWhatWouldDiffer(main: Main, context: Context) {
  const dir = scratch(context);
  const legacy = legacyDocument({ limits: { concurrentChanges: 2, issuesPerDay: 5 } });
  const text = JSON.stringify(legacy, null, 2);
  writeFileSync(join(dir, "factory.json"), text);

  // A plan with a blocked entry fails: exit 2, the plan still printed.
  const plan = await run(dir, ["--migrate"], main);
  assert.equal(plan.status, 2, plan.err);
  assert.match(plan.err, /^mordecai sync: nothing was changed\. the converted factory\.json does not behave like the legacy one \(1 difference above\)$/m);
  assert.match(plan.out, /^ {2}blocked {3}factory\.json \(legacy → version 1; differs: limits\.attemptsPerTask; pass --accept-defaults\)$/m);
  assert.doesNotMatch(plan.out, /^ {2}convert /m, "a blocked conversion is not listed as a conversion");
  assert.match(plan.out, /The converted factory\.json does not behave like the legacy one:\n {2}- limits\.attemptsPerTask: legacy none, converted 3\n/);
  assert.match(plan.out, /1 of these exist only because the legacy file omits the key.*pass --accept-defaults to accept it\./);
  assert.doesNotMatch(plan.out, /Re-run with --apply/);

  const apply = await run(dir, ["--migrate", "--apply"], main);
  assert.equal(apply.status, 2, apply.out);
  assert.match(apply.err, /^mordecai sync: nothing was changed\. the converted factory\.json does not behave like the legacy one \(1 difference above\)$/m);
  assert.equal(readFileSync(join(dir, "factory.json"), "utf8"), text);
  assert.equal(existsSync(join(dir, WORKFLOW)), false, "the workflow was not written either");
}

test("a conversion that would behave differently prints the difference, and --apply refuses with exit 2", async (context) => {
  await refusesWhatWouldDiffer(realMain, context);
});

/** A copy of scripts/factory with one source line changed; imports sync from it. */
async function mutantMain(context: Context, file: string, from: string, to: string): Promise<Main> {
  const copy = scratch(context);
  cpSync(join(ROOT, "scripts/factory"), join(copy, "factory"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(copy, "package.json"));
  const path = join(copy, "factory/sync", file);
  const source = readFileSync(path, "utf8");
  assert.ok(source.includes(from), `the line this mutant changes is still in ${file}: ${from}`);
  writeFileSync(path, source.replace(from, to));
  return ((await import(pathToFileURL(join(copy, "factory/sync/cli.mjs")).href)) as { main: Main }).main;
}

test("mutant: a gate that finds no difference fails the refusal test", async (context) => {
  const mutant = await mutantMain(context, "convert.mjs", "  return { differences, defaults };", "  return { differences: [], defaults: [] };");
  await assert.rejects(() => refusesWhatWouldDiffer(mutant, context), { name: "AssertionError" });
});

/** The behavior under test: the dotfiles example converts, applies, and is equivalent (its sweeper permission is an override). */
async function appliesDotfiles(main: Main, context: Context) {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), read("examples/dotfiles.factory.yaml"));
  const apply = await run(dir, ["--migrate", "--apply"], main);
  assert.equal(apply.status, 0, apply.err + apply.out);
  assert.match(files(dir).config, /pull_requests: read/);
  assert.equal(files(dir).hasWorkflow, true);
}

test("the dotfiles example applies; a conversion that forgets role overrides is caught by the gate", async (context) => {
  await appliesDotfiles(realMain, context);
  const mutant = await mutantMain(context, "convert.mjs", "      if (Object.keys(permissions).length > 0) entry.permissions = sorted(permissions);\n    }\n    if (Object.keys(entry)", "    }\n    if (Object.keys(entry)");
  await assert.rejects(() => appliesDotfiles(mutant, context), { name: "AssertionError" });
});

test("a legacy file that cannot be converted prints the key paths, blocks the caller, and --apply exits 2 without writing", async (context) => {
  const dir = scratch(context);
  const text = read("examples/dotfiles.factory.yaml").replace("      contents: read\n      pull_requests: write\n      issues: read\n      checks: write", "      contents: write\n      pull_requests: write\n      issues: read\n      checks: write");
  assert.notEqual(text, read("examples/dotfiles.factory.yaml"));
  writeFileSync(join(dir, "factory.yaml"), text);

  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 2, "a plan with a blocked entry exits 2");
  assert.match(plan.err, /^mordecai sync: nothing was changed\. factory\.yaml cannot be converted to version 1: roles\.reviewer\.permissions\.contents: /m);
  assert.match(plan.out, /^ {2}blocked {3}factory\.yaml \(legacy → version 1; cannot be converted\)\n {14}roles\.reviewer\.permissions\.contents: write is above the read/m);
  assert.match(plan.out, /^ {2}blocked {3}\.github\/workflows\/mordecai\.yml \(fix factory\.yaml first\)$/m);
  assert.doesNotMatch(plan.out, /Re-run with --apply|Converted factory/);

  const apply = await run(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 2);
  assert.match(apply.err, /^mordecai sync: nothing was changed\. factory\.yaml cannot be converted to version 1: roles\.reviewer\.permissions\.contents: /m);
  assert.equal(files(dir).config, text);
  assert.equal(files(dir).hasWorkflow, false);
});

test("a legacy file with a stray modules: key: an agreeing block is kept and applied, a conflicting one is reported and refused", async (context) => {
  const dir = scratch(context);
  const legacy = read("examples/web-app.factory.yaml");
  const agreeing = convertLegacy(parse("examples/web-app.factory.yaml")).yaml;
  const modules = agreeing.slice(agreeing.indexOf("modules:"), agreeing.indexOf("overrides:"));
  const stray = modules.replace("    publish: issue\n", '    publish: issue\n    schedule: "5 4 * * 2"\n');
  writeFileSync(join(dir, "factory.yaml"), `${legacy}${stray}`);

  const apply = await run(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 0, apply.err);
  const written = parseSimpleYaml(files(dir).config);
  assert.equal(written.version, 1);
  assert.equal(written.modules.dailyReview.schedule, "5 4 * * 2", "the block was kept");
  assert.deepEqual(written.overrides.roles.sweeper, { permissions: { pull_requests: "read" } });
  assert.equal(loadConfig(join(dir, "factory.yaml"), {}).modules.dailyReview.schedule, "5 4 * * 2");

  // The web-app legacy file with a one-module stray block: the other three modules conflict.
  const bad = scratch(context);
  const mixed = `${legacy}modules:\n  pullRequestReview: {}\n`;
  writeFileSync(join(bad, "factory.yaml"), mixed);
  const plan = await run(bad, ["--migrate"]);
  assert.equal(plan.status, 2, plan.err);
  assert.match(plan.err, /; remove the modules: block you added, or make it match the legacy keys$/m);
  for (const key of ["modules.dailyReview", "modules.delivery", "modules.operations"]) {
    assert.match(plan.out, new RegExp(`^ {14}${key.replace(".", "\\.")}: the legacy keys enable it, but the modules: block does not$`, "m"));
  }
  assert.match(plan.out, /^ {2}blocked {3}\.github\/workflows\/mordecai\.yml \(fix factory\.yaml first\)$/m);
  assert.doesNotMatch(plan.out, /Re-run with --apply/);
  const refused = await run(bad, ["--migrate", "--apply"]);
  assert.equal(refused.status, 2);
  assert.match(refused.err, /nothing was changed\. factory\.yaml cannot be converted to version 1: modules\.dailyReview: .*; remove the modules: block you added, or make it match the legacy keys$/m);
  assert.equal(files(bad).config, mixed);
  assert.equal(files(bad).hasWorkflow, false);

  // version: 1 with legacy keys is the same conversion, and says so as a config error elsewhere.
  const versioned = scratch(context);
  writeFileSync(join(versioned, "factory.yaml"), `version: 1\n${read("examples/dotfiles.factory.yaml")}`);
  assert.throws(() => loadConfig(join(versioned, "factory.yaml"), {}), (error: Error) => error instanceof ConfigV1Error && error.message.endsWith(`\n${MIGRATE_HINT}`));
  const converted = await run(versioned, ["--migrate", "--apply"]);
  assert.equal(converted.status, 0, converted.err);
  assert.equal(loadConfig(join(versioned, "factory.yaml"), {}).version, 1);
});

test("the plain conversion warns about nothing when the legacy file is already minimal; the release's runtime values it omits are defaults", () => {
  const minimal = { owner: "acme", roles: { reviewer: { permissions: { contents: "read", pull_requests: "write", issues: "read", checks: "write" } } } };
  const { yaml, warnings } = convertLegacy(minimal);
  assert.equal(yaml, "version: 1\nowner: acme\nmodules:\n  pullRequestReview: {}\n");
  assert.deepEqual(warnings, []);
  // The file states no runtime: version 1 writes the release's, and each value is a default (not a difference) the maintainer accepts.
  const report = equivalenceReport(loadFrom(minimal, {}), normalizeConfig(parseSimpleYaml(yaml)));
  // A role whose identity declares no login resolves none; the converted file acts as the release's bot.
  assert.deepEqual(report.differences, ['roles.reviewer.login: legacy none, converted "mordecai-factory[bot]"']);
  // The limits are filled in with the release's values whether or not delivery is enabled (this file enables only pullRequestReview).
  assert.deepEqual(report.defaults, [
    "limits.concurrentChanges: legacy none, converted 1",
    "limits.attemptsPerTask: legacy none, converted 3",
    "limits.issuesPerDay: legacy none, converted 2",
    "runtime.opencode: legacy none, converted \"2.4.5\"",
    "runtime.browser: legacy none, converted \"0.45.0\"",
    'runtime.modelChain: legacy none, converted ["opencode-go/muse-ember-1.1-free","opencode-go/deepseek-v4.1-flash"]',
    "runtime.compaction.keepTokens: legacy none, converted 16000",
    "runtime.compaction.buffer: legacy none, converted \"15%\"",
  ]);
});

test("a runtime key the legacy file states that comes out different is a real difference; one it omits is a default, whatever the key", () => {
  const stated = { opencode: "2.5.0", browser: "0.40.0", modelChain: ["acme/model-a"], compaction: { keepTokens: 8000, buffer: "20%" } };
  const raw = legacyDocument({ runtime: stated });
  const legacy = loadFrom(raw);
  const converted = convertedFrom(convertLegacy(raw).yaml);
  assert.deepEqual(equivalenceReport(legacy, converted), { differences: [], defaults: [] }, "the conversion carries every stated value");
  // A converted file that would run something else is a hard difference for each key, never listed as a default.
  const release = normalizeConfig(parseSimpleYaml("version: 1\nmodules:\n  pullRequestReview: {}\n"));
  const report = equivalenceReport(legacy, applyFactoryEnvOverrides(release, DOTFILES_ENV));
  assert.deepEqual(report.defaults, []);
  assert.deepEqual(report.differences.filter((line) => line.startsWith("runtime.")).map((line) => line.split(":")[0]), [
    "runtime.opencode", "runtime.browser", "runtime.modelChain", "runtime.compaction.keepTokens", "runtime.compaction.buffer",
  ]);
  // The other way: the file omits each key, so each one is a default, and none is a difference.
  const omitted = legacyDocument();
  delete omitted.runtime;
  const defaultsOnly = equivalenceReport(loadFrom(omitted), applyFactoryEnvOverrides(release, DOTFILES_ENV));
  assert.deepEqual(defaultsOnly.defaults.map((line) => line.split(":")[0]).filter((key) => key.startsWith("runtime.")), [
    "runtime.opencode", "runtime.browser", "runtime.modelChain", "runtime.compaction.keepTokens", "runtime.compaction.buffer",
  ]);
  assert.deepEqual(defaultsOnly.differences.filter((line) => line.startsWith("runtime.")), []);
});

test("a legacy file that omits runtime.opencode, browser or compaction is blocked until --accept-defaults, and the plan lists each", async (context) => {
  const dir = scratch(context);
  const legacy = parse("examples/dotfiles.factory.yaml");
  delete legacy.runtime.opencode;
  delete legacy.runtime.browser;
  delete legacy.runtime.compaction;
  writeFileSync(join(dir, "factory.json"), JSON.stringify(legacy));
  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 2, plan.out);
  assert.match(plan.out, /^ {2}blocked {3}factory\.json \(legacy → version 1; differs: runtime\.opencode, runtime\.browser, runtime\.compaction\.keepTokens, runtime\.compaction\.buffer; pass --accept-defaults\)$/m);
  assert.match(plan.out, /^ {2}- runtime\.opencode: legacy none, converted "2\.4\.5"$/m);
  assert.match(plan.out, /4 of these exist only because the legacy file omits the key.*pass --accept-defaults to accept them\./);
  const accepted = await run(dir, ["--migrate", "--accept-defaults"]);
  assert.equal(accepted.status, 0, accepted.err);
  assert.match(accepted.out, /^ {2}convert {3}factory\.json \(legacy → version 1\)$/m);
  assert.match(accepted.out, /^ {2}- runtime\.compaction\.buffer: legacy none, converted "15%"$/m);
});

test("the YAML the conversion writes reads back exactly, whatever the strings are", () => {
  const raw = legacyDocument({
    delivery: { requiredChecks: ["Analyze (javascript-typescript)", "true", "a, b", "x: y", "# not a comment", "12", "say \"hi\"", " lead"] },
    workspace: { generatedPaths: ["a b/c.ts", "d/e#f.ts", "src/generated/types.d.ts"] },
  });
  const document = parseSimpleYaml(convertLegacy(raw).yaml);
  assert.deepEqual(document.modules.delivery.checks.required, ["Analyze (javascript-typescript)", "true", "a, b", "x: y", "# not a comment", "12", "say \"hi\"", " lead"]);
  assert.deepEqual(document.modules.delivery.generatedPaths, ["a b/c.ts", "d/e#f.ts", "src/generated/types.d.ts"]);
});

// ---- P10: a file's `version` key says what it is only when it is a real one ----

test("version: 0, version: \"0\" and a version key with no value are legacy files: --migrate converts them to version 1", async (context) => {
  const legacy = read("examples/dotfiles.factory.yaml");
  assert.equal(classify({ version: 0 }), "legacy");
  assert.equal(classify({ version: "0" }), "legacy");
  assert.equal(classify({ version: null }), "legacy");
  assert.equal(classify({ version: 1 }), "v1");
  assert.equal(classify({ version: "1" }), "other");
  assert.equal(classify({ version: 2 }), "other");
  assert.equal(classify({ version: null, modules: {} }), "versionless");
  assert.equal(classify({ version: "0", modules: {}, ...parse("examples/dotfiles.factory.yaml") }), "mixed");

  const expected = convertLegacy(parse("examples/dotfiles.factory.yaml")).yaml;
  for (const first of ['version: "0"\n', "version: 0\n", "version:\n"]) {
    const dir = scratch(context);
    writeFileSync(join(dir, "factory.yaml"), `${first}${legacy}`);
    const plan = await run(dir, ["--migrate"]);
    assert.equal(plan.status, 0, `${first.trim()}: ${plan.err}`);
    assert.match(plan.out, /^ {2}convert {3}factory\.yaml \(legacy → version 1\)$/m, first);
    const apply = await run(dir, ["--migrate", "--apply"]);
    assert.equal(apply.status, 0, `${first.trim()}: ${apply.err}`);
    assert.equal(files(dir).config, expected, `${first.trim()}: the converted file has no trace of the old version key`);
  }
  const json = scratch(context);
  writeFileSync(join(json, "factory.json"), JSON.stringify({ version: null, ...parse("examples/dotfiles.factory.yaml") }));
  const applied = await run(json, ["--migrate", "--apply"]);
  assert.equal(applied.status, 0, applied.err);
  assert.equal(JSON.parse(readFileSync(join(json, "factory.json"), "utf8")).version, 1);
});

test("emitYaml writes only what the parser reads back as the same document, and throws for anything else", () => {
  const document = { version: 1, owner: "acme", modules: { delivery: { limits: { riskLabels: ["a b", "true", "x: y"] }, generatedPaths: [] } }, empty: {} };
  assert.deepEqual(parseSimpleYaml(emitYaml(document)), document);
  // A value the subset cannot spell: a null (it would come back as the string "null"), a list in a list, a number that is not one.
  for (const bad of [{ a: null }, { a: [["x"]] }, { a: [{ b: 1 }] }, { a: Number.NaN }, { a: [null] }]) {
    assert.throws(() => emitYaml(bad), { message: "the converted file does not read back as written" }, JSON.stringify(bad));
  }
  assert.throws(() => emitYaml({ "bad key": 1 }), /cannot write the key "bad key"/);
});

// ---- P1: the login, the model chain and promoteIssues are part of the gate ----

test("The web-app example without FACTORY_APP_SLUG is refused naming the login and the fix; with it, it converts", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), read("examples/web-app.factory.yaml"));
  const message = "identities.master.login is web-app-factory[bot]; version 1 takes the login from FACTORY_APP_SLUG. " +
    "Run again with FACTORY_APP_SLUG=web-app-factory (and set the repository variable: gh variable set FACTORY_APP_SLUG --body web-app-factory)";

  const refused = await run(dir, ["--migrate"], realMain, {});
  assert.equal(refused.status, 2, refused.out);
  assert.match(refused.out, /^ {2}blocked {3}factory\.yaml \(legacy → version 1; cannot be converted\)$/m);
  assert.ok(refused.out.includes(`              ${message}\n`), refused.out);
  assert.ok(refused.err.includes(`factory.yaml cannot be converted to version 1: ${message}`), refused.err);
  const applied = await run(dir, ["--migrate", "--apply"], realMain, {});
  assert.equal(applied.status, 2);
  assert.equal(files(dir).config, read("examples/web-app.factory.yaml"), "nothing was written");
  assert.equal(files(dir).hasWorkflow, false);

  // A slug that is not the file's own login is refused too, with the file's login quoted: both files would log in as
  // someone-else, which is exactly the change of identity the gate exists to catch.
  const other = await run(dir, ["--migrate"], realMain, { FACTORY_APP_SLUG: "someone-else" });
  assert.equal(other.status, 2, other.out);
  assert.ok(other.out.includes(`              ${mismatch("someone-else", "web-app-factory[bot]")}\n`), other.out);
  assert.equal((await run(dir, ["--migrate", "--apply"], realMain, { FACTORY_APP_SLUG: "someone-else" })).status, 2);
  assert.equal(files(dir).config, read("examples/web-app.factory.yaml"), "nothing was written");

  const ok = await run(dir, ["--migrate", "--apply"], realMain, { FACTORY_APP_SLUG: "web-app-factory" });
  assert.equal(ok.status, 0, ok.err);
  assert.equal(files(dir).config, convertLegacy(parse("examples/web-app.factory.yaml")).yaml);

  // The gate itself: the login every role resolves to.
  const raw = parse("examples/web-app.factory.yaml");
  const legacy = legacyConfigFrom(raw, {});
  const converted = convertedFrom(convertLegacy(raw).yaml, {});
  assert.equal(loginRefusal(raw, converted), message);
  assert.equal(loginRefusal(raw, convertedFrom(convertLegacy(raw).yaml, slugEnv("web-app-factory[bot]"))), null);
  assert.equal(loginRefusal(raw, convertedFrom(convertLegacy(raw).yaml, { FACTORY_APP_SLUG: "someone-else" })), mismatch("someone-else", "web-app-factory[bot]"), "a wrong slug is refused");
  assert.ok(equivalenceDifferences(legacy, converted).some((line) => line.startsWith("roles.reviewer.login: legacy")));
});

test("a legacy file with no model chain is blocked until --accept-defaults, and the plan lists what the release fills in", async (context) => {
  const dir = scratch(context);
  const legacy = parse("examples/dotfiles.factory.yaml");
  delete legacy.runtime.modelChain;
  const text = JSON.stringify(legacy, null, 2);
  writeFileSync(join(dir, "factory.json"), text);
  const line = 'runtime.modelChain: legacy none, converted ["opencode-go/muse-ember-1.1-free","opencode-go/deepseek-v4.1-flash"]';

  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 2, plan.out);
  assert.ok(plan.out.includes(`The converted factory.json does not behave like the legacy one:\n  - ${line}\n`), plan.out);
  assert.match(plan.out, /pass --accept-defaults to accept it\./);
  assert.match(plan.err, /nothing was changed\. the converted factory\.json does not behave like the legacy one \(1 difference above\)/);
  const apply = await run(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 2);
  assert.equal(readFileSync(join(dir, "factory.json"), "utf8"), text);

  const accepted = await run(dir, ["--migrate", "--accept-defaults"]);
  assert.equal(accepted.status, 0, accepted.err);
  assert.ok(accepted.out.includes(`Release defaults the converted factory.json adds, because the legacy file omits them (accepted with --accept-defaults):\n  - ${line}\n`), accepted.out);
  assert.doesNotMatch(accepted.out, /does not behave like the legacy one/);
  assert.match(accepted.out, /Re-run with --apply/);
  const done = await run(dir, ["--migrate", "--apply", "--accept-defaults"]);
  assert.equal(done.status, 0, done.err);
  assert.equal(JSON.parse(readFileSync(join(dir, "factory.json"), "utf8")).version, 1);

  // --accept-defaults never excuses a real difference.
  const real = scratch(context);
  const differing = parse("examples/dotfiles.factory.yaml");
  delete differing.runtime.modelChain;
  differing.autonomy = { triageMode: "advise", promoteIssues: true, mergeTwoWayDoors: false, resolveConflicts: false };
  writeFileSync(join(real, "factory.json"), JSON.stringify(differing));
  const blocked = await run(real, ["--migrate", "--accept-defaults"]);
  assert.equal(blocked.status, 2, blocked.out);
  assert.match(blocked.out, /^ {2}- autonomy\.promoteIssues: legacy true, converted false$/m);
  assert.doesNotMatch(blocked.out, /accept-defaults to accept/, "the real difference is not a default");
  assert.match(blocked.out, /Release defaults the converted factory\.json adds/, "the accepted default is still listed");
});

test("autonomy.promoteIssues is compared: triageMode: advise with promoteIssues: true converts to a file that does not offer issues", () => {
  const raw = legacyDocument({ autonomy: { triageMode: "advise", promoteIssues: true, mergeTwoWayDoors: false, resolveConflicts: false } });
  const converted = convertedFrom(convertLegacy(raw).yaml);
  assert.equal(converted.autonomy.promoteIssues, false);
  const report = equivalenceReport(loadFrom(raw), converted);
  assert.deepEqual(report.differences, ["autonomy.promoteIssues: legacy true, converted false"]);
  // The converse: handle with promoteIssues left false.
  const handle = legacyDocument({ autonomy: { triageMode: "handle", promoteIssues: false, mergeTwoWayDoors: false, resolveConflicts: false } });
  assert.deepEqual(equivalenceReport(loadFrom(handle), convertedFrom(convertLegacy(handle).yaml)).differences, ["autonomy.promoteIssues: legacy false, converted true"]);
});

test("the gate compares, per role, whether it is enabled and the login it resolves to", () => {
  const raw = legacyDocument();
  const legacy = loadFrom(raw);
  const converted = convertedFrom(convertLegacy(raw).yaml);
  assert.deepEqual(equivalenceDifferences(legacy, converted), []);
  const off = structuredClone(converted);
  off.roles.merger.permissions = {};
  const lines = equivalenceDifferences(legacy, off);
  assert.ok(lines.includes("roles.merger.enabled: legacy true, converted false"), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith("roles.merger.permissions:")));
  const login = structuredClone(converted);
  login.roles.sweeper.identity = "other";
  login.identities.other = { login: "other-bot[bot]" };
  assert.ok(equivalenceDifferences(legacy, login).includes('roles.sweeper.login: legacy "your-app[bot]", converted "other-bot[bot]"'));
  assert.ok(resolveRole(legacy, "sweeper"));
});

// ---- the login the file declares, for the roles it defines ----

const REVIEWER = { contents: "read", pull_requests: "write", issues: "read", checks: "write" };
const partialLegacy = (login: string) => ({ owner: "acme", identity: "master", identities: { master: { login } }, roles: { reviewer: { permissions: REVIEWER } } });

test("the login gate reads the login the file declares, for the roles it defines: a wrong slug refuses, a matching slug converts, even for a file that defines one role", async (context) => {
  const raw = partialLegacy("acme-bot[bot]");
  const yaml = convertLegacy(raw).yaml;
  const message = "identities.master.login is acme-bot[bot]; version 1 takes the login from FACTORY_APP_SLUG. " +
    "Run again with FACTORY_APP_SLUG=acme-bot (and set the repository variable: gh variable set FACTORY_APP_SLUG --body acme-bot)";
  assert.equal(loginRefusal(raw, convertedFrom(yaml, slugEnv("acme-bot"))), null, "a matching slug converts although the file defines one role of nine");
  assert.equal(loginRefusal(raw, convertedFrom(yaml, slugEnv("other-bot"))), mismatch("other-bot", "acme-bot[bot]"), "a wrong slug refuses, quoting the slug it was given, the file's login and the slug to set");
  assert.equal(loginRefusal(raw, convertedFrom(yaml, {})), message, "no slug: the release's own login is not the file's");
  // A file that defines roles but declares no login for their identity cannot say who it is: it refuses, whatever the slug.
  const undeclared = "identities.master.login is not declared; version 1 takes the login from FACTORY_APP_SLUG. Set FACTORY_APP_SLUG to your App slug and run again";
  for (const env of [{}, slugEnv("other-bot")]) {
    assert.equal(loginRefusal({ identity: "master", roles: { reviewer: { permissions: REVIEWER } } }, convertedFrom(yaml, env)), undeclared);
  }
  assert.equal(loginRefusal({ roles: { reviewer: { permissions: REVIEWER } }, identities: { master: {} } }, convertedFrom(yaml, {})), undeclared, "an identity without a login declares none");
  assert.equal(loginRefusal({ identity: "ops", roles: { reviewer: { permissions: REVIEWER } } }, convertedFrom(yaml, {})), undeclared.replace("identities.master", "identities.ops"), "the refusal names the identity the role holds");
  // A file with no roles still declares its default identity's login (identities[raw.identity ?? "master"]): that is compared.
  for (const noRoles of [{ identities: { master: { login: "acme-bot[bot]" } }, roles: {} }, { identities: { master: { login: "acme-bot[bot]" } } }, { identity: "master", identities: { master: { login: "acme-bot[bot]" } }, roles: { notARole: {} } }]) {
    assert.equal(loginRefusal(noRoles, convertedFrom(yaml, slugEnv("other-bot"))), mismatch("other-bot", "acme-bot[bot]"), JSON.stringify(noRoles));
    assert.equal(loginRefusal(noRoles, convertedFrom(yaml, slugEnv("acme-bot"))), null);
    assert.equal(loginRefusal(noRoles, convertedFrom(yaml, {})), message, "no slug: the release's own login is not the file's");
  }
  assert.equal(loginRefusal({ roles: {} }, convertedFrom(yaml, slugEnv("other-bot"))), null, "no roles and no declared login: nothing to compare");

  const dir = scratch(context);
  writeFileSync(join(dir, "factory.json"), JSON.stringify(raw));
  const matching = await run(dir, ["--migrate", "--accept-defaults"], realMain, slugEnv("acme-bot"));
  assert.equal(matching.status, 0, matching.err + matching.out);
  for (const [env, text] of [[{}, message], [slugEnv("other-bot"), mismatch("other-bot", "acme-bot[bot]")]] as const) {
    const refused = await run(dir, ["--migrate", "--accept-defaults"], realMain, env);
    assert.equal(refused.status, 2, refused.out);
    assert.ok(refused.out.includes(`              ${text}\n`), refused.out);
  }
});

test("when only some of the roles a file defines would log in as someone else, the gate still refuses and names the slug to set", () => {
  const raw: any = partialLegacy("acme-bot[bot]");
  raw.identities.second = { login: "second-bot[bot]" };
  raw.roles.implementer = { identity: "second", permissions: { contents: "write" } };
  // Converted under acme-bot: the reviewer agrees, the implementer (declared as second-bot) does not.
  const converted = convertedFrom(convertLegacy(partialLegacy("acme-bot[bot]")).yaml, slugEnv("acme-bot"));
  const refusal = loginRefusal(raw, converted);
  assert.equal(refusal, mismatch("acme-bot", "second-bot[bot]", "second"));
  assert.match(String(refusal), /Run again with FACTORY_APP_SLUG=second-bot \(/);
  // And when every defined role agrees, nothing is refused.
  raw.roles.implementer = { permissions: { contents: "write" } };
  assert.equal(loginRefusal(raw, converted), null);
});

// ---- legacyModules applies the implication normalizeConfig does ----

test("a legacy file whose delivery implies pull request review says so before and after the conversion, and the gate compares which modules are enabled", () => {
  const raw = {
    owner: "acme",
    identity: "master",
    identities: { master: { login: "acme-bot[bot]" } },
    roles: { implementer: { permissions: { contents: "write", pull_requests: "write", issues: "write" }, }, repairer: { permissions: { contents: "write", pull_requests: "write", issues: "write", actions: "read" } },
      integrator: { permissions: { contents: "write", pull_requests: "write", issues: "write", actions: "read" } }, janitor: { permissions: { contents: "write", pull_requests: "write", issues: "write" } },
      sweeper: { permissions: { contents: "read", pull_requests: "write", issues: "write" } } },
  };
  const legacy = legacyConfigFrom(raw, slugEnv("acme-bot"));
  assert.equal(legacy.modules.pullRequestReview.enabled, true);
  assert.equal(legacy.modules.pullRequestReview.impliedBy, "delivery");
  const converted = convertedFrom(convertLegacy(raw).yaml, slugEnv("acme-bot"));
  assert.deepEqual(legacy.modules.pullRequestReview, converted.modules.pullRequestReview, "the same module view before and after");
  assert.equal(equivalenceReport(legacy, converted).differences.length, 0);
  const view = (config: any) => {
    const { enabled, impliedBy, runsOn, publishes } = JSON.parse(explain(config, { release: "v1.6.0", json: true })).modules.pullRequestReview;
    return { enabled, impliedBy, runsOn, publishes };
  };
  assert.equal(view(legacy).impliedBy, "delivery");
  assert.deepEqual(view(legacy), view(converted), "explain says the same before and after");
  assert.match(explain(legacy, { release: "v1.6.0" }), /^pullRequestReview {2}enabled \(required by delivery\)$/m);
  // A reviewer the file grants is its own reason: nothing is implied.
  assert.equal(legacyModules({ roles: { reviewer: { permissions: REVIEWER }, implementer: { permissions: { contents: "write" } } } }).pullRequestReview.impliedBy, undefined);
  assert.equal(legacyModules({ roles: {} }).pullRequestReview.enabled, false);

  // The gate: each module's enabled state is compared.
  for (const name of ["pullRequestReview", "dailyReview", "delivery", "operations"]) {
    const off = structuredClone(converted);
    off.modules[name].enabled = !off.modules[name].enabled;
    const lines = equivalenceDifferences(legacy, off);
    assert.ok(lines.includes(`modules.${name}.enabled: legacy ${legacy.modules[name].enabled}, converted ${!legacy.modules[name].enabled}`), `${name}: ${lines.join("\n")}`);
  }
});

// ---- the allowlist, in conversion ----

test("a legacy grant outside the allowlist is refused naming the legacy key, whatever the scope and level; the allowed ones convert", () => {
  const scopes = ["organization_administration", "members", "dependabot_secrets", "codespaces_secrets", "environments", "repository_hooks", "administration", "workflows", "secrets"];
  for (const scope of scopes) {
    for (const level of ["write", "read"]) {
      const raw = legacyDocument({}, { orchestrator: { issues: "write", [scope]: level } });
      assert.deepEqual(refusalPaths(raw), [`roles.orchestrator.permissions.${scope}`], `${scope}:${level}`);
      assert.throws(() => convertLegacy(raw), (error: Error) => error instanceof ConversionRefused &&
        error.message.startsWith(`roles.orchestrator.permissions.${scope}: ${scope} cannot be granted from factory.yaml (grantable scopes: ${GRANTABLE_SCOPES.join(", ")})`));
    }
  }
  // The same on a role no module enables, where the grant is carried as an override.
  assert.deepEqual(refusalPaths(legacyDocument({}, { operator: { issues: "write", repository_hooks: "write" } })), ["roles.operator.permissions.repository_hooks"]);
  // Every scope on the allowlist converts (above the profile, a level is still refused; here each is at or below).
  const allowed = legacyDocument({}, { orchestrator: { issues: "write", discussions: "write", statuses: "read", checks: "read", actions: "read", contents: "read", pull_requests: "read" } });
  assert.deepEqual(refusalPaths(allowed), []);
  assert.deepEqual(parseSimpleYaml(convertLegacy(allowed).yaml).overrides.roles.orchestrator.permissions, {
    actions: "read", checks: "read", contents: "read", discussions: "write", pull_requests: "read", statuses: "read",
  });
});

// ---- notes: what the conversion kept on purpose, and what the release would change ----

test("the conversion says which latent grants it kept and which legacy values differ from the release default", () => {
  const { warnings } = convertLegacy(parse("examples/dotfiles.factory.yaml"));
  const grants = warnings.filter((line) => line.startsWith("kept "));
  assert.deepEqual(grants, [
    "kept roles.merger as an override: no enabled module needs it, and workflows gate on it",
    "kept roles.operator as an override: no enabled module needs it, and workflows gate on it",
  ]);
  assert.ok(warnings.includes("dailyReview.publish: issue (legacy behaviour; the release default is digest)"), warnings.join("\n"));
  // A legacy value equal to the release default is no note; a file with no latent grant has no "kept" note.
  assert.ok(!warnings.some((line) => line.startsWith("delivery.merge:")), "merge: manual is the release default");
  assert.deepEqual(convertLegacy(partialLegacy("acme-bot[bot]")).warnings.filter((line) => line.startsWith("kept ")), []);
  const noted = convertLegacy(legacyDocument({ limits: { concurrentChanges: 1, attemptsPerTask: 3, issuesPerDay: 2 } })).warnings;
  assert.ok(!noted.some((line) => line.startsWith("delivery.limits.")), noted.join("\n"));
});

test("a blocked conversion lists only the keys that differ, and offers --accept-defaults only when every one is a release default", async (context) => {
  const dir = scratch(context);
  const legacy = legacyDocument({ limits: { concurrentChanges: 2, issuesPerDay: 5 }, autonomy: { triageMode: "advise", promoteIssues: true, mergeTwoWayDoors: false, resolveConflicts: false } });
  writeFileSync(join(dir, "factory.json"), JSON.stringify(legacy));
  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 2, plan.out);
  assert.match(plan.out, /^ {2}blocked {3}factory\.json \(legacy → version 1; differs: autonomy\.promoteIssues, limits\.attemptsPerTask\)$/m, "a real difference: no accept hint");
  assert.doesNotMatch(plan.out, /^ {2}blocked {3}factory\.json[^\n]*--accept-defaults/m);
});

// ---- version 1 has one identity: master ----

const ONE_IDENTITY = "version 1 has one GitHub App identity (master); convert by hand or keep the legacy file";

test("a legacy file with any identity but master is refused, naming it; master converts", () => {
  const withIdentity = (patch: (raw: any) => void) => {
    const raw: any = legacyDocument();
    patch(raw);
    return raw;
  };
  const refusal = (raw: any) => {
    try {
      convertLegacy(raw);
    } catch (error) {
      assert.ok(error instanceof ConversionRefused, String(error));
      return error.message;
    }
    return null;
  };
  // The default identity is another name.
  assert.equal(refusal(withIdentity((raw) => { raw.identity = "other"; raw.identities = { other: raw.identities.master }; })), `identity other: ${ONE_IDENTITY}`);
  // A role sets its own.
  assert.equal(refusal(withIdentity((raw) => { raw.identities.second = { login: "second-bot[bot]" }; raw.roles.reviewer.identity = "second"; })), `identity second: ${ONE_IDENTITY}`);
  // More than one entry under identities, though nothing uses the second.
  assert.equal(refusal(withIdentity((raw) => { raw.identities.spare = { login: "spare-bot[bot]" }; })), `identity spare: ${ONE_IDENTITY}`);
  // Every name is reported once, in one refusal.
  assert.equal(
    refusal(withIdentity((raw) => { raw.identity = "other"; raw.identities.other = { login: "o[bot]" }; raw.roles.reviewer.identity = "second"; raw.roles.merger.identity = "second"; })),
    `identity other: ${ONE_IDENTITY}\nidentity second: ${ONE_IDENTITY}`,
  );
  // master, named or not, converts.
  assert.equal(refusal(legacyDocument()), null);
  assert.equal(refusal(withIdentity((raw) => { delete raw.identity; })), null);
  assert.equal(refusal(withIdentity((raw) => { raw.roles.reviewer.identity = "master"; })), null, "a role that names master has the one identity version 1 has");
});

test("the CLI refuses identity: other with the one-identity message and writes nothing; the same file on master converts", async (context) => {
  const dir = scratch(context);
  const other: any = legacyDocument();
  other.identity = "other";
  other.identities = { other: other.identities.master };
  writeFileSync(join(dir, "factory.json"), JSON.stringify(other));
  const refused = await run(dir, ["--migrate", "--accept-defaults", "--apply"]);
  assert.equal(refused.status, 2, refused.out);
  assert.ok(refused.out.includes(`              identity other: ${ONE_IDENTITY}\n`), refused.out);
  assert.match(refused.out, /^ {2}blocked {3}factory\.json \(legacy → version 1; cannot be converted\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "factory.json"), "utf8")), other, "nothing was changed");

  writeFileSync(join(dir, "factory.json"), JSON.stringify(legacyDocument()));
  const converted = await run(dir, ["--migrate", "--accept-defaults"]);
  assert.equal(converted.status, 0, converted.out + converted.err);
});

test("the gate compares the identity each role resolves to, apart from its login", () => {
  const raw = legacyDocument();
  const legacy = loadFrom(raw);
  const converted = convertedFrom(convertLegacy(raw).yaml);
  assert.deepEqual(equivalenceDifferences(legacy, converted), []);
  // Another identity that happens to carry the same login: only the identity differs.
  const moved = structuredClone(converted);
  moved.roles.sweeper.identity = "other";
  moved.identities.other = { login: legacy.identities.master.login };
  assert.deepEqual(equivalenceDifferences(legacy, moved), ['roles.sweeper.identity: legacy "master", converted "other"']);
});

test("the login a file declares falls back to the file's default identity, raw.identity, for a role that names none", () => {
  // The converter refuses any identity but master, so this is the gate on its own: raw.identity is where the login is read.
  const raw: any = { identity: "other", identities: { other: { login: "other-bot[bot]" }, master: { login: "master-bot[bot]" } }, roles: { reviewer: { permissions: REVIEWER } } };
  const yaml = convertLegacy({ ...partialLegacy("acme-bot[bot]") }).yaml;
  const refusal = loginRefusal(raw, convertedFrom(yaml, slugEnv("master-bot")));
  assert.equal(refusal, mismatch("master-bot", "other-bot[bot]", "other"));
  assert.match(String(refusal), /Run again with FACTORY_APP_SLUG=other-bot \(/);
  assert.equal(loginRefusal(raw, convertedFrom(yaml, slugEnv("other-bot"))), null);
  // No identity key: master.
  delete raw.identity;
  assert.equal(loginRefusal(raw, convertedFrom(yaml, slugEnv("other-bot"))), mismatch("other-bot", "master-bot[bot]"));
  assert.ok(loginRefusal(raw, convertedFrom(yaml, {}))?.startsWith("identities.master.login is master-bot[bot];"), "no slug set: the declared login is stated first");
});

// ---- a file with no roles: its declared login is still the login ----

test("a legacy file that defines no role converts only under the slug of the login it declares", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.json"), JSON.stringify({ owner: "acme", identity: "master", identities: { master: { login: "acme-bot[bot]" } } }));
  // The slug that spells the login passes the gate (a file with no role enables no module, which is its own refusal).
  const matching = await run(dir, ["--migrate"], realMain, slugEnv("acme-bot"));
  assert.doesNotMatch(matching.out, /FACTORY_APP_SLUG/, matching.out);
  assert.match(matching.err, /no module is enabled/);
  const message = "identities.master.login is acme-bot[bot]; version 1 takes the login from FACTORY_APP_SLUG. " +
    "Run again with FACTORY_APP_SLUG=acme-bot (and set the repository variable: gh variable set FACTORY_APP_SLUG --body acme-bot)";
  for (const [env, text] of [[{}, message], [slugEnv("other-bot"), mismatch("other-bot", "acme-bot[bot]")]] as const) {
    const refused = await run(dir, ["--migrate"], realMain, env);
    assert.equal(refused.status, 2, refused.out);
    assert.ok(refused.out.includes(`              ${text}\n`), refused.out);
  }
});

// ---- an orchestrator prompt the legacy file omits is a release default ----

test("a legacy file with lenses and no experts.orchestratorPrompt lists it under the defaults, and needs --accept-defaults", async (context) => {
  const raw: any = legacyDocument();
  delete raw.experts.orchestratorPrompt;
  const legacy = loadFrom(raw);
  const converted = convertedFrom(convertLegacy(raw).yaml);
  const report = equivalenceReport(legacy, converted);
  const line = 'experts.orchestratorPrompt: legacy none, converted ".opencode/prompts/daily-orchestrator.md"';
  assert.deepEqual(report.defaults, [line]);
  assert.deepEqual(report.differences, []);
  // A file that names the release's own prompt, or has no lenses to run, has nothing to accept.
  assert.deepEqual(equivalenceReport(loadFrom(legacyDocument()), convertedFrom(convertLegacy(legacyDocument()).yaml)).defaults, []);
  const noLenses: any = legacyDocument();
  delete noLenses.experts;
  assert.deepEqual(equivalenceReport(loadFrom(noLenses), convertedFrom(convertLegacy(noLenses).yaml)).defaults, []);
  // A prompt another file than the release's is a real difference when the gate is given one that was not refused.
  const other = structuredClone(legacy);
  other.experts.orchestratorPrompt = "custom.md";
  assert.deepEqual(equivalenceReport(other, converted).differences, ['experts.orchestratorPrompt: legacy "custom.md", converted ".opencode/prompts/daily-orchestrator.md"']);

  const dir = scratch(context);
  writeFileSync(join(dir, "factory.json"), JSON.stringify(raw));
  const blocked = await run(dir, ["--migrate"]);
  assert.equal(blocked.status, 2, blocked.out);
  assert.match(blocked.out, /^ {2}blocked {3}factory\.json \(legacy → version 1; differs: experts\.orchestratorPrompt; pass --accept-defaults\)$/m);
  const accepted = await run(dir, ["--migrate", "--accept-defaults"]);
  assert.equal(accepted.status, 0, accepted.out + accepted.err);
  assert.ok(accepted.out.includes(`  - ${line}\n`), accepted.out);
});

// ---- --apply says how to keep the bot login ----

test("--migrate --apply prints the FACTORY_APP_SLUG variable to set when the legacy login is not the release default; a plan and the default login print nothing", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), read("examples/web-app.factory.yaml"));
  const command = "Set the repository variable so the bot login stays web-app-factory[bot]: gh variable set FACTORY_APP_SLUG --body web-app-factory\n";
  const plan = await run(dir, ["--migrate"]);
  assert.doesNotMatch(plan.out, /Set the repository variable/, "a plan has not changed anything yet");
  const apply = await run(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 0, apply.err);
  assert.ok(apply.out.endsWith(`Review \`git status\`, then commit. Nothing was committed.\n${command}`), apply.out);

  // The release's own login needs no variable.
  const own = scratch(context);
  const raw: any = legacyDocument();
  raw.identities.master.login = "mordecai-factory[bot]";
  writeFileSync(join(own, "factory.json"), JSON.stringify(raw));
  const applied = await run(own, ["--migrate", "--apply", "--accept-defaults"]);
  assert.equal(applied.status, 0, applied.out + applied.err);
  assert.match(applied.out, /Nothing was committed\.\n$/);
  assert.doesNotMatch(applied.out, /Set the repository variable/);
});

// ---- the converter's refusals about the login (review round 10) ----

test("a legacy file that defines roles but declares no login for its identity refuses with the fix, and the gate reports that legacy resolves none", async (context) => {
  const raw = { owner: "acme", roles: { reviewer: { permissions: REVIEWER } } };
  const message = "identities.master.login is not declared; version 1 takes the login from FACTORY_APP_SLUG. Set FACTORY_APP_SLUG to your App slug and run again";
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.json"), JSON.stringify(raw));
  for (const env of [{}, slugEnv("acme-bot")]) {
    const refused = await run(dir, ["--migrate", "--accept-defaults"], realMain, env);
    assert.equal(refused.status, 2, refused.out);
    assert.ok(refused.out.includes(`              ${message}\n`), refused.out);
    assert.doesNotMatch(refused.err, /TypeError|Cannot read/, "a missing identities map is a refusal, not a crash");
    assert.equal((await run(dir, ["--migrate", "--apply", "--accept-defaults"], realMain, env)).status, 2);
  }
  assert.equal(readFileSync(join(dir, "factory.json"), "utf8"), JSON.stringify(raw), "nothing was written");
  // The equivalence gate on its own: a role the legacy file defines resolves no login; the converted file does. A role it does not define is not compared.
  const report = equivalenceReport(loadFrom(raw, {}), normalizeConfig(parseSimpleYaml(convertLegacy(raw).yaml)));
  assert.ok(report.differences.includes('roles.reviewer.login: legacy none, converted "mordecai-factory[bot]"'), report.differences.join("\n"));
  assert.ok(!report.differences.some((line) => line.startsWith("roles.implementer.login")), report.differences.join("\n"));
});

test("the example placeholder login your-app[bot] is refused without a runnable FACTORY_APP_SLUG command", async (context) => {
  const message = "identities.master.login is the example placeholder your-app[bot]; replace it with your App's login first";
  const raw = partialLegacy("your-app[bot]");
  const yaml = convertLegacy(raw).yaml;
  for (const env of [{}, slugEnv("other-bot")]) {
    const refusal = loginRefusal(raw, convertedFrom(yaml, env));
    assert.equal(refusal, message);
    assert.doesNotMatch(String(refusal), /FACTORY_APP_SLUG=your-app/);
  }
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), read("examples/dotfiles.factory.yaml"));
  const refused = await run(dir, ["--migrate"], realMain, {});
  assert.equal(refused.status, 2, refused.out);
  assert.ok(refused.out.includes(`              ${message}\n`), refused.out);
  assert.doesNotMatch(refused.out + refused.err, /FACTORY_APP_SLUG=your-app/);
});

test("a FACTORY_APP_SLUG that does not match says which slug it was and which login the file declares", () => {
  const raw = partialLegacy("acme-bot[bot]");
  const refusal = loginRefusal(raw, convertedFrom(convertLegacy(raw).yaml, slugEnv("other-bot")));
  assert.ok(String(refusal).startsWith("FACTORY_APP_SLUG=other-bot does not match identities.master.login acme-bot[bot]."), String(refusal));
  assert.ok(String(loginRefusal(raw, convertedFrom(convertLegacy(raw).yaml, {}))).startsWith("identities.master.login is acme-bot[bot];"), "no slug set: nothing to quote");
});

test("a legacy file with `identity:` null converts as master", () => {
  const raw: any = { ...partialLegacy("acme-bot[bot]"), identity: null };
  const { yaml } = convertLegacy(raw);
  assert.equal(parseSimpleYaml(yaml).modules.pullRequestReview !== undefined, true);
  const converted = convertedFrom(yaml, slugEnv("acme-bot"));
  assert.equal(loginRefusal(raw, converted), null);
  assert.equal(resolveRole(converted, "reviewer").identity, "master");
});

/** The converter of a copy of scripts/factory with one source line changed. */
async function mutantConvert(context: Context, from: string, to: string): Promise<typeof import("../scripts/factory/sync/convert.mjs")> {
  const copy = scratch(context);
  cpSync(join(ROOT, "scripts/factory"), join(copy, "factory"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(copy, "package.json"));
  const path = join(copy, "factory/sync/convert.mjs");
  const source = readFileSync(path, "utf8");
  assert.ok(source.includes(from), `the line this mutant changes is still in convert.mjs: ${from}`);
  writeFileSync(path, source.replace(from, to));
  return (await import(pathToFileURL(path).href)) as any;
}

test("mutants: the undeclared-login refusal and the `legacy none` report each have a test that fails without them", async (context) => {
  const raw = { owner: "acme", roles: { reviewer: { permissions: REVIEWER } } };
  const yaml = convertLegacy(raw).yaml;
  const undeclared = "identities.master.login is not declared; version 1 takes the login from FACTORY_APP_SLUG. Set FACTORY_APP_SLUG to your App slug and run again";
  const refuses = (convert: { loginRefusal: typeof loginRefusal }) => convert.loginRefusal(raw, convertedFrom(yaml, {})) === undeclared;
  const reports = (convert: { equivalenceReport: typeof equivalenceReport }) =>
    convert.equivalenceReport(loadFrom(raw, {}), normalizeConfig(parseSimpleYaml(yaml))).differences.includes('roles.reviewer.login: legacy none, converted "mordecai-factory[bot]"');
  const real = await import("../scripts/factory/sync/convert.mjs");
  assert.equal(refuses(real), true);
  assert.equal(reports(real), true);
  // skip-undeclared: a role whose identity declares no login is passed over, as before.
  assert.equal(refuses(await mutantConvert(context, "      if (roles.length > 0) {", "      if (false) {")), false);
  // the `was !== undefined` guard: no login line for a role whose legacy login cannot be resolved.
  assert.equal(reports(await mutantConvert(context, "if (was !== undefined || Object.hasOwn(legacy.roles ?? {}, role)) compare(", "if (was !== undefined) compare(")), false);
  // the placeholder and the slug-set prefix.
  const placeholder = partialLegacy("your-app[bot]");
  const placeholderYaml = convertLegacy(placeholder).yaml;
  const mutant = await mutantConvert(context, "if (declared.login === EXAMPLE_LOGIN) {", "if (false) {");
  assert.doesNotMatch(String(mutant.loginRefusal(placeholder, convertedFrom(placeholderYaml, {}))), /example placeholder/);
  const prefixed = await mutantConvert(context, "const slugSet = converted?.sources?.[\"identities.master.login\"] === \"env\";", "const slugSet = false;");
  const acme = partialLegacy("acme-bot[bot]");
  assert.doesNotMatch(String(prefixed.loginRefusal(acme, convertedFrom(convertLegacy(acme).yaml, slugEnv("other-bot")))), /^FACTORY_APP_SLUG=other-bot does not match/);
});

test("--migrate --apply prints the lines of what it did, the notes and the git status hint, not the plan block", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), read("examples/web-app.factory.yaml"));
  const plan = await run(dir, ["--migrate"]);
  assert.match(plan.out, /^Migration plan \(nothing is committed\):$/m, "a plan still prints the plan block");
  const apply = await run(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 0, apply.err);
  assert.doesNotMatch(apply.out, /Migration plan|^-----$|Converted factory\.yaml:|^ {2}(convert|add) /m, apply.out);
  const lines = apply.out.split("\n");
  assert.ok(lines.includes("converted factory.yaml to version 1"), apply.out);
  assert.ok(lines.includes("wrote .github/workflows/mordecai.yml"), apply.out);
  assert.doesNotMatch(apply.out, /Copies compared against|Caller pins|Applying this also upgrades/, "the plan's header lines are not repeated by a write");
  assert.ok(lines.includes("Conversion notes:") && lines.some((line) => /^ {2}- identities\.master\.login web-app-factory\[bot\] is dropped/.test(line)), "the conversion notes stay");
  assert.ok(lines.includes("Review `git status`, then commit. Nothing was committed."), apply.out);
  assert.ok(lines.some((line) => line.startsWith("Set the repository variable so the bot login stays web-app-factory[bot]")));
  assert.equal(lines[0], "converted factory.yaml to version 1", "the actions come first");
  // A blocked plan with --apply still says why.
  const blocked = scratch(context);
  writeFileSync(join(blocked, "factory.yaml"), read("examples/dotfiles.factory.yaml"));
  const refused = await run(blocked, ["--migrate", "--apply"], realMain, {});
  assert.equal(refused.status, 2);
  assert.match(refused.out, /^Migration plan/m);
});
