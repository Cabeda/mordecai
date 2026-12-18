import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyFactoryEnvOverrides, configLoadMessage, loadConfig } from "../scripts/factory/config.mjs";
import { explain } from "../scripts/factory/cli/explain.mjs";
import { didYouMean } from "../scripts/factory/cli/flags.mjs";
import { main as init } from "../scripts/factory/cli/init.mjs";
import { main as tryIt } from "../scripts/factory/cli/try.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { legacyScopeWarnings, normalizeConfig } from "../scripts/factory/modules.mjs";
import { doctor } from "../scripts/factory/onboarding/enrollment.mjs";
import { main as sync } from "../scripts/factory/sync/cli.mjs";
import { equivalenceReport } from "../scripts/factory/sync/convert.mjs";
import { legacyConfigFrom } from "../scripts/factory/config.mjs";
import { callableFetch } from "./fixtures/callable.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";
import { REPO, SHA, capture, createWorld } from "./fixtures/factory-init-world.ts";

// Review round 11. Nothing here touches the network: gh is the fake on PATH, fetch is a stub, git answers offline.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(ROOT, "bin/mordecai.mjs");
const SHA2 = "fedcba9876543210fedcba9876543210fedcba98";
type Context = { after: (fn: () => void) => void };

function scratch(context: Context): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-review11-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spawn(args: string[], cwd: string, env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: cleanEnv({ FACTORY_CONFIG: undefined, ...env }) });
}

/** sync in-process, with no network and no git. */
function runSync(cwd: string, argv: string[], env: Record<string, string> = {}, migrateSource: unknown = { read: async () => null }) {
  const out: string[] = [];
  const err: string[] = [];
  return sync(["--forge", "github", "--sha", SHA, ...argv], {
    cwd, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text), env,
    git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch, migrateSource,
  } as any).then((status: number) => ({ status, out: out.join(""), err: err.join("") }));
}

const REVIEWER = { contents: "read", pull_requests: "write", issues: "read", checks: "write" };

// ---- 1, 2: the converter ----

test("the release's limits a legacy file omits are listed as defaults whether or not delivery is enabled", () => {
  const raw = { owner: "acme", roles: { reviewer: { permissions: REVIEWER } } };
  const legacy = legacyConfigFrom(raw, {});
  const converted = normalizeConfig(parseSimpleYaml("version: 1\nowner: acme\nmodules:\n  pullRequestReview: {}\n"));
  const limits = equivalenceReport(legacy, converted).defaults.filter((line) => line.startsWith("limits."));
  assert.deepEqual(limits, ["limits.concurrentChanges: legacy none, converted 1", "limits.attemptsPerTask: legacy none, converted 3", "limits.issuesPerDay: legacy none, converted 2"]);
  // With delivery on the same three are listed, and a limit the file states is compared, never a default.
  const withDelivery = { ...raw, roles: { ...raw.roles, implementer: { permissions: { contents: "write", pull_requests: "write", issues: "write", checks: "read" } } }, limits: { attemptsPerTask: 5 } };
  const both = equivalenceReport(legacyConfigFrom(withDelivery, {}), normalizeConfig(parseSimpleYaml("version: 1\nowner: acme\nmodules:\n  delivery: {}\n")));
  assert.ok(both.defaults.includes("limits.concurrentChanges: legacy none, converted 1"), both.defaults.join("\n"));
  assert.ok(!both.defaults.some((line) => line.startsWith("limits.attemptsPerTask")), "a stated limit is not a default");
  assert.ok(both.differences.some((line) => line.startsWith("limits.attemptsPerTask: legacy 5")), both.differences.join("\n"));
});

test("a legacy file with no identity run with FACTORY_APP_SLUG set is refused, naming the identity, never a TypeError", async (context) => {
  // The env override has nothing to replace in a config without identities.
  assert.doesNotThrow(() => applyFactoryEnvOverrides({ runtime: {}, limits: {} }, { FACTORY_APP_SLUG: "acme-bot" }));
  assert.doesNotThrow(() => applyFactoryEnvOverrides({ runtime: {}, limits: {}, identity: "master", identities: {} }, { FACTORY_APP_SLUG: "acme-bot" }));
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.json"), JSON.stringify({ owner: "acme" }));
  const refused = await runSync(dir, ["--migrate", "--accept-defaults"], { FACTORY_APP_SLUG: "acme-bot" });
  assert.equal(refused.status, 2, refused.out + refused.err);
  assert.doesNotMatch(refused.out + refused.err, /TypeError|Cannot read properties/);
  assert.match(refused.out, /identities\.master is not declared; version 1 takes the login from FACTORY_APP_SLUG/);
  assert.equal(readFileSync(join(dir, "factory.json"), "utf8"), JSON.stringify({ owner: "acme" }), "nothing was written");
  // The identity the file names is the one reported.
  writeFileSync(join(dir, "factory.json"), JSON.stringify({ owner: "acme", identity: "master" }));
  assert.match((await runSync(dir, ["--migrate"], { FACTORY_APP_SLUG: "acme-bot" })).out, /identities\.master is not declared/);
});

// ---- 3: operations ----

test("an invalid operations url says only that; a missing one says it is required", () => {
  const issues = (yaml: string) => {
    try {
      normalizeConfig(parseSimpleYaml(yaml));
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };
  const invalid = issues("version: 1\nmodules:\n  operations:\n    url: http://example.com/health\n");
  assert.match(invalid, /modules\.operations\.url: /);
  assert.doesNotMatch(invalid, /required/);
  assert.equal(invalid.split("\n").length, 1, invalid);
  const absent = issues("version: 1\nmodules:\n  operations: {}\n");
  assert.match(absent, /modules\.operations\.url: required when operations is enabled/);
  assert.equal(absent.split("\n").length, 1, absent);
});

// ---- 4, 5, 14: sync and --migrate --apply ----

function copies(dir: string, files: Record<string, string>) {
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, ".github/workflows", name), text);
}

test("a plain sync that cannot tell where a differing copy came from says it differs from the pin, never that it is a modified copy", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  copies(dir, { "factory-reviewer.yml": "name: mine\n" });
  const result = await runSync(dir, [], {}, { read: async () => "name: upstream\n" });
  assert.equal(result.status, 2);
  assert.ok(result.err.includes(`factory-reviewer.yml differs from the pinned commit ${SHA}; if it came from a release, run mordecai sync --migrate --from TAG.`), result.err);
  assert.doesNotMatch(result.err, /modified copy/);
  // Nothing to compare: the copy is not said to differ.
  const unknown = await runSync(dir, []);
  assert.doesNotMatch(unknown.err, /differs from the pinned commit|modified copy/);
});

test("--migrate --apply names each kept copy of an enabled module that would run twice, and the choice; the plan header is not repeated", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n  delivery: {}\n");
  copies(dir, {
    "factory-reviewer.yml": "name: mine\n", "factory-issue.yml": "name: also mine\n", "factory-fix-loop.yml": "name: upstream\n",
    "factory-janitor.yml": "name: upstream\n", "factory-daily.yml": "name: a disabled module's copy\n",
  });
  const source = { read: async (file: string) => (file === "factory-daily.yml" ? "name: different\n" : "name: upstream\n") };
  // The plan itself still says it.
  const plan = await runSync(dir, ["--migrate", "--from", SHA2], {}, source);
  assert.match(plan.out, /^Applying this also upgrades from /m);
  assert.match(plan.out, /^Migration plan/m);
  const apply = await runSync(dir, ["--migrate", "--apply", "--from", SHA2], {}, source);
  assert.equal(apply.status, 0, apply.err + apply.out);
  const lines = apply.out.split("\n");
  for (const [file, module] of [["factory-issue.yml", "delivery"], ["factory-reviewer.yml", "pullRequestReview"]]) {
    const warning = lines.find((line) => line.startsWith(`warning: .github/workflows/${file} would run ${module} twice`));
    assert.ok(warning, apply.out);
    assert.match(warning!, /Choose one: move the copy's change into factory\.yaml and delete the copy \(git rm [^)]+\), or disable the module\./);
  }
  assert.equal(lines.filter((line) => line.startsWith("warning: ")).length, 2, "one per kept copy of an enabled module: the disabled module's copy has none");
  assert.ok(lines.includes("deleted .github/workflows/factory-fix-loop.yml"), apply.out);
  // The plan's header lines belong to the plan; the upgrade fact is a note after the actions.
  assert.doesNotMatch(apply.out, /Caller pins|Copies compared against|Applying this also upgrades|Migration plan/);
  const note = lines.findIndex((line) => line.startsWith("Note: this also upgraded the pin from "));
  assert.ok(note > lines.findIndex((line) => line.startsWith("deleted ")), apply.out);
  assert.match(lines[note], new RegExp(`from ${SHA2.slice(0, 12)} to ${SHA.slice(0, 12)}\\.$`));
});

test("a single kept copy of an enabled module gets exactly one warning, and without a kept copy there is none", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  copies(dir, { "factory-reviewer.yml": "name: mine\n" });
  const apply = await runSync(dir, ["--migrate", "--apply"], {}, { read: async () => "name: upstream\n" });
  assert.equal(apply.out.split("\n").filter((line) => line.startsWith("warning: ")).length, 1, apply.out);
  assert.match(apply.out, /warning: \.github\/workflows\/factory-reviewer\.yml would run pullRequestReview twice next to mordecai\.yml\./);
  assert.doesNotMatch(apply.out, /Note: this also upgraded/, "the pin and the compared commit are the same");
  const clean = scratch(context);
  writeFileSync(join(clean, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  copies(clean, { "factory-reviewer.yml": "name: upstream\n" });
  const identical = await runSync(clean, ["--migrate", "--apply"], {}, { read: async () => "name: upstream\n" });
  assert.doesNotMatch(identical.out, /warning:|twice/);
});

// ---- 6, 7, 8: explain ----

function configFile(context: Context, yaml: string, env: Record<string, string> = {}) {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), yaml);
  return loadConfig(join(dir, "factory.yaml"), env);
}

test("explain's resolved values for dailyReview.experts show the effective list and mark a custom name that is not run", (context) => {
  const config = configFile(context,
    "version: 1\nmodules:\n  dailyReview:\n    experts: [security, mine, qa]\nexperts:\n  mine:\n    instructions: docs/mine.md\n  qa:\n    instructions: docs/qa.md\n");
  const text = explain(config, { release: "v1.6.0", module: "dailyReview" });
  const row = text.split("\n").find((line) => line.trimStart().startsWith("modules.dailyReview.experts")) ?? "";
  assert.match(row, /security, mine \(custom, not run\), qa\s+factory\.yaml$/, row);
  const json = JSON.parse(explain(config, { release: "v1.6.0", module: "dailyReview", json: true }));
  assert.deepEqual(json.resolved.dailyReview.find((entry: any) => entry.path === "modules.dailyReview.experts").value, ["security", "mine", "qa"], "the JSON keeps the plain list");
  const plain = explain(configFile(context, "version: 1\nmodules:\n  dailyReview:\n    experts: [security, qa]\n"), { release: "v1.6.0", module: "dailyReview" });
  assert.doesNotMatch(plain, /custom, not run/);
});

test("explain says, for a version 1 file without FACTORY_APP_SLUG, where the login comes from; with it, the login", (context) => {
  const unset = explain(configFile(context, "version: 1\nmodules:\n  pullRequestReview: {}\n"), { release: "v1.6.0" }).replace(/\s+/g, " ");
  assert.ok(unset.includes("Identity not set (set FACTORY_APP_SLUG: gh variable set FACTORY_APP_SLUG --body <slug>; mordecai init sets it on a new install; until then mordecai-factory[bot])"), unset);
  const set = explain(configFile(context, "version: 1\nmodules:\n  pullRequestReview: {}\n", { FACTORY_APP_SLUG: "acme-bot" }), { release: "v1.6.0" });
  assert.match(set, /Identity {5}acme-bot\[bot\]/);
  assert.doesNotMatch(set, /not set/);
});

test("explain shows the background cron passes of every enabled module that has them", (context) => {
  const config = configFile(context, "version: 1\nmodules:\n  pullRequestReview: {}\n  dailyReview: {}\n");
  const text = explain(config, { release: "v1.6.0" });
  assert.match(text, /^ {2}Background {3}\*\/30 \* \* \* \* {2}pull-request-review \(catches missed events\)$/m);
  const report = JSON.parse(explain(config, { release: "v1.6.0", json: true }));
  assert.deepEqual(report.modules.pullRequestReview.backgroundPasses, [{ cron: "*/30 * * * *", job: "pull-request-review", purpose: "catches missed events" }]);
  assert.deepEqual(report.modules.dailyReview.backgroundPasses, [], "the daily review runs on its own schedule only");
  // GitLab has no fixed-cron jobs.
  assert.deepEqual(JSON.parse(explain(config, { release: "v1.6.0", json: true, forge: "gitlab" })).modules.pullRequestReview.backgroundPasses, []);
});

// ---- 9: init ----

function key(context: Context) {
  const dir = scratch(context);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  writeFileSync(join(dir, "good.pem"), privateKey);
  writeFileSync(join(dir, "bad.pem"), "-----BEGIN RSA PRIVATE KEY-----\nnot a key\n-----END RSA PRIVATE KEY-----\n");
  writeFileSync(join(dir, "model.key"), "MODELSECRET");
  return { good: join(dir, "good.pem"), bad: join(dir, "bad.pem"), model: join(dir, "model.key"), dir };
}

const initIo = (cwd: string, extra: Record<string, unknown> = {}) => {
  const output = capture();
  const git = (args: string[]) => (args[0] === "ls-remote" && args[1] === "--tags" ? { status: 0, stdout: `${SHA}\trefs/tags/v1.6.0\n`, stderr: "" } : { status: 1, stdout: "", stderr: "offline" });
  return { ...output, io: { ...output.io, cwd, interactive: false, ask: async () => { throw new Error("unexpected prompt"); }, git, fetch: callableFetch().fetch, ...extra } };
};
const initArgs = (pem: string, model: string) =>
  ["--repo", REPO, "--module", "pullRequestReview", "--app-id", "42", "--key-file", pem, "--model-key-file", model, "--sha", SHA, "--no-verify-pin", "--yes"];

test("init names the App key file when it cannot sign (exit 2), and says GitHub could not be reached when the fetch fails (exit 1)", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const files = key(context);
  const cwd = scratch(context);
  const realFetch = globalThis.fetch;
  context.after(() => { globalThis.fetch = realFetch; });
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" }) }); }) as typeof fetch;

  const bad = initIo(cwd);
  assert.equal(await init(initArgs(files.bad, files.model), bad.io), 2, bad.stderr());
  assert.ok(bad.stderr().endsWith(`mordecai init: Cannot read the App private key at ${files.bad}: it must be the .pem file GitHub generated for the App\nRun mordecai init --help for options.\n`), bad.stderr());
  assert.doesNotMatch(bad.stderr(), /Usage:/);
  assert.equal(calls, 0, "a key that cannot sign never reaches the network");

  const unreachable = initIo(cwd);
  assert.equal(await init(initArgs(files.good, files.model), unreachable.io), 1, unreachable.stderr());
  assert.ok(unreachable.stderr().endsWith("mordecai init: Could not reach api.github.com to check the App installation: ENOTFOUND\n"), unreachable.stderr());
  assert.equal(calls, 1);
  assert.deepEqual(world.called("secret", "set"), [], "nothing was set up");

  // GitHub answers for the App and then not at all for the installation: that is still "could not reach", never "select the repository".
  calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify({ id: 42, slug: "acme-bot" }), { status: 200 });
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }) });
  }) as typeof fetch;
  const second = initIo(cwd);
  assert.equal(await init(initArgs(files.good, files.model), second.io), 1, second.stderr());
  assert.ok(second.stderr().endsWith("mordecai init: Could not reach api.github.com to check the App installation: ETIMEDOUT\n"), second.stderr());
  assert.doesNotMatch(second.stderr(), /Select /);
  assert.equal(calls, 2);
});

// ---- 10: doctor ----

test("doctor on a repository whose default branch has no factory.yaml names the branch, the adoption pull request and the init command", (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  assert.throws(() => doctor(REPO), (error: Error) => {
    assert.equal(error.message, `factory.yaml is not on main. Merge the adoption pull request or run mordecai init --module <m> --repo ${REPO} --sha <commit> --runtime PATH`);
    return true;
  });
  const url = `https://github.invalid/${REPO}/pull/9`;
  world.update((state) => { state.adoptionPr = url; });
  assert.throws(() => doctor(REPO), (error: Error) => {
    assert.ok(error.message.startsWith(`factory.yaml is not on main. Merge the adoption pull request (${url}) or run mordecai init --module <m> --repo ${REPO} --sha <commit> --runtime PATH`), error.message);
    return true;
  });
});

// ---- 11: try ----

test("try's recovery hint uses the commit the local mordecai.yml pins", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const cwd = scratch(context);
  const io = { interactive: false, ask: async () => { throw new Error("unexpected prompt"); }, sleep: async () => {}, now: () => 0 };
  const without = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...io, ...without.io, cwd }), 1);
  assert.ok(without.stderr().includes(`--repo ${REPO} --sha <commit> --runtime PATH`), without.stderr());

  writeFileSync(join(cwd, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  assert.equal((await runSync(cwd, ["--sha", SHA2])).status, 0);
  const pinned = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...io, ...pinned.io, cwd }), 1);
  assert.ok(pinned.stderr().includes(`--repo ${REPO} --sha ${SHA2} --runtime PATH`), pinned.stderr());
  assert.doesNotMatch(pinned.stderr(), /<commit>/);
});

// ---- 12: validation errors versus I/O failures ----

test("a file that was read and is invalid is named by its path alone; a file that cannot be read says so", async (context) => {
  assert.equal(configLoadMessage("factory.yaml", new Error("Unsupported factory config version: 9")), "factory.yaml: Unsupported factory config version: 9");
  assert.equal(configLoadMessage("factory.yaml", Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })), "Cannot read factory.yaml: ENOENT: no such file");
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 9\n");
  const invalid = await runSync(dir, []);
  assert.equal(invalid.err, `mordecai sync: ${join(dir, "factory.yaml")}: Unsupported factory config version: 9 (this release reads version: 1, or no version for the legacy shape)\n`);
  const unreadable = spawn(["explain"], dir, { FACTORY_CONFIG: join(dir, "missing.yaml") });
  assert.equal(unreadable.status, 2);
  assert.match(unreadable.stderr, /^Cannot read .*missing\.yaml: ENOENT/);
  const parseFailure = scratch(context);
  writeFileSync(join(parseFailure, "factory.json"), "{ not json");
  const broken = spawn(["explain"], parseFailure);
  assert.equal(broken.status, 2);
  assert.match(broken.stderr, /^factory\.json: /);
  assert.doesNotMatch(broken.stderr, /Cannot read/);
});

// ---- 13: init judges the local factory.yaml before it looks the repository up ----

test("init refuses a legacy factory.yaml in the working directory before it detects the repository", async (context) => {
  const cwd = scratch(context);
  writeFileSync(join(cwd, "factory.yaml"), "identity: master\nidentities:\n  master:\n    login: legacy[bot]\n");
  for (const dryRun of [[], ["--dry-run"]]) {
    const run = initIo(cwd, { defaultRepo: () => { throw new Error("the repository must not be looked up first"); }, ghStatus: () => { throw new Error("gh must not be asked first"); } });
    assert.equal(await init(["--module", "pullRequestReview", ...dryRun], run.io), 1, run.stderr());
    assert.equal(run.stderr(), "factory.yaml in the working tree is the legacy shape: init keeps it unchanged; convert it with `mordecai sync --migrate` first.\n");
  }
  // A version 1 file goes on to the repository lookup.
  writeFileSync(join(cwd, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  const next = initIo(cwd, { defaultRepo: () => { throw new Error("looked up"); } });
  assert.equal(await init(["--module", "pullRequestReview"], next.io), 1);
  assert.match(next.stderr(), /looked up/);
});

// ---- 15: the hermetic environment ----

test("cleanEnv strips every GH_* variable (GH_REPO, GH_CONFIG_DIR, GH_TOKEN...), and keeps one a test passes explicitly", () => {
  const saved = { ...process.env };
  Object.assign(process.env, { GH_REPO: "evil/x", GH_CONFIG_DIR: "/nonexistent", GH_TOKEN: "t", GH_HOST: "h", GH_ANYTHING: "1", GHOST: "kept" });
  try {
    const env = cleanEnv();
    assert.deepEqual(Object.keys(env).filter((name) => name.startsWith("GH_")), []);
    assert.equal(env.GHOST, "kept", "only GH_ is a prefix");
    const explicit = cleanEnv({ GH_CONFIG_DIR: "/tmp/gh-config", GH_REPO: undefined });
    assert.equal(explicit.GH_CONFIG_DIR, "/tmp/gh-config");
    assert.equal(explicit.GH_REPO, undefined);
    assert.deepEqual(Object.keys(explicit).filter((name) => name.startsWith("GH_")), ["GH_CONFIG_DIR"]);
    const restore = scrubProcessEnv();
    assert.equal(process.env.GH_REPO, undefined);
    restore();
    assert.equal(process.env.GH_REPO, "evil/x");
  } finally {
    for (const name of ["GH_REPO", "GH_CONFIG_DIR", "GH_TOKEN", "GH_HOST", "GH_ANYTHING", "GHOST"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

// ---- 16: the eval gh stub ----

test("the eval gh stub reads --body-file and fails a comment that has no body", (context) => {
  const dir = scratch(context);
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ repo: "eval/repo", commentAuthor: "bot", pr: { number: 7, headRefOid: "abc", state: "OPEN", comments: [] } }));
  writeFileSync(join(dir, "body.md"), "from a file\n");
  const stub = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, "scripts/evals/stubs/gh.mjs"), ...args], {
    encoding: "utf8", env: cleanEnv({ FAKE_GH_STATE: state, FAKE_GH_LOG: join(dir, "calls.log") }),
  });
  assert.equal(stub("pr", "comment", "7", "--repo", "eval/repo", "--body-file", join(dir, "body.md")).status, 0);
  assert.equal(stub("pr", "comment", "7", "--repo", "eval/repo", "--body", "inline").status, 0);
  const none = stub("pr", "comment", "7", "--repo", "eval/repo");
  assert.equal(none.status, 1);
  assert.match(none.stderr, /needs --body TEXT or --body-file FILE/);
  assert.equal(stub("pr", "comment", "7", "--repo", "eval/repo", "--body-file", join(dir, "missing.md")).status, 1);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).pr.comments.map((comment: { body: string }) => comment.body), ["from a file\n", "inline"]);
});

// ---- 17: flags ----

test("didYouMean: a flag that differs only in case says flags are case-sensitive; --flag=value is read; the nearest wins", () => {
  const declared = ["--json", "--module", "--forge", "--dry-run", "--dry-runs"];
  assert.equal(didYouMean("--JSON", declared), "Did you mean --json? Flags are case-sensitive.");
  assert.equal(didYouMean("--Dry-Run=x", declared), "Did you mean --dry-run? Flags are case-sensitive.");
  assert.equal(didYouMean("--jsn=1", declared), "Did you mean --json?");
  assert.equal(didYouMean("--json=1", declared), "", "a declared flag with a value is not a mistake");
  assert.equal(didYouMean("--dry-rn", declared), "Did you mean --dry-run?", "one edit from --dry-run, two from --dry-runs");
  assert.equal(didYouMean("--dry-runss", declared), "Did you mean --dry-runs?", "the nearest, not the first declared");
  assert.equal(didYouMean("--modle", ["--module", "--model"]), "Did you mean --module?", "a tie keeps the first declared");
  assert.equal(didYouMean("--nothing-alike", declared), "");
});

test("every flag in explain's usage text is one a mistyped flag can be matched to", (context) => {
  const dir = scratch(context);
  const usage = spawn(["explain", "--help"], dir).stdout;
  const flags = [...usage.matchAll(/^ {2}(--[a-z-]+)/gm)].map((match) => match[1]);
  assert.deepEqual(flags, ["--module", "--json", "--forge", "--app-id", "--app-slug", "--repo", "--help"]);
  for (const flag of flags) {
    const result = spawn(["explain", `${flag}x`], dir);
    assert.equal(result.status, 2);
    assert.ok(result.stderr.includes(`\nDid you mean ${flag}?\n`), `${flag}: ${result.stderr}`);
    const upper = spawn(["explain", flag.toUpperCase()], dir);
    assert.ok(upper.stderr.includes(`\nDid you mean ${flag}? Flags are case-sensitive.\n`), `${flag}: ${upper.stderr}`);
    const withValue = spawn(["explain", `${flag}x=1`], dir);
    assert.ok(withValue.stderr.includes(`\nDid you mean ${flag}?\n`), `${flag}=: ${withValue.stderr}`);
  }
});

test("legacyScopeWarnings reads version \"0\" as legacy, and a role with no permissions does not hide a later role's workflows grant", () => {
  const raw = { roles: { reviewer: { permissions: null }, implementer: { permissions: { contents: "write", workflows: "write" } } } };
  const warning = "roles.implementer.permissions.workflows: version 1 and conversion refuse this scope; Mordecai will still request it for this legacy file";
  assert.deepEqual(legacyScopeWarnings(raw), [warning]);
  assert.deepEqual(legacyScopeWarnings({ ...raw, version: "0" }), [warning]);
  assert.deepEqual(legacyScopeWarnings({ ...raw, version: 0 }), [warning]);
  assert.deepEqual(legacyScopeWarnings({ ...raw, version: 1 }), []);
  assert.deepEqual(legacyScopeWarnings({ ...raw, version: "1" }), []);
  assert.deepEqual(legacyScopeWarnings({ roles: { reviewer: {}, merger: null, implementer: { permissions: [] }, operator: { permissions: { workflows: "write" } } } }).length, 1);
});
