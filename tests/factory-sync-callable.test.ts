import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { main as realMain } from "../scripts/factory/sync/cli.mjs";
import { CALLED_FILES, uncheckedNote, writeCallableWorkflows } from "./fixtures/callable.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

after(scrubProcessEnv());

const WORKFLOW = ".github/workflows/mordecai.yml";
type Context = { after: (fn: () => void) => void };
type Main = typeof realMain;

function scratch(context: Context): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-sync-callable-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function realGit(args: string[], options: object = {}) {
  const result = spawnSync("git", args, { encoding: "utf8", env: cleanEnv(), ...options });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * A Mordecai checkout with four commits:
 *   old      v1.0.0  every called file exists but none accepts workflow_call (a release before modular adoption)
 *   noReview v1.1.0  everything is callable except factory-reviewer.yml
 *   noDaily  v1.2.0  everything is callable except factory-daily.yml
 *   callable v2.0.0  everything is callable
 */
function runtime(context: Context) {
  const dir = scratch(context);
  git(dir, "init", "--quiet");
  const commit = (name: string, tag: string, except: string[]) => {
    rmSync(join(dir, ".github"), { recursive: true, force: true });
    writeCallableWorkflows(dir, { except });
    for (const file of except) {
      mkdirSync(join(dir, ".github/workflows"), { recursive: true });
      writeFileSync(join(dir, ".github/workflows", file), "on:\n  workflow_dispatch:\n");
    }
    writeFileSync(join(dir, "f"), name);
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", name);
    git(dir, "tag", tag);
    return git(dir, "rev-parse", "HEAD");
  };
  // sync names a commit by the release tag that points at it.
  return {
    dir,
    label: (sha: string) => `${git(dir, "tag", "--points-at", sha)} (${sha})`,
    old: commit("old", "v1.0.0", CALLED_FILES),
    noReview: commit("noReview", "v1.1.0", ["factory-reviewer.yml"]),
    noDaily: commit("noDaily", "v1.2.0", ["factory-daily.yml"]),
    callable: commit("callable", "v2.0.0", []),
  };
}

function modules(enabled: string[]) {
  const on = (name: string) => enabled.includes(name);
  return {
    pullRequestReview: { enabled: on("pullRequestReview"), skills: [] },
    dailyReview: { enabled: on("dailyReview"), schedule: "17 7 * * *", timezone: "UTC", experts: ["security"], publish: "digest", mode: "digest" },
    delivery: { enabled: on("delivery"), intake: "off", merge: "manual", conflicts: "manual", requiredChecks: [], limits: {}, generatedPaths: [] },
    operations: { enabled: on("operations"), url: null, apps: [], recovery: "report" },
  };
}

function harness(cwd: string, enabled: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    cwd, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    loadConfig: () => ({ modules: modules(enabled) }),
    git: realGit,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

const refusal = (label: string, files: string) =>
  `mordecai sync: ${label} predates callable workflows (${files} lack workflow_call); pin a release that includes them with --upgrade TAG or --sha SHA\n`;

/**
 * The behavior under test, against any `main`: an old pin is refused by every route that can choose one,
 * and the refused run writes nothing. Throws when the check is missing.
 */
async function refusesOldPins(main: Main, context: Context) {
  const checkout = runtime(context);
  const refused = async (argv: string[], enabled: string[], label: string, files: string) => {
    const dir = scratch(context);
    const run = harness(dir, enabled);
    assert.equal(await main(["--forge", "github", ...argv, "--runtime", checkout.dir], run.io), 2, run.err());
    assert.ok(run.err().includes(refusal(label, files)), run.err());
    assert.equal(existsSync(join(dir, WORKFLOW)), false, "nothing was written");
  };
  await refused(["--sha", checkout.old], ["pullRequestReview"], checkout.label(checkout.old), "factory-reviewer.yml");
  await refused(["--upgrade", "v1.0.0"], ["pullRequestReview"], checkout.label(checkout.old), "factory-reviewer.yml");
  await refused(["--sha", checkout.noReview], ["pullRequestReview"], checkout.label(checkout.noReview), "factory-reviewer.yml");
}

test("a pin whose factory-reviewer.yml has no workflow_call is refused with --sha and --upgrade, and nothing is written", async (context) => {
  await refusesOldPins(realMain, context);
});

test("the newest release in --runtime is refused when it predates callable workflows", async (context) => {
  const checkout = runtime(context);
  // Make v1.0.0 the only release the checkout knows.
  for (const tag of ["v1.1.0", "v1.2.0", "v2.0.0"]) git(checkout.dir, "tag", "-d", tag);
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--runtime", checkout.dir], run.io), 2, run.err());
  assert.ok(run.err().includes(refusal(`v1.0.0 (${checkout.old})`, "factory-reviewer.yml")), run.err());
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
});

test("a commit whose called workflows all accept workflow_call is written, with and without a tag", async (context) => {
  const checkout = runtime(context);
  const dir = scratch(context);
  const sha = harness(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await realMain(["--forge", "github", "--sha", checkout.callable, "--runtime", checkout.dir], sha.io), 0, sha.err());
  assert.equal(sha.err(), "");
  assert.match(readFileSync(join(dir, WORKFLOW), "utf8"), new RegExp(`@${checkout.callable} # v2\\.0\\.0`));

  const upgrade = harness(scratch(context), ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v2.0.0", "--runtime", checkout.dir], upgrade.io), 0, upgrade.err());
  assert.equal(upgrade.err(), "");
});

test("every called workflow of the enabled modules is checked; delivery brings the reviewer along", async (context) => {
  const checkout = runtime(context);
  const sync = async (enabled: string[], sha: string) => {
    const dir = scratch(context);
    const run = harness(dir, enabled);
    const code = await realMain(["--forge", "github", "--sha", sha, "--ci-workflow", "CI", "--runtime", checkout.dir], run.io);
    return { code, err: run.err(), written: existsSync(join(dir, WORKFLOW)) };
  };

  // Delivery alone does not name the reviewer in its config, but its merge gate and repair loop run in it.
  const delivery = await sync(["delivery"], checkout.noReview);
  assert.equal(delivery.code, 2, delivery.err);
  assert.ok(delivery.err.includes(refusal(checkout.label(checkout.noReview), "factory-reviewer.yml")), delivery.err);
  assert.equal(delivery.written, false);

  // The same commit is fine for a module that does not call the reviewer.
  const daily = await sync(["dailyReview"], checkout.noReview);
  assert.equal(daily.code, 0, daily.err);
  assert.equal(daily.written, true);

  // The daily review's own file is checked when that module is on.
  const missingDaily = await sync(["pullRequestReview", "dailyReview"], checkout.noDaily);
  assert.equal(missingDaily.code, 2, missingDaily.err);
  assert.ok(missingDaily.err.includes(refusal(checkout.label(checkout.noDaily), "factory-daily.yml")), missingDaily.err);
  assert.equal(missingDaily.written, false);
  const reviewOnly = await sync(["pullRequestReview"], checkout.noDaily);
  assert.equal(reviewOnly.code, 0, reviewOnly.err);
});

test("without --runtime the pin is not checked: sync says so and writes the file", async (context) => {
  const dir = scratch(context);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--sha", sha], run.io), 0, run.err());
  assert.ok(run.err().includes(uncheckedNote(sha)), run.err());
  assert.match(readFileSync(join(dir, WORKFLOW), "utf8"), new RegExp(`@${sha}`));
});

test("a GitLab sync has no workflow_call to check and prints no note", async (context) => {
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "gitlab", "--sha", "0123456789abcdef0123456789abcdef01234567"], run.io), 0, run.err());
  assert.doesNotMatch(run.err(), /workflow_call/);
});

test("mutant: a sync that skips the workflow_call check fails the refusal test", async (context) => {
  // A copy of the generator and CLI with the one call removed. If the mutation applies and the refusal test
  // still passed, the test would not be testing the check.
  const copy = scratch(context);
  cpSync(join(import.meta.dirname, "../scripts/factory"), join(copy, "factory"), { recursive: true });
  const cli = join(copy, "factory/sync/cli.mjs");
  const source = readFileSync(cli, "utf8");
  const call = 'if (forge === "github") assertCallable({ git, runtime: options.runtime, pin, modules, err });';
  assert.ok(source.includes(call), "the call this mutant removes is still where it was");
  writeFileSync(cli, source.replace(call, "// check skipped"));
  assert.ok(readdirSync(join(copy, "factory/sync")).includes("cli.mjs"));
  const mutant = (await import(pathToFileURL(cli).href)) as { main: Main };

  await assert.rejects(() => refusesOldPins(mutant.main, context), { name: "AssertionError" });
  // The real one passes the same scenario.
  await refusesOldPins(realMain, context);
});
