import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { loadConfig } from "../scripts/factory/config.mjs";
import { explain } from "../scripts/factory/cli/explain.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { ConfigV1Error, MIGRATE_HINT, normalizeConfig } from "../scripts/factory/modules.mjs";
import { main as realMain } from "../scripts/factory/sync/cli.mjs";
import { ConversionRefused, classify, convertLegacy, equivalenceDifferences } from "../scripts/factory/sync/convert.mjs";
import { callableFetch } from "./fixtures/callable.ts";
import { scrubProcessEnv } from "./fixtures/clean-env.ts";

// loadConfig runs in-process here; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const ROOT = join(import.meta.dirname, "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const WORKFLOW = ".github/workflows/mordecai.yml";
type Main = typeof realMain;
type Context = { after: (fn: () => void) => void };

const EXAMPLES = ["examples/convocados.factory.yaml", "examples/dotfiles.factory.yaml", "factory.yaml"];
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const parse = (path: string) => parseSimpleYaml(read(path));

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
    const converted = normalizeConfig(parseSimpleYaml(yaml));
    const legacy = loadConfig(join(ROOT, example), {});
    assert.deepEqual(equivalenceDifferences(legacy, converted), []);

    // Every key the legacy file says survives, role by role (the gate is not the only witness).
    assert.deepEqual(converted.limits, { ...legacy.limits, ...(legacy.limits.riskLabels ? {} : { riskLabels: [] }) });
    assert.deepEqual(converted.experts.lenses, legacy.experts.lenses);
    assert.deepEqual(converted.workspace.generatedPaths, legacy.workspace.generatedPaths);
    assert.equal(converted.owner, legacy.owner);
    assert.deepEqual(converted.runtime, legacy.runtime);
    assert.deepEqual(converted.operations, legacy.operations);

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

test("the Convocados conversion is exactly this file, and means what the hand-written version 1 example means", () => {
  const { yaml, warnings } = convertLegacy(parse("examples/convocados.factory.yaml"));
  assert.equal(yaml, `version: 1
owner: Cabeda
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
    generatedPaths: [.astro/types.d.ts]
  operations:
    url: https://convocados.cabeda.dev/api/health
    apps: [convocados, convocados-scheduler]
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
  assert.deepEqual(warnings, ["identities.master.login convocados-master[bot] is dropped: version 1 has no identity key, and FACTORY_APP_SLUG provides the bot login (set it to convocados-master)"]);
  const written = normalizeConfig(parseSimpleYaml(yaml));
  const example = normalizeConfig(parse("examples/v1/convocados.factory.yaml"));
  for (const key of ["roles", "autonomy", "limits", "experts", "runtime", "workspace", "delivery", "operations", "owner", "modules"]) {
    assert.deepEqual(written[key], example[key], key);
  }
});

test("a grant no enabled module would use is dropped with a warning, not carried and not refused", () => {
  const { warnings } = convertLegacy(parse("examples/dotfiles.factory.yaml"));
  assert.ok(warnings.some((line) => line.startsWith("roles.merger grants contents:write, pull_requests:write, issues:read, but autonomy.mergeTwoWayDoors is not true;")), warnings.join("\n"));
  assert.ok(warnings.some((line) => line.startsWith("roles.operator grants issues:write, actions:read, but there is no operations: block")), warnings.join("\n"));
  const converted = normalizeConfig(parseSimpleYaml(convertLegacy(parse("examples/dotfiles.factory.yaml")).yaml));
  assert.deepEqual(converted.roles.merger.permissions, {});
  assert.deepEqual(converted.roles.operator.permissions, {});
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
  assert.deepEqual(Object.keys(overrides).sort(), ["orchestrator", "repairer", "reviewer", "sweeper"]);
  const converted = normalizeConfig(parseSimpleYaml(yaml));
  assert.deepEqual(converted.roles.repairer.permissions, { contents: "write", pull_requests: "write", issues: "write" });
  assert.deepEqual(equivalenceDifferences({ ...loadFrom(raw) }, converted), []);
});

/** The legacy config a parsed file describes, without touching the disk. */
function loadFrom(raw: any) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-convert-load-"));
  try {
    const file = join(dir, "factory.json");
    writeFileSync(file, JSON.stringify(raw));
    return loadConfig(file, {});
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
  const converted = normalizeConfig(document);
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
  assert.deepEqual(equivalenceDifferences(loadFrom(reviewOnly), normalizeConfig(review)), []);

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
  assert.deepEqual(refusalPaths(split), ["roles.reviewer.identity"]);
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

function run(dir: string, argv: string[], main: Main = realMain) {
  const out: string[] = [];
  const err: string[] = [];
  return main(["--forge", "github", "--sha", SHA, ...argv], {
    cwd: dir, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch, migrateSource: { read: async () => null },
  } as any).then((status: number) => ({ status, out: out.join(""), err: err.join("") }));
}

const files = (dir: string) => ({ config: readFileSync(join(dir, "factory.yaml"), "utf8"), hasWorkflow: existsSync(join(dir, WORKFLOW)) });

test("--migrate prints the conversion and the converted file; --apply writes both in one go, and a second run has nothing to migrate", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), read("examples/convocados.factory.yaml"));
  const expected = convertLegacy(parse("examples/convocados.factory.yaml"));

  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 0, plan.err);
  assert.match(plan.out, /^ {2}convert {3}factory\.yaml \(legacy → version 1\)$/m);
  assert.ok(plan.out.includes(`Converted factory.yaml:\n-----\n${expected.yaml}-----\n`), plan.out);
  assert.match(plan.out, /^ {2}add {7}\.github\/workflows\/mordecai\.yml$/m);
  assert.match(plan.out, /Conversion notes:\n {2}- identities\.master\.login convocados-master\[bot\] is dropped: .*FACTORY_APP_SLUG/);
  assert.match(plan.out, /comments are not carried over; git history keeps them/);
  assert.match(plan.out, /This was a plan\. Re-run with --apply/);
  assert.equal(files(dir).config, read("examples/convocados.factory.yaml"), "a plan writes nothing");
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
  const legacy = parse("examples/convocados.factory.yaml");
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
  assert.deepEqual(equivalenceDifferences(loadFrom(legacy), loadConfig(join(dir, "factory.json"), {})), []);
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

  const plan = await run(dir, ["--migrate"], main);
  assert.equal(plan.status, 0, plan.err);
  assert.match(plan.out, /^ {2}convert {3}factory\.json \(legacy → version 1\)$/m);
  assert.match(plan.out, /The converted factory\.json does not behave like the legacy one:\n {2}- limits\.attemptsPerTask: legacy none, converted 3\n/);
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
  const path = join(copy, "factory/sync", file);
  const source = readFileSync(path, "utf8");
  assert.ok(source.includes(from), `the line this mutant changes is still in ${file}: ${from}`);
  writeFileSync(path, source.replace(from, to));
  return ((await import(pathToFileURL(join(copy, "factory/sync/cli.mjs")).href)) as { main: Main }).main;
}

test("mutant: a gate that finds no difference fails the refusal test", async (context) => {
  const mutant = await mutantMain(context, "convert.mjs", "  return differences;\n}", "  return [];\n}");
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
  const mutant = await mutantMain(context, "convert.mjs", "if (Object.keys(permissions).length > 0) entry.permissions = sorted(permissions);", "");
  await assert.rejects(() => appliesDotfiles(mutant, context), { name: "AssertionError" });
});

test("a legacy file that cannot be converted prints the key paths, blocks the caller, and --apply exits 2 without writing", async (context) => {
  const dir = scratch(context);
  const text = read("examples/dotfiles.factory.yaml").replace("      contents: read\n      pull_requests: write\n      issues: read\n      checks: write", "      contents: write\n      pull_requests: write\n      issues: read\n      checks: write");
  assert.notEqual(text, read("examples/dotfiles.factory.yaml"));
  writeFileSync(join(dir, "factory.yaml"), text);

  const plan = await run(dir, ["--migrate"]);
  assert.equal(plan.status, 0, plan.err);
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
  const legacy = read("examples/convocados.factory.yaml");
  const agreeing = convertLegacy(parse("examples/convocados.factory.yaml")).yaml;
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

  // The Convocados legacy file with a one-module stray block: the other three modules conflict.
  const bad = scratch(context);
  const mixed = `${legacy}modules:\n  pullRequestReview: {}\n`;
  writeFileSync(join(bad, "factory.yaml"), mixed);
  const plan = await run(bad, ["--migrate"]);
  assert.equal(plan.status, 0, plan.err);
  for (const key of ["modules.dailyReview", "modules.delivery", "modules.operations"]) {
    assert.match(plan.out, new RegExp(`^ {14}${key.replace(".", "\\.")}: the legacy keys enable it, but the modules: block does not$`, "m"));
  }
  assert.match(plan.out, /^ {2}blocked {3}\.github\/workflows\/mordecai\.yml \(fix factory\.yaml first\)$/m);
  assert.doesNotMatch(plan.out, /Re-run with --apply/);
  const refused = await run(bad, ["--migrate", "--apply"]);
  assert.equal(refused.status, 2);
  assert.match(refused.err, /nothing was changed\. factory\.yaml cannot be converted to version 1: modules\.dailyReview: /);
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

test("the plain conversion warns about nothing but the identity when the legacy file is already minimal", () => {
  const minimal = { owner: "acme", roles: { reviewer: { permissions: { contents: "read", pull_requests: "write", issues: "read", checks: "write" } } } };
  const { yaml, warnings } = convertLegacy(minimal);
  assert.equal(yaml, "version: 1\nowner: acme\nmodules:\n  pullRequestReview: {}\n");
  assert.deepEqual(warnings, []);
  assert.deepEqual(equivalenceDifferences(loadFrom(minimal), normalizeConfig(parseSimpleYaml(yaml))), []);
});

test("the YAML the conversion writes reads back exactly, whatever the strings are", () => {
  const raw = legacyDocument({
    delivery: { requiredChecks: ["Analyze (javascript-typescript)", "true", "a, b", "x: y", "# not a comment", "12", "say \"hi\"", " lead"] },
    workspace: { generatedPaths: ["a b/c.ts", "d/e#f.ts", ".astro/types.d.ts"] },
  });
  const document = parseSimpleYaml(convertLegacy(raw).yaml);
  assert.deepEqual(document.modules.delivery.checks.required, ["Analyze (javascript-typescript)", "true", "a, b", "x: y", "# not a comment", "12", "say \"hi\"", " lead"]);
  assert.deepEqual(document.modules.delivery.generatedPaths, ["a b/c.ts", "d/e#f.ts", ".astro/types.d.ts"]);
});
