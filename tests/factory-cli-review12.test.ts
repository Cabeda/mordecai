import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyFactoryEnvOverrides, legacyConfigFrom } from "../scripts/factory/config.mjs";
import { didYouMean } from "../scripts/factory/cli/flags.mjs";
import { main as init } from "../scripts/factory/cli/init.mjs";
import { main as tryIt } from "../scripts/factory/cli/try.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { normalizeConfig } from "../scripts/factory/modules.mjs";
import { doctor } from "../scripts/factory/onboarding/enrollment.mjs";
import { main as sync } from "../scripts/factory/sync/cli.mjs";
import { ConversionRefused, convertLegacy, equivalenceReport } from "../scripts/factory/sync/convert.mjs";
import { describeRelease } from "../scripts/factory/sync/release.mjs";
import { callableFetch } from "./fixtures/callable.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";
import { REPO, SHA, capture, createWorld } from "./fixtures/factory-init-world.ts";

// Review round 12. Nothing here touches the network: gh is the fake on PATH, fetch is a stub, git answers offline.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(ROOT, "bin/mordecai.mjs");
const SHA2 = "fedcba9876543210fedcba9876543210fedcba98";
type Context = { after: (fn: () => void) => void };

function scratch(context: Context): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-review12-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawn(args: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: undefined, ...env }) });
}

/** sync in-process, with no network and no git. */
function runSync(cwd: string, argv: string[], env: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return sync(["--forge", "github", "--sha", SHA, ...argv], {
    cwd, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), env,
    git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch, migrateSource: { read: async () => null }, ...extra,
  } as any).then((status: number) => ({ status, out: out.join(""), err: err.join("") }));
}

function copies(dir: string, files: Record<string, string>) {
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, ".github/workflows", name), text);
}

const V1_REVIEW = "version: 1\nmodules:\n  pullRequestReview: {}\n";
const LEGACY_DOTFILES = () => parseSimpleYaml(readFileSync(join(ROOT, "examples/dotfiles.factory.yaml"), "utf8"));
const SLUG = { FACTORY_APP_SLUG: "your-app" };

// ---- the converter ----

test("a legacy autonomy flag that is not literally true or false is refused, naming the key", () => {
  const issues = (value: unknown) => {
    const raw = LEGACY_DOTFILES();
    raw.autonomy = { ...raw.autonomy, ...value as object };
    try {
      convertLegacy(raw);
    } catch (error) {
      assert.ok(error instanceof ConversionRefused, String(error));
      return error.issues.map((issue: { path: string; message: string }) => `${issue.path}: ${issue.message}`);
    }
    return [];
  };
  for (const key of ["mergeTwoWayDoors", "resolveConflicts", "promoteIssues"]) {
    for (const value of ["yes", "true", "false", 1, 0, null, []]) {
      assert.deepEqual(issues({ [key]: value }), [`autonomy.${key}: expected true or false`], `${key}: ${JSON.stringify(value)}`);
    }
    for (const value of [true, false]) assert.deepEqual(issues({ [key]: value }), [], `${key}: ${value}`);
  }
  const refused = LEGACY_DOTFILES();
  refused.autonomy = { promoteIssues: true, mergeTwoWayDoors: "yes", resolveConflicts: 1 };
  assert.throws(() => convertLegacy(refused), (error: any) => error.issues.length === 2);
});

test("equivalenceReport compares mergeTwoWayDoors and resolveConflicts by the truthiness the runtime reads", () => {
  const raw = LEGACY_DOTFILES();
  // The runners test `autonomy.mergeTwoWayDoors` for truth: "yes" and 1 merge and resolve conflicts like true does.
  const truthy = { ...raw, autonomy: { ...raw.autonomy, mergeTwoWayDoors: "yes", resolveConflicts: 1 } };
  const converted = applyFactoryEnvOverrides(normalizeConfig(parseSimpleYaml(convertLegacy({ ...raw, autonomy: { ...raw.autonomy, mergeTwoWayDoors: true, resolveConflicts: true } }).yaml)), SLUG);
  assert.equal(converted.autonomy.mergeTwoWayDoors, true);
  const report = equivalenceReport(legacyConfigFrom(truthy, SLUG), converted);
  assert.deepEqual(report.differences.filter((line: string) => line.startsWith("autonomy.")), []);
  // The other way: a falsy value the runtime reads as off is off.
  const falsy = { ...raw, autonomy: { ...raw.autonomy, mergeTwoWayDoors: 0, resolveConflicts: "" } };
  const off = applyFactoryEnvOverrides(normalizeConfig(parseSimpleYaml(convertLegacy(raw).yaml)), SLUG);
  assert.deepEqual(equivalenceReport(legacyConfigFrom(falsy, SLUG), off).differences.filter((line: string) => line.startsWith("autonomy.")), []);
  assert.deepEqual(equivalenceReport(legacyConfigFrom(truthy, SLUG), off).differences.filter((line: string) => line.startsWith("autonomy.")),
    ["autonomy.mergeTwoWayDoors: legacy true, converted false", "autonomy.resolveConflicts: legacy true, converted false"]);
});

test("a file that names identities.work is refused as an identity version 1 cannot say, never converted", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.json"), JSON.stringify({ owner: "acme", identity: "work", identities: { work: { login: "acme-work[bot]" } } }));
  const run = await runSync(dir, ["--migrate"], { FACTORY_APP_SLUG: "acme-work" });
  assert.equal(run.status, 2, run.out + run.err);
  assert.match(run.out, /identity work: version 1 has one GitHub App identity \(master\)/);
  assert.doesNotMatch(run.out, /identities\.work is not declared/);
  // Named by the file and not declared: the name is still the one reported.
  writeFileSync(join(dir, "factory.json"), JSON.stringify({ owner: "acme", identity: "work" }));
  const undeclared = await runSync(dir, ["--migrate"], { FACTORY_APP_SLUG: "acme-work" });
  assert.equal(undeclared.status, 2, undeclared.out + undeclared.err);
  assert.match(undeclared.out, /identity work: version 1 has one GitHub App identity/);
  assert.equal(readFileSync(join(dir, "factory.json"), "utf8"), JSON.stringify({ owner: "acme", identity: "work" }), "nothing was written");
});

// ---- messages: sync ----

test("the delete-the-copy hints name the repository-relative path, in the plain refusal, the plan and the write", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), V1_REVIEW);
  copies(dir, { "factory-reviewer.yml": "name: mine\n" });
  const source = { read: async () => "name: upstream\n" };
  const hint = "(git rm .github/workflows/factory-reviewer.yml)";

  const plain = await runSync(dir, [], {}, { migrateSource: source });
  assert.equal(plain.status, 2, plain.err);
  assert.ok(plain.err.includes(hint), plain.err);
  assert.doesNotMatch(plain.err, /git rm factory-reviewer\.yml/);

  const plan = await runSync(dir, ["--migrate", "--from", SHA2], {}, { migrateSource: source });
  assert.ok(plan.out.includes(hint), plan.out);
  const applied = await runSync(dir, ["--migrate", "--apply", "--from", SHA2], {}, { migrateSource: source });
  assert.ok(applied.out.includes(hint), applied.out);
  assert.doesNotMatch(applied.out + plan.out, /git rm factory-reviewer\.yml/);
});

test("the migration plan, not only --apply, warns that a kept copy of an enabled module would run twice", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n  delivery: {}\n");
  copies(dir, { "factory-reviewer.yml": "name: mine\n", "factory-issue.yml": "name: upstream\n", "factory-daily.yml": "name: a disabled module's copy\n" });
  const source = { read: async (file: string) => (file === "factory-reviewer.yml" ? "name: upstream\n" : file === "factory-daily.yml" ? "name: different\n" : "name: upstream\n") };
  const warning = (file: string, module: string) =>
    `warning: .github/workflows/${file} would run ${module} twice next to mordecai.yml. Choose one: move the copy's change into factory.yaml and delete the copy (git rm .github/workflows/${file}), or disable the module.`;

  const plan = await runSync(dir, ["--migrate", "--from", SHA2], {}, { migrateSource: source });
  assert.equal(plan.status, 0, plan.err + plan.out);
  const lines = plan.out.split("\n");
  assert.ok(lines.includes(warning("factory-reviewer.yml", "pullRequestReview")), plan.out);
  assert.equal(lines.filter((line) => line.startsWith("warning: ")).length, 1, "one per kept copy of an enabled module; the disabled module's copy has none");
  assert.ok(lines.indexOf(warning("factory-reviewer.yml", "pullRequestReview")) > lines.indexOf("Kept, needs your decision:"), "after the list it is about");

  // Nothing to delete: the caller is current and every copy is kept. The warning is still there.
  assert.equal((await runSync(dir, ["--migrate", "--apply", "--from", SHA2], {}, { migrateSource: source })).status, 0);
  copies(dir, { "factory-reviewer.yml": "name: mine\n" });
  const nothing = await runSync(dir, ["--migrate", "--from", SHA2], {}, { migrateSource: source });
  assert.match(nothing.out, /^Nothing to delete; 2 kept copies still run alongside mordecai\.yml$/m);
  assert.ok(nothing.out.split("\n").includes(warning("factory-reviewer.yml", "pullRequestReview")), nothing.out);
});

test("--check says how to fix drift with the check's own pin and checkout", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), V1_REVIEW);
  assert.equal((await runSync(dir, [])).status, 0);
  const file = join(dir, ".github/workflows/mordecai.yml");
  writeFileSync(file, `${readFileSync(file, "utf8")}# edited\n`);
  const verifiedPin = { sha: SHA, tag: undefined };

  const bare = await runSync(dir, ["--check"], {}, { verifiedPin });
  assert.equal(bare.status, 1, bare.err);
  assert.ok(bare.err.includes(`.github/workflows/mordecai.yml is out of date. Run \`mordecai sync --sha ${SHA}\` and commit the result.\n`), bare.err);
  const checkout = join(dir, "mordecai checkout");
  const withRuntime = await runSync(dir, ["--check", "--runtime", checkout], {}, { verifiedPin });
  assert.ok(withRuntime.err.includes(`Run \`mordecai sync --sha ${SHA} --runtime ${checkout}\` and commit the result.\n`), withRuntime.err);
  // The pin is the one the file records, not the one a bare sync would choose.
  const recorded = await runSync(dir, ["--check"], {}, { verifiedPin: { sha: SHA2 } });
  assert.ok(recorded.err.includes(`mordecai sync --sha ${SHA2}\``), recorded.err);
});

test("a value error in sync names the problem, then points at --help; no usage block", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), V1_REVIEW);
  const gitlab = await runSync(dir, ["--migrate", "--forge", "gitlab"]);
  assert.equal(gitlab.status, 2);
  assert.equal(gitlab.err, "mordecai sync: --migrate only applies to GitHub workflows\nRun mordecai sync --help for options.\n");
  const upgrade = await runSync(dir, ["--migrate", "--upgrade", "v1.0.0"]);
  assert.equal(upgrade.status, 2);
  assert.equal(upgrade.err, "mordecai sync: --upgrade cannot be combined with --migrate\nRun mordecai sync --help for options.\n");
  // A flag mistake still prints the usage block.
  const unknown = await runSync(dir, ["--nope"]);
  assert.match(unknown.err, /\nUsage: mordecai sync/);
  assert.doesNotMatch(unknown.err, /Run mordecai sync --help/);
});

test("a configuration that parses badly is named by its path; one that cannot be read says so", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.json"), "{ not json");
  for (const argv of [[], ["--migrate"]]) {
    const run = await runSync(dir, argv);
    assert.equal(run.status, 2, run.err);
    assert.match(run.err, new RegExp(`^mordecai sync: ${join(dir, "factory.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `), argv.join(" "));
    assert.doesNotMatch(run.err, /Cannot read/, argv.join(" "));
  }
  const missing = join(dir, "missing.yaml");
  for (const argv of [[], ["--migrate"]]) {
    const run = await runSync(dir, argv, { FACTORY_CONFIG: missing });
    assert.equal(run.status, 2, run.err);
    assert.match(run.err, /^mordecai sync: Cannot read .*missing\.yaml: ENOENT/, argv.join(" "));
  }
});

// ---- the pin that predates callable workflows ----

test("with --runtime the message names the newest callable commit by its tag, else its branch, else says how to fetch one", async (context) => {
  const checkout = scratch(context);
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], { encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (message: string, text: string) => {
    mkdirSync(join(checkout, ".github/workflows"), { recursive: true });
    for (const file of ["factory-reviewer.yml"]) writeFileSync(join(checkout, ".github/workflows", file), text);
    git("add", "-A");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  const old = commit("old", "on: push\n");
  const dir = scratch(context);
  const refusal = async () => {
    const run = await runSync(dir, ["--sha", old, "--runtime", checkout], {}, { git: (args: string[]) => {
      const result = spawnSync("git", args, { encoding: "utf8", env: cleanEnv() });
      return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    } });
    assert.equal(run.status, 2, run.err);
    return run.err;
  };
  const head = `mordecai sync: ${old} predates callable workflows (factory-reviewer.yml lack a workflow_call trigger). `;
  const fetchHint = `Pin a commit that has them: git -C ${checkout} fetch origin feat/modular-adoption, then use git -C ${checkout} rev-parse FETCH_HEAD as --sha\n`;
  writeFileSync(join(dir, "factory.yaml"), V1_REVIEW);

  assert.equal(await refusal(), head + fetchHint, "nothing callable here");
  const callable = commit("callable", "on:\n  workflow_call:\n");
  git("branch", "-M", "feat/modular-adoption");
  assert.equal(await refusal(), `${head}The newest callable commit in ${checkout} is ${callable} (feat/modular-adoption); run again with --sha ${callable}\n`);
  git("tag", "v9.9.0");
  assert.equal(await refusal(), `${head}The newest callable commit in ${checkout} is ${callable} (v9.9.0); run again with --sha ${callable}\n`, "a release tag names it before a branch");
  // The advice runs: pinning that commit works.
  const pinned = await runSync(dir, ["--sha", callable, "--runtime", checkout], {}, { git: (args: string[]) => {
    const result = spawnSync("git", args, { encoding: "utf8", env: cleanEnv() });
    return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  } });
  assert.equal(pinned.status, 0, pinned.err);
});

// ---- flags ----

test("didYouMean prefers the declared flags that start with what was typed, and lists every one", () => {
  const declared = ["--app-id", "--key-file", "--model", "--model-key-file", "--runtime", "--runtime-ref", "--sha", "--runtime-x"];
  assert.equal(didYouMean("--key", declared), "Did you mean --key-file?");
  assert.equal(didYouMean("--key=1", declared), "Did you mean --key-file?");
  assert.equal(didYouMean("--run", declared), "Did you mean --runtime, --runtime-ref or --runtime-x?");
  assert.equal(didYouMean("--runtime-", declared), "Did you mean --runtime-ref or --runtime-x?");
  assert.equal(didYouMean("--model", declared), "", "a declared flag is no mistake");
  assert.equal(didYouMean("--model-k", declared), "Did you mean --model-key-file?");
  assert.equal(didYouMean("--", declared), "", "nothing typed after the dashes names nothing");
  assert.equal(didYouMean("--sh", declared), "Did you mean --sha?");
  const real = spawn(["init", "--key"], scratch({ after() {} }));
  assert.equal(real.status, 2);
  assert.ok(real.stderr.includes("\nDid you mean --key-file?\n"), real.stderr);
});

// ---- init ----

const initIo = (cwd: string, extra: Record<string, unknown> = {}) => {
  const output = capture();
  const git = (args: string[]) => (args[0] === "ls-remote" && args[1] === "--tags" ? { status: 0, stdout: `${SHA}\trefs/tags/v1.6.0\n`, stderr: "" } : { status: 1, stdout: "", stderr: "offline" });
  return { ...output, io: { ...output.io, cwd, interactive: false, ask: async () => { throw new Error("unexpected prompt"); }, git, fetch: callableFetch().fetch, ...extra } };
};

test("init checks a local factory.yaml for the chosen modules before it detects the repository", async (context) => {
  const cwd = scratch(context);
  writeFileSync(join(cwd, "factory.yaml"), V1_REVIEW);
  const lookup = { defaultRepo: () => { throw new Error("the repository must not be looked up first"); }, ghStatus: () => { throw new Error("gh must not be asked first"); } };
  for (const dryRun of [[], ["--dry-run"]]) {
    const run = initIo(cwd, lookup);
    assert.equal(await init(["--module", "pullRequestReview", "--module", "dailyReview", ...dryRun], run.io), 2, run.stderr());
    assert.equal(run.stderr(), "mordecai init: factory.yaml exists and does not enable dailyReview. Add this under modules, then run mordecai init again:\n  dailyReview: {}\n");
  }
  // With the generated workflow already in the working tree the lines to add are followed by sync.
  copies(cwd, { "mordecai.yml": "name: Mordecai\n" });
  const synced = initIo(cwd, lookup);
  assert.equal(await init(["--module", "dailyReview"], synced.io), 2);
  assert.ok(synced.stderr().includes("then run mordecai sync again:\n  dailyReview: {}\n"), synced.stderr());
  // A file that enables every chosen module goes on to the repository lookup.
  const next = initIo(cwd, { defaultRepo: () => { throw new Error("looked up"); } });
  assert.equal(await init(["--module", "pullRequestReview"], next.io), 1);
  assert.match(next.stderr(), /looked up/);
});

test("a missing --key-file or --model-key-file is one line and a pointer to --help, no usage block, exit 2", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const dir = scratch(context);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  writeFileSync(join(dir, "good.pem"), privateKey);
  writeFileSync(join(dir, "model.key"), "MODELSECRET");
  writeFileSync(join(dir, "empty.key"), "\n");
  const args = (pem: string, model: string) =>
    ["--repo", REPO, "--module", "pullRequestReview", "--app-id", "42", "--key-file", pem, "--model-key-file", model, "--sha", SHA, "--no-verify-pin", "--yes"];
  const missing = join(dir, "absent");
  const tail = "Run mordecai init --help for options.\n";

  const model = initIo(dir);
  assert.equal(await init(args(join(dir, "good.pem"), missing), model.io), 2, model.stderr());
  assert.ok(model.stderr().endsWith(`mordecai init: Model key file not found: ${missing}\n${tail}`), model.stderr());
  assert.doesNotMatch(model.stderr(), /Usage:/);

  const empty = initIo(dir);
  assert.equal(await init(args(join(dir, "good.pem"), join(dir, "empty.key")), empty.io), 2, empty.stderr());
  assert.ok(empty.stderr().endsWith(`mordecai init: Model key file is empty: ${join(dir, "empty.key")}\n${tail}`), empty.stderr());

  const app = initIo(dir);
  assert.equal(await init(args(missing, join(dir, "model.key")), app.io), 2, app.stderr());
  assert.ok(app.stderr().endsWith(`mordecai init: App key file not found: ${missing}\n${tail}`), app.stderr());
  assert.doesNotMatch(app.stderr(), /Usage:/);
  assert.deepEqual(world.called("secret", "set"), [], "nothing was set up");

  // A flag mistake keeps the usage block; a bad value is one line with no pointer.
  const bad = initIo(dir);
  assert.equal(await init(["--repo", "nope"], bad.io), 2);
  assert.equal(bad.stderr(), "mordecai init: Specify the repository as OWNER/REPO\n");
});

// ---- try ----

const TRY_FILES = (module: string) => ({ ".github/workflows/mordecai.yml": "name: Mordecai\n", "factory.yaml": `version: 1\nmodules:\n  ${module}: {}\n` });
const TRY_VARIABLES = { FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "opencode/x", FACTORY_RUNTIME_SHA: SHA, FACTORY_PAUSED: "true" };
const tryIo = (cwd: string) => {
  const output = capture();
  return { ...output, io: { ...output.io, interactive: false, ask: async () => { throw new Error("unexpected prompt"); }, sleep: async () => {}, now: () => 0, cwd } };
};

test("try --issue on a module that is not delivery is a value error, exit 2, before anything is dispatched", async (context) => {
  const world = createWorld({ files: TRY_FILES("pullRequestReview"), variables: TRY_VARIABLES });
  context.after(() => world.cleanup());
  const cwd = scratch(context);
  const run = tryIo(cwd);
  const code = await tryIt(["--repo", REPO, "--issue", "3", "--yes"], { ...run.io });
  assert.equal(code, 2, run.stderr());
  assert.equal(run.stderr(), "mordecai try: --issue is for delivery; pullRequestReview reviews pull requests (use --pr N)\n");
  assert.deepEqual(world.called("workflow", "run"), []);
  assert.equal(world.state().variables.FACTORY_PAUSED, "true", "nothing was resumed");

  world.update((state) => { state.files["factory.yaml"] = "version: 1\nmodules:\n  dailyReview: {}\n"; });
  const daily = tryIo(cwd);
  assert.equal(await tryIt(["--repo", REPO, "--issue", "3", "--yes"], { ...daily.io }), 2);
  assert.equal(daily.stderr(), "mordecai try: --issue is for delivery; dailyReview takes no issue\n");

  // --issue still reaches delivery.
  world.update((state) => { state.files["factory.yaml"] = "version: 1\nmodules:\n  delivery: {}\n"; });
  const delivery = tryIo(cwd);
  assert.equal(await tryIt(["--repo", REPO, "--issue", "3", "--yes"], { ...delivery.io }), 0, delivery.stderr());
  assert.doesNotMatch(delivery.stderr(), /--issue is for delivery/);
});

test("try without a found run points at the workflow's runs on GitHub", async (context) => {
  const world = createWorld({ files: TRY_FILES("dailyReview"), variables: { ...TRY_VARIABLES, FACTORY_PAUSED: "false" }, noRun: true });
  context.after(() => world.cleanup());
  const run = tryIo(scratch(context));
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...run.io, attempts: 1 }), 0, run.stderr());
  assert.ok(run.stdout().includes(`Dispatched the daily review in preview mode; follow it at https://github.com/${REPO}/actions/workflows/mordecai.yml\n`), run.stdout());
});

test("try's missing-variables hint names the commit the local mordecai.yml pins", async (context) => {
  const world = createWorld({ files: TRY_FILES("pullRequestReview"), variables: { FACTORY_APP_ID: "42" } });
  context.after(() => world.cleanup());
  const cwd = scratch(context);
  const without = tryIo(cwd);
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...without.io }), 1);
  assert.ok(without.stderr().includes(`is missing FACTORY_APP_SLUG, FACTORY_MODEL, FACTORY_RUNTIME_SHA. Run \`mordecai init --module pullRequestReview --repo ${REPO} --sha <commit> --runtime PATH\` again.`), without.stderr());

  writeFileSync(join(cwd, "factory.yaml"), V1_REVIEW);
  assert.equal((await runSync(cwd, ["--sha", SHA2])).status, 0);
  const pinned = tryIo(cwd);
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...pinned.io }), 1);
  assert.ok(pinned.stderr().includes(`Run \`mordecai init --module pullRequestReview --repo ${REPO} --sha ${SHA2} --runtime PATH\` again.`), pinned.stderr());
  assert.doesNotMatch(pinned.stderr(), /<commit>/);
});

// ---- doctor, release ----

test("doctor still prints the init command when gh cannot list pull requests", (context) => {
  const world = createWorld({ failing: ["pr list"] });
  context.after(() => world.cleanup());
  assert.throws(() => doctor(REPO), (error: Error) => {
    assert.equal(error.message, `factory.yaml is not on main. Merge the adoption pull request or run mordecai init --module <m> --repo ${REPO} --sha <commit> --runtime PATH`);
    return true;
  });
  assert.equal(world.called("pr", "list").length, 1, "it asked");
});

test("describeRelease ignores a GIT_DIR the process inherited (a git hook sets one)", (context) => {
  const other = scratch(context);
  const target = scratch(context);
  for (const [dir, tag] of [[other, "v0.0.1"], [target, "v2.0.0"]] as const) {
    for (const args of [["init", "--quiet"], ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "--quiet", "--allow-empty", "-m", "x"], ["tag", tag]]) {
      assert.equal(spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: cleanEnv() }).status, 0);
    }
  }
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = join(other, ".git");
  context.after(() => { if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved; });
  assert.equal(describeRelease(target), "v2.0.0");
  // Every call carries an environment with no repository variable, whatever git function answers.
  const seen: Array<Record<string, string | undefined> | undefined> = [];
  describeRelease(target, (_args: string[], options: any) => { seen.push(options?.env); return { status: 1, stdout: "", stderr: "" }; });
  assert.equal(seen.length, 2);
  for (const env of seen) assert.ok(env && !("GIT_DIR" in env), JSON.stringify(env));
});

// ---- the fakes ----

test("the init fake gh answers a list only for its own repository, refuses a secret for an undeclared environment and a label created twice", (context) => {
  const world = createWorld({ environments: { "factory-model": { custom: true, policies: [] } }, labels: ["ready-for-agent"] });
  context.after(() => world.cleanup());
  const gh = (args: string[], env: Record<string, string | undefined> = {}, input = "") =>
    spawnSync("gh", args, { encoding: "utf8", input, env: { ...process.env, GH_REPO: undefined, ...env } as NodeJS.ProcessEnv });
  const list = ["--state", "open", "--json", "number"];

  assert.equal(gh(["pr", "list", "--repo", REPO, ...list]).status, 0);
  const other = gh(["pr", "list", "--repo", "other/repo", ...list]);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /was asked about "other\/repo", not acme\/widgets/);
  assert.equal(gh(["pr", "list", ...list]).status, 1, "no --repo and no GH_REPO: gh would read the checkout, which the fake has not");
  assert.equal(gh(["pr", "list", ...list], { GH_REPO: REPO }).status, 0, "GH_REPO stands in for --repo");
  assert.equal(gh(["pr", "list", ...list], { GH_REPO: "other/repo" }).status, 1);
  assert.equal(gh(["pr", "list", "--repo", REPO, ...list], { GH_REPO: "other/repo" }).status, 0, "--repo wins over GH_REPO");
  for (const command of [["run", "list", "--json", "databaseId"], ["issue", "list", "--json", "number"]]) {
    assert.equal(gh([command[0], "list", "--repo", "other/repo", ...command.slice(2)]).status, 1, command[0]);
  }

  assert.equal(gh(["secret", "set", "OPENCODE_API_KEY", "--env", "factory-model", "--repo", REPO], {}, "v").status, 0);
  const undeclared = gh(["secret", "set", "OPENCODE_API_KEY", "--env", "nowhere", "--repo", REPO], {}, "v");
  assert.equal(undeclared.status, 1);
  assert.match(undeclared.stderr, /HTTP 404/);

  const label = (name: string) => gh(["api", "--method", "POST", `repos/${REPO}/labels`, "--input", "-"], {}, JSON.stringify({ name }));
  assert.equal(label("brand-new").status, 0);
  const duplicate = label("brand-new");
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /HTTP 422/);
  assert.equal(label("ready-for-agent").status, 1, "a label the repository has");
});
