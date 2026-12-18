import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { main as explainMain } from "../scripts/factory/cli/explain.mjs";
import { didYouMean } from "../scripts/factory/cli/flags.mjs";
import { main as init, parseInitArgs } from "../scripts/factory/cli/init.mjs";
import { main as tryIt, parseTryArgs } from "../scripts/factory/cli/try.mjs";
import { legacyScopeWarnings } from "../scripts/factory/modules.mjs";
import { doctor } from "../scripts/factory/onboarding/enrollment.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";
import { REPO, SHA, capture, createWorld } from "./fixtures/factory-init-world.ts";

// Review round 10: command-line behaviour a person sees. Nothing here touches the network: gh is the fake on PATH.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(ROOT, "bin/mordecai.mjs");
const ONBOARD = join(ROOT, "scripts/factory/onboard.mjs");
type Context = { after: (fn: () => void) => void };

function scratch(context: Context): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-review10-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawn(script: string, cwd: string, args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: undefined, ...env }) });
}

const REVIEWER = "      contents: read\n      pull_requests: write\n      issues: read\n      checks: write\n";
const legacyYaml = (extra = "") =>
  `identity: master\nidentities:\n  master:\n    login: acme-bot[bot]\nroles:\n  reviewer:\n    permissions:\n${REVIEWER}${extra}`;
const WARNING = "roles.reviewer.permissions.workflows: version 1 and conversion refuse this scope; Mordecai will still request it for this legacy file";

// ---- X4: a legacy file keeps its behaviour, and says which grants version 1 would refuse ----

test("explain warns, and still exits 0, when a legacy file grants a scope version 1 refuses", (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), legacyYaml("      workflows: write\n"));
  const result = spawn(CLI, dir, ["explain"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stderr.split("\n").includes(`warning: ${WARNING}`), result.stderr);
  assert.match(result.stdout, /^Mordecai .* legacy factory\.yaml/);

  writeFileSync(join(dir, "factory.yaml"), legacyYaml());
  const clean = spawn(CLI, dir, ["explain"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.doesNotMatch(clean.stderr, /refuse this scope/);
});

test("legacyScopeWarnings reads a parsed file and a loaded config alike, names each scope, and never speaks for version 1", () => {
  const raw = parseSimpleYaml(legacyYaml("      workflows: write\n      administration: write\n"));
  assert.deepEqual(legacyScopeWarnings(raw), [WARNING, WARNING.replace("workflows", "administration")]);
  assert.deepEqual(legacyScopeWarnings({ ...raw, version: 0 }).length, 2);
  assert.deepEqual(legacyScopeWarnings({ ...raw, version: 1 }), []);
  assert.deepEqual(legacyScopeWarnings({ roles: { reviewer: null } }), []);
  assert.deepEqual(legacyScopeWarnings(undefined), []);
});

test("doctor warns about a scope version 1 refuses in a legacy factory.yaml, before it checks anything else", (context) => {
  const world = createWorld({ files: { "factory.yaml": legacyYaml("      workflows: write\n") } });
  context.after(() => world.cleanup());
  const warn = mock.method(console, "warn", () => {});
  context.after(() => warn.mock.restore());
  assert.throws(() => doctor(REPO));
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments[0]), [`warning: ${WARNING}`]);
});

// ---- X5: try's recovery hints are commands that work ----

const tryIo = () => ({ interactive: false, ask: async () => { throw new Error("unexpected prompt"); }, sleep: async () => {}, now: () => 0 });

test("try's recovery hints print the full init command with the first module factory.yaml enables", async (context) => {
  const hint = (module: string) => `\`mordecai init --module ${module} --repo ${REPO} --sha <commit> --runtime PATH\``;
  // Not on the default branch yet, and no factory.yaml there: the default module.
  const bare = createWorld();
  context.after(() => bare.cleanup());
  const none = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...none.io }), 1);
  assert.ok(none.stderr().includes(`Run ${hint("pullRequestReview")}, merge its pull request`), none.stderr());

  // A factory.yaml on main names the module, in module order, and one another module implies is not chosen.
  const named = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  delivery: {}\n  dailyReview: {}\n" } });
  context.after(() => named.cleanup());
  const second = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...second.io }), 1);
  assert.ok(second.stderr().includes(`Run ${hint("dailyReview")}, merge`), second.stderr());

  // The workflow is there but a variable is not.
  const missing = createWorld({
    files: { ".github/workflows/mordecai.yml": "# generated\n", "factory.yaml": "version: 1\nmodules:\n  dailyReview: {}\n" },
    variables: { FACTORY_APP_ID: "42" },
  });
  context.after(() => missing.cleanup());
  const vars = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...vars.io }), 1);
  assert.equal(vars.stderr(), `${REPO} is missing FACTORY_APP_SLUG, FACTORY_MODEL, FACTORY_RUNTIME_SHA. Run ${hint("dailyReview")} again.\n`);
});

// ---- X6: a mistyped flag names the one it most likely meant ----

test("didYouMean names the closest declared flag within two edits, and nothing for a far one or a non-flag", () => {
  const declared = ["--dry-run", "--module", "--yes", "--sha"];
  assert.equal(didYouMean("--dry-ru", declared), "Did you mean --dry-run?");
  assert.equal(didYouMean("--dryrun", declared), "Did you mean --dry-run?");
  assert.equal(didYouMean("--dryrn", declared), "Did you mean --dry-run?", "two edits");
  assert.equal(didYouMean("--modul=x", declared), "Did you mean --module?");
  assert.equal(didYouMean("--dry-ruuuun", declared), "", "three edits away");
  assert.equal(didYouMean("--completely-different", declared), "");
  assert.equal(didYouMean("dry-run", declared), "");
});

test("init and try print the suggestion before the usage block", async () => {
  assert.throws(() => parseInitArgs(["--dry-ru"]), /^Error: Unknown option '--dry-ru'\nDid you mean --dry-run\?$/);
  assert.throws(() => parseTryArgs(["--yess"]), /^Error: Unknown option '--yess'\nDid you mean --yes\?$/);
  assert.throws(() => parseInitArgs(["--zzzzzzzz"]), (error: Error) => error.message === "Unknown option '--zzzzzzzz'");
  for (const [command, argv, flag] of [[init, ["--module", "pullRequestReview", "--dry-ru"], "--dry-run"], [tryIt, ["--yess"], "--yes"]] as const) {
    const run = capture();
    assert.equal(await command(argv as unknown as string[], { ...run.io, interactive: false }), 2);
    const text = run.stderr();
    assert.ok(text.indexOf(`Did you mean ${flag}?`) > 0 && text.indexOf(`Did you mean ${flag}?`) < text.indexOf("Usage:"), text);
  }
});

test("explain and onboard commands print the suggestion too, and a bad flag on a named command prints that command's usage", (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), legacyYaml());
  const explain = spawn(CLI, dir, ["explain", "--jsn"]);
  assert.equal(explain.status, 2);
  assert.ok(explain.stderr.startsWith("Unknown argument: --jsn\nDid you mean --json?\nUsage: mordecai explain"), explain.stderr);

  const doctor = spawn(CLI, dir, ["doctor", "--rpo", "acme/widgets"]);
  assert.equal(doctor.status, 2);
  assert.ok(doctor.stderr.startsWith("Unknown option '--rpo'\nDid you mean --repo?\n\nUsage: mordecai doctor [--repo OWNER/REPO]\n"), doctor.stderr);
  assert.doesNotMatch(doctor.stderr, /Start here:|mordecai enroll/, "that command's usage, not the overview");
  const far = spawn(CLI, dir, ["doctor", "--nothing-alike"]);
  assert.ok(far.stderr.startsWith("Unknown option '--nothing-alike'\n\nUsage: mordecai doctor"), far.stderr);
});

// ---- X14: onboard.mjs is a command in its own right ----

test("onboard.mjs run directly exits 2 for a usage error and prints the usage of the command named", (context) => {
  const dir = scratch(context);
  for (const args of [["--bogus"], ["init", "--apply", "--dry-run"], ["enroll", "--apply", "--dry-run", "--repo", "acme/widgets"], ["doctor", "--bogus"]]) {
    const result = spawn(ONBOARD, dir, args);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "");
  }
  const named = spawn(ONBOARD, dir, ["enroll", "--bogus"]);
  assert.match(named.stderr, /^Unknown option '--bogus'\n\nUsage: mordecai enroll --repo OWNER\/REPO/);
  assert.doesNotMatch(named.stderr, /Start here:/);
  const bare = spawn(ONBOARD, dir, ["--bogus"]);
  assert.match(bare.stderr, /^Unknown option '--bogus'\n\nMordecai\n\nStart here:/, "no command named: the overview");
});

// ---- X7: gh not signed in is exit 2 in every command ----

test("doctor and setup exit 2 when gh is not signed in, as init and try do", (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const dir = scratch(context);
  for (const args of [["doctor", "--repo", REPO], ["setup", "--repo", REPO], ["activate", "--repo", REPO, "--pilot", "1", "--setup-run", "1"]]) {
    const result = spawn(CLI, dir, args);
    const direct = spawn(ONBOARD, dir, args);
    assert.match(result.stderr, /gh is not signed in/, `${args[0]}: ${result.stderr}`);
    assert.equal(result.status, 2, `${args[0]} through the CLI`);
    assert.equal(direct.status, 2, `${args[0]} directly`);
  }
});

// ---- X11: every factory.yaml load error is exit 2 ----

const BAD_FILES: Record<string, string> = {
  "an unknown tool": "version: 1\nmodules:\n  dailyReview: {}\nexperts:\n  api:\n    instructions: docs/api.md\n    tools: [nope]\n",
  "a forbidden tokenFrom": "version: 1\nmodules:\n  dailyReview: {}\ntools:\n  catalog:\n    type: mcp\n    url: https://catalog.example/mcp\n    tokenFrom: FACTORY_APP_KEY\n",
  "a duplicate key": "version: 1\nmodules:\n  dailyReview: {}\n  dailyReview: {}\n",
  "modules without a version": "modules:\n  dailyReview: {}\n",
  "an unsupported version": "version: 9\n",
};

test("a factory.yaml that cannot be loaded is exit 2 in explain and in sync, whatever is wrong with it", async (context) => {
  for (const [what, text] of Object.entries(BAD_FILES)) {
    const dir = scratch(context);
    writeFileSync(join(dir, "factory.yaml"), text);
    const explain = spawn(CLI, dir, ["explain"]);
    assert.equal(explain.status, 2, `explain, ${what}: ${explain.stderr}`);
    assert.match(explain.stderr, /^factory\.yaml: \S/, what);
    assert.doesNotMatch(explain.stderr, /Cannot read/, `${what}: a file that was read and is invalid is not an unreadable one`);
    const sync = spawn(CLI, dir, ["sync", "--check", "--forge", "github", "--sha", SHA, "--no-verify-pin"]);
    assert.equal(sync.status, 2, `sync, ${what}: ${sync.stderr}`);
    assert.doesNotMatch(sync.stderr, /Usage:/, what);
  }
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), BAD_FILES["modules without a version"]);
  const message = "modules: requires a version: 1 line in factory.yaml;";
  assert.ok(spawn(CLI, dir, ["explain"]).stderr.includes(message));
  assert.ok(spawn(CLI, dir, ["sync", "--forge", "github", "--sha", SHA, "--no-verify-pin"]).stderr.includes(message));
  assert.doesNotMatch(readFileSync(join(ROOT, "scripts/factory/config.mjs"), "utf8"), /at the top of/);
  // The same through main(): the exit code is the function's, not only the process's.
  const saved = process.cwd();
  context.after(() => process.chdir(saved));
  process.chdir(dir);
  const write = mock.method(process.stderr, "write", () => true);
  context.after(() => write.mock.restore());
  assert.equal(await explainMain([]), 2);
});

// ---- X13: a real init refuses a legacy factory.yaml before it asks gh anything ----

test("a real init refuses a legacy factory.yaml in the working directory with the dry run's words and exit 1, even when gh is signed out", async (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const cwd = scratch(context);
  writeFileSync(join(cwd, "factory.yaml"), "identity: master\nidentities:\n  master:\n    login: legacy[bot]\n");
  const base = { interactive: false, ask: async () => { throw new Error("unexpected prompt"); }, cwd };
  const dry = capture();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "pullRequestReview", "--sha", SHA, "--no-verify-pin"], { ...base, ...dry.io }), 1, dry.stderr());
  const real = capture();
  assert.equal(await init(["--repo", REPO, "--module", "pullRequestReview", "--sha", SHA, "--no-verify-pin"], { ...base, ...real.io }), 1, real.stderr());
  assert.equal(real.stderr(), "factory.yaml in the working tree is the legacy shape: init keeps it unchanged; convert it with `mordecai sync --migrate` first.\n");
  assert.ok(dry.stderr().endsWith(real.stderr()), `${dry.stderr()} vs ${real.stderr()}`);
  assert.deepEqual(world.calls().filter((call) => call[0] === "auth"), [], "neither run asked whether gh is signed in: the file's shape is judged first");

  // A version 1 file in the working directory is not refused: the sign-in probe is next.
  writeFileSync(join(cwd, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  const next = capture();
  assert.equal(await init(["--repo", REPO, "--module", "pullRequestReview", "--sha", SHA, "--no-verify-pin"], { ...base, ...next.io }), 2);
  assert.match(next.stderr(), /gh is not signed in/);
});
