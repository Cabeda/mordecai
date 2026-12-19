import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { main as realMain, parseArgs as realParse } from "../scripts/factory/sync/cli.mjs";
import { acceptsWorkflowCall } from "../scripts/factory/sync/callable.mjs";
import { CALLED_FILES, addWorkflowCall, callableFetch, noFetch, rawUrl, writeCallableWorkflows } from "./fixtures/callable.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";
import { SLUG } from "./fixtures/slug.ts";

after(scrubProcessEnv());

const WORKFLOW = ".github/workflows/mordecai.yml";
type Context = { after: (fn: () => void) => void };
type Main = typeof realMain;

// The test that is running (node:test runs a file's tests one at a time): a harness that gets no fetch of its own
// must not use the network, and says so when the test ends.
let running: Context | undefined;

function scratch(context: Context): string {
  running = context;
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

/** Real git for the checkout under test; anything that would reach a remote fails as it does offline. */
function localGit(args: string[], options: object = {}) {
  if (args.some((arg) => arg === "ls-remote" || arg === "fetch" || arg === "clone")) return { status: 1, stdout: "", stderr: "offline" };
  return realGit(args, options);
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

function harness(cwd: string, enabled: string[], extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    cwd, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    loadConfig: () => ({ modules: modules(enabled) }),
    git: localGit,
    fetch: noFetch(running), // a --runtime checkout answers; a test that needs the network passes its own fetch
    ...extra,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

/** K4: names the requirement and the fix; `release` is the newest release that does accept workflow_call, when there is one. */
const refusal = (label: string, files: string, release?: string) =>
  `mordecai sync: ${label} predates callable workflows (${files} lack a workflow_call trigger). Pin a commit that has them: --sha <commit> --runtime PATH${release ? ` or --upgrade ${release}` : ""}\n`;

/** With --runtime the message names the next command: the newest callable commit the checkout has, else how to fetch one. */
const runtimeRefusal = (label: string, files: string, dir: string, newest?: { sha: string; ref: string }) =>
  `mordecai sync: ${label} predates callable workflows (${files} lack a workflow_call trigger). ${newest
    ? `The newest callable commit in ${dir} is ${newest.sha} (${newest.ref}); run again with --sha ${newest.sha}`
    : `Pin a commit that has them: git -C ${dir} fetch origin feat/modular-adoption, then use git -C ${dir} rev-parse FETCH_HEAD as --sha`}\n`;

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
    assert.ok(run.err().includes(runtimeRefusal(label, files, checkout.dir, { sha: checkout.callable, ref: "v2.0.0" })), run.err());
    assert.equal(existsSync(join(dir, WORKFLOW)), false, "nothing was written");
  };
  await refused(["--sha", checkout.old], ["pullRequestReview"], checkout.label(checkout.old), "factory-reviewer.yml");
  await refused(["--upgrade", "v1.0.0"], ["pullRequestReview"], checkout.label(checkout.old), "factory-reviewer.yml");
  await refused(["--sha", checkout.noReview], ["pullRequestReview"], checkout.label(checkout.noReview), "factory-reviewer.yml");
}

test("a pin whose factory-reviewer.yml has no workflow_call is refused with --sha and --upgrade, and nothing is written", async (context) => {
  await refusesOldPins(realMain, context);
});

test("the only release in --runtime predates callable workflows: K1 says so and names the checkout's HEAD to pin", async (context) => {
  const checkout = runtime(context);
  // Make v1.0.0 the only release the checkout knows; HEAD (the callable commit) is untagged now.
  for (const tag of ["v1.1.0", "v1.2.0", "v2.0.0"]) git(checkout.dir, "tag", "-d", tag);
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--runtime", checkout.dir], run.io), 2, run.err());
  assert.equal(run.err(), `mordecai sync: Pin a commit: mordecai sync --sha ${checkout.callable} --runtime PATH (no Mordecai release accepts workflow_call yet; newest: v1.0.0)\n`);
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
  assert.ok(delivery.err.includes(runtimeRefusal(checkout.label(checkout.noReview), "factory-reviewer.yml", checkout.dir, { sha: checkout.callable, ref: "v2.0.0" })), delivery.err);
  assert.equal(delivery.written, false);

  // The same commit is fine for a module that does not call the reviewer.
  const daily = await sync(["dailyReview"], checkout.noReview);
  assert.equal(daily.code, 0, daily.err);
  assert.equal(daily.written, true);

  // The daily review's own file is checked when that module is on.
  const missingDaily = await sync(["pullRequestReview", "dailyReview"], checkout.noDaily);
  assert.equal(missingDaily.code, 2, missingDaily.err);
  assert.ok(missingDaily.err.includes(runtimeRefusal(checkout.label(checkout.noDaily), "factory-daily.yml", checkout.dir, { sha: checkout.callable, ref: "v2.0.0" })), missingDaily.err);
  assert.equal(missingDaily.written, false);
  const reviewOnly = await sync(["pullRequestReview"], checkout.noDaily);
  assert.equal(reviewOnly.code, 0, reviewOnly.err);
});

test("a GitLab sync has no workflow_call to check and prints no note", async (context) => {
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "gitlab", "--sha", "0123456789abcdef0123456789abcdef01234567"], run.io), 0, run.err());
  assert.doesNotMatch(run.err(), /workflow_call/);
});

/** A copy of scripts/factory with one source line changed; imports sync from it. */
async function mutantSync(context: Context, file: string, from: string, to: string): Promise<Main> {
  const copy = scratch(context);
  cpSync(join(import.meta.dirname, "../scripts/factory"), join(copy, "factory"), { recursive: true });
  cpSync(join(import.meta.dirname, "../package.json"), join(copy, "package.json"));
  const path = join(copy, "factory/sync", file);
  const source = readFileSync(path, "utf8");
  assert.ok(source.includes(from), `the line this mutant changes is still in ${file}: ${from}`);
  writeFileSync(path, source.replace(from, to));
  return ((await import(pathToFileURL(join(copy, "factory/sync/cli.mjs")).href)) as { main: Main }).main;
}

test("mutant: a sync that skips the workflow_call check fails the refusal test", async (context) => {
  // If the mutation applies and the refusal test still passed, the test would not be testing the check.
  const mutant = await mutantSync(context, "pin.mjs", "if (files && !checked) {", "if (false && files && !checked) {");
  await assert.rejects(() => refusesOldPins(mutant, context), { name: "AssertionError" });
  // The real one passes the same scenario.
  await refusesOldPins(realMain, context);
});

// ---- K1: the default pin is the newest release that accepts workflow_call ----

/**
 * A checkout with releases, oldest first, each either callable or lacking the reviewer's trigger:
 * `plan` is a list of [tag, callable].
 */
function releases(context: Context, plan: Array<[string, boolean]>) {
  const dir = scratch(context);
  git(dir, "init", "--quiet");
  const shas: Record<string, string> = {};
  for (const [tag, callable] of plan) {
    rmSync(join(dir, ".github"), { recursive: true, force: true });
    writeCallableWorkflows(dir, { except: callable ? [] : CALLED_FILES });
    for (const file of callable ? [] : CALLED_FILES) {
      mkdirSync(join(dir, ".github/workflows"), { recursive: true });
      writeFileSync(join(dir, ".github/workflows", file), "on:\n  workflow_dispatch:\n");
    }
    writeFileSync(join(dir, "f"), tag);
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", tag);
    git(dir, "tag", tag);
    shas[tag] = git(dir, "rev-parse", "HEAD");
  }
  return { dir, shas };
}

test("the default pin skips releases that predate workflow_call and says which one it chose", async (context) => {
  const checkout = releases(context, [["v1.0.0", false], ["v1.1.0", true], ["v1.2.0", false], ["v1.3.0", false]]);
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--runtime", checkout.dir], run.io), 0, run.err());
  assert.equal(run.err(), "pinning v1.1.0 (newest release that accepts workflow_call; v1.3.0 does not)\n");
  assert.match(readFileSync(join(dir, WORKFLOW), "utf8"), new RegExp(`@${checkout.shas["v1.1.0"]} # v1\\.1\\.0`));

  // When the newest release is callable nothing is skipped and the message is the old one.
  const newest = releases(context, [["v1.0.0", false], ["v1.1.0", true]]);
  const plain = harness(scratch(context), ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--runtime", newest.dir], plain.io), 0, plain.err());
  assert.equal(plain.err(), "pinning v1.1.0 (newest release)\n");
});

test("the default pin looks at the newest five releases only", async (context) => {
  // v1.0.0 is callable but six newer releases are not: the sixth-newest is out of reach.
  const checkout = releases(context, [["v1.0.0", true], ["v1.1.0", false], ["v1.2.0", false], ["v1.3.0", false], ["v1.4.0", false], ["v1.5.0", false], ["v1.6.0", false]]);
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--runtime", checkout.dir], run.io), 2, run.err());
  assert.match(run.err(), /^mordecai sync: Pin a commit: mordecai sync --sha [^ ]+ --runtime PATH \(no Mordecai release accepts workflow_call yet; newest: v1\.6\.0\)/);
  assert.equal(existsSync(join(dir, WORKFLOW)), false);

  // Five: the oldest of them is reached.
  const five = releases(context, [["v1.0.0", true], ["v1.1.0", false], ["v1.2.0", false], ["v1.3.0", false], ["v1.4.0", false]]);
  const reached = harness(scratch(context), ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--runtime", five.dir], reached.io), 0, reached.err());
  assert.match(reached.err(), /^pinning v1\.0\.0 /);
});

test("without --runtime the releases come from the remote, each checked on raw.githubusercontent.com, newest first", async (context) => {
  const [a, b, c] = ["a", "b", "c"].map((letter) => letter.repeat(40));
  const calls: string[][] = [];
  const remote = (args: string[]) => {
    calls.push(args);
    if (args[0] === "ls-remote" && args[1] === "--tags") return { status: 0, stdout: `${a}\trefs/tags/v1.20.0\n${b}\trefs/tags/v1.22.0\n${c}\trefs/tags/v1.21.0\n`, stderr: "" };
    return { status: 1, stdout: "", stderr: "offline" };
  };
  const seen: string[] = [];
  // Only the oldest of the three accepts workflow_call.
  const fetch = async (url: string) => {
    seen.push(url);
    const callable = url.includes(`/${a}/`);
    return { ok: true, status: 200, text: async () => (callable ? "on:\n  workflow_call:\n" : "on:\n  push:\n") };
  };
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: remote, fetch });
  assert.equal(await realMain(["--forge", "github"], run.io), 0, run.err());
  assert.equal(run.err(), "pinning v1.20.0 (newest release that accepts workflow_call; v1.22.0 does not)\n");
  assert.deepEqual(seen, [rawUrl(b, "factory-reviewer.yml"), rawUrl(c, "factory-reviewer.yml"), rawUrl(a, "factory-reviewer.yml")]);
  assert.match(readFileSync(join(dir, WORKFLOW), "utf8"), new RegExp(`@${a} # v1\\.20\\.0`));
});

test("no release accepts workflow_call and there is no checkout: the error gives the command to pin a commit, and looks nothing else up", async (context) => {
  const tag = "a".repeat(40);
  const asked: string[][] = [];
  const remote = (args: string[]) => {
    asked.push(args);
    if (args[0] === "ls-remote" && args[1] === "--tags") return { status: 0, stdout: `${tag}\trefs/tags/v1.22.0\n`, stderr: "" };
    return { status: 1, stdout: "", stderr: "offline" };
  };
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: remote, fetch: callableFetch({ uncallable: CALLED_FILES }).fetch });
  assert.equal(await realMain(["--forge", "github"], run.io), 2, run.err());
  assert.equal(run.err(), `mordecai sync: Pin a commit: mordecai sync --sha <a commit of ${SLUG} that includes modular adoption> --runtime PATH (no Mordecai release accepts workflow_call yet; newest: v1.22.0)\n`);
  assert.deepEqual(asked.map((args) => args[1]), ["--tags"], "the repository's main is not looked up: the network may be why we are here");
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
});

// ---- K2: without --runtime the file is fetched; a pin nobody could check is an error ----

const NEW_SHA = "0123456789abcdef0123456789abcdef01234567";

test("--sha without --runtime fetches each called file of that commit and writes when all accept workflow_call", async (context) => {
  const dir = scratch(context);
  const { fetch, urls } = callableFetch();
  const run = harness(dir, ["pullRequestReview", "dailyReview"], { fetch });
  assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], run.io), 0, run.err());
  assert.deepEqual(urls, [rawUrl(NEW_SHA, "factory-reviewer.yml"), rawUrl(NEW_SHA, "factory-daily.yml")]);
  assert.equal(run.err(), `verified ${NEW_SHA} accepts workflow_call (raw.githubusercontent.com)\n`);
  assert.equal(existsSync(join(dir, WORKFLOW)), true);
});

test("a fetched file without a workflow_call trigger is refused, and a missing one (404) counts as lacking it", async (context) => {
  for (const options of [{ uncallable: ["factory-reviewer.yml"] }, { absent: ["factory-reviewer.yml"] }]) {
    const dir = scratch(context);
    const run = harness(dir, ["pullRequestReview"], { fetch: callableFetch(options).fetch });
    assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], run.io), 2, run.err());
    assert.ok(run.err().includes(refusal(NEW_SHA, "factory-reviewer.yml")), run.err());
    assert.equal(existsSync(join(dir, WORKFLOW)), false);
  }
});

test("a pin that cannot be fetched is `could not verify`, with the reason, and writes nothing; --no-verify-pin downgrades it to a note", async (context) => {
  const failures: Array<[ReturnType<typeof callableFetch>, string]> = [
    [callableFetch({ fail: "ECONNRESET" }), `${rawUrl(NEW_SHA, "factory-reviewer.yml")}: ECONNRESET`],
    [callableFetch({ status: 503 }), `HTTP 503 for ${rawUrl(NEW_SHA, "factory-reviewer.yml")}`],
  ];
  for (const [{ fetch }, reason] of failures) {
    const dir = scratch(context);
    const run = harness(dir, ["pullRequestReview"], { fetch });
    assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], run.io), 2, run.err());
    assert.ok(run.err().includes(`mordecai sync: could not verify that ${NEW_SHA} accepts workflow_call (${reason}); pass --runtime PATH, or --no-verify-pin to skip\n`), run.err());
    assert.equal(existsSync(join(dir, WORKFLOW)), false);
  }

  const skipped = scratch(context);
  const run = harness(skipped, ["pullRequestReview"], { fetch: noFetch(context) });
  assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA, "--no-verify-pin"], run.io), 0, run.err());
  assert.equal(run.err(), `note: ${NEW_SHA} was not checked for workflow_call (--no-verify-pin)\n`, "--no-verify-pin is the only way to skip the check, and the only thing said");
  assert.equal(existsSync(join(skipped, WORKFLOW)), true);
});

test("the callable check applies to --dry-run and --check too, so --check fails on an uncallable pin", async (context) => {
  const dir = scratch(context);
  // A caller already written against a commit that does not accept workflow_call.
  const first = harness(dir, ["pullRequestReview"], { fetch: callableFetch().fetch });
  assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], first.io), 0, first.err());
  const before = readFileSync(join(dir, WORKFLOW), "utf8");

  const uncallable = callableFetch({ uncallable: ["factory-reviewer.yml"] }).fetch;
  for (const flag of ["--check", "--dry-run"]) {
    const run = harness(dir, ["pullRequestReview"], { fetch: uncallable });
    assert.equal(await realMain(["--forge", "github", flag], run.io), 2, `${flag}: ${run.err()}`);
    assert.ok(run.err().includes(refusal(NEW_SHA, "factory-reviewer.yml")), run.err());
    assert.equal(run.out(), "");
    const unreachable = harness(dir, ["pullRequestReview"], { fetch: callableFetch({ fail: "offline" }).fetch });
    assert.equal(await realMain(["--forge", "github", flag], unreachable.io), 2, flag);
    assert.match(unreachable.err(), /could not verify that /);
  }
  assert.equal(readFileSync(join(dir, WORKFLOW), "utf8"), before);

  // A callable pin is checked and then behaves as before.
  const ok = harness(dir, ["pullRequestReview"], { fetch: callableFetch().fetch });
  assert.equal(await realMain(["--forge", "github", "--check"], ok.io), 0, ok.err());
});


// ---- the search for a release, and what a failed lookup may never turn into ----

/** `git ls-remote --tags` for these releases (peeled); every other remote call fails as it does offline. */
function tagsGit(tags: Record<string, string>) {
  return (args: string[]) => (args[0] === "ls-remote" && args[1] === "--tags"
    ? { status: 0, stdout: Object.entries(tags).map(([tag, sha]) => `${sha}\trefs/tags/${tag}\n`).join(""), stderr: "" }
    : { status: 1, stdout: "", stderr: "offline" });
}

const callableText = "on:\n  workflow_call:\n";
const reply = (status: number, body = "") => ({ ok: status >= 200 && status < 300, status, text: async () => body });

test("when the newest release cannot be looked up, an older callable release is not pinned in its place", async (context) => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const urls: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    if (url.includes(`/${b}/`)) throw new TypeError("fetch failed", { cause: new Error("ETIMEDOUT") });
    return reply(200, callableText);
  };
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: tagsGit({ "v1.22.0": b, "v1.21.0": a }), fetch });
  assert.equal(await realMain(["--forge", "github"], run.io), 2, run.err());
  assert.equal(run.err(), `mordecai sync: could not verify that v1.22.0 (${b}) accepts workflow_call (${rawUrl(b, "factory-reviewer.yml")}: ETIMEDOUT); pass --runtime PATH, or --no-verify-pin to skip\n`);
  assert.deepEqual(urls, [rawUrl(b, "factory-reviewer.yml")], "the search stopped at the release it could not read");
  assert.equal(existsSync(join(dir, WORKFLOW)), false, "nothing was written");
});

test("when every lookup is rejected the answer is `could not verify`, never `no release accepts workflow_call yet`", async (context) => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const failing = callableFetch({ fail: "ECONNRESET" });
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: tagsGit({ "v1.22.0": b, "v1.21.0": a }), fetch: failing.fetch });
  assert.equal(await realMain(["--forge", "github"], run.io), 2, run.err());
  assert.match(run.err(), /could not verify that v1\.22\.0 /);
  assert.match(run.err(), /ECONNRESET/, "the reason in the error's cause is shown, not just `fetch failed`");
  assert.doesNotMatch(run.err(), /accepts workflow_call yet/);
  assert.equal(failing.urls.length, 1);
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
});

test("--no-verify-pin with no pin yet pins the newest release even when none accepts workflow_call, and says it was not checked", async (context) => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: tagsGit({ "v1.22.0": b, "v1.21.0": a }), fetch: noFetch(context) });
  assert.equal(await realMain(["--forge", "github", "--no-verify-pin"], run.io), 0, run.err());
  assert.equal(run.err(), `pinning v1.22.0 (newest release)\nnote: v1.22.0 (${b}) was not checked for workflow_call (--no-verify-pin)\n`);
  assert.match(readFileSync(join(dir, WORKFLOW), "utf8"), new RegExp(`@${b} # v1\\.22\\.0`));
});

test("the search looks through the newest five releases only: a callable sixth one is not found", async (context) => {
  const shas = ["1", "2", "3", "4", "5", "6"].map((digit) => digit.repeat(40));
  const tags = Object.fromEntries(shas.map((sha, index) => [`v1.${22 - index}.0`, sha]));
  const urls: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    return reply(200, url.includes(`/${shas[5]}/`) ? callableText : "on:\n  push:\n");
  };
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: tagsGit(tags), fetch });
  assert.equal(await realMain(["--forge", "github"], run.io), 2, run.err());
  assert.match(run.err(), /^mordecai sync: Pin a commit: mordecai sync --sha .* --runtime PATH \(no Mordecai release accepts workflow_call yet; newest: v1\.22\.0\)\n$/);
  assert.deepEqual(urls, shas.slice(0, 5).map((sha) => rawUrl(sha, "factory-reviewer.yml")), "five looked at, the sixth never");
  assert.equal(existsSync(join(dir, WORKFLOW)), false);

  // The fifth is found.
  const fifth = harness(scratch(context), ["pullRequestReview"], {
    git: tagsGit(tags), fetch: async (url: string) => reply(200, url.includes(`/${shas[4]}/`) ? callableText : "on:\n  push:\n"),
  });
  assert.equal(await realMain(["--forge", "github"], fifth.io), 0, fifth.err());
  assert.equal(fifth.err(), "pinning v1.18.0 (newest release that accepts workflow_call; v1.22.0 does not)\n");
});

test("only a 404 means the file is missing: any other status is `could not verify`, and the search stops at the first file", async (context) => {
  const both = ["pullRequestReview", "dailyReview"];
  for (const status of [401, 403, 429, 500, 502, 503]) {
    const { fetch, urls } = callableFetch({ status });
    const run = harness(scratch(context), both, { fetch });
    assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], run.io), 2, `${status}: ${run.err()}`);
    assert.equal(run.err(), `mordecai sync: could not verify that ${NEW_SHA} accepts workflow_call (HTTP ${status} for ${rawUrl(NEW_SHA, "factory-reviewer.yml")}); pass --runtime PATH, or --no-verify-pin to skip\n`, String(status));
    assert.deepEqual(urls, [rawUrl(NEW_SHA, "factory-reviewer.yml")], `${status}: one URL, no second file`);
  }
  // A 404 is an answer: both files are asked about, both are missing.
  const missing = callableFetch({ status: 404 });
  const run = harness(scratch(context), both, { fetch: missing.fetch });
  assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], run.io), 2);
  assert.ok(run.err().includes(refusal(NEW_SHA, "factory-reviewer.yml, factory-daily.yml")), run.err());
  assert.equal(missing.urls.length, 2);

  // A status in the search for a release stops it there too: the older release is not pinned instead.
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const urls: string[] = [];
  const throttled = harness(scratch(context), ["pullRequestReview"], {
    git: tagsGit({ "v1.22.0": b, "v1.21.0": a }),
    fetch: async (url: string) => { urls.push(url); return url.includes(`/${b}/`) ? reply(429) : reply(200, callableText); },
  });
  assert.equal(await realMain(["--forge", "github"], throttled.io), 2);
  assert.match(throttled.err(), /could not verify that v1\.22\.0 .*HTTP 429/);
  assert.deepEqual(urls, [rawUrl(b, "factory-reviewer.yml")]);
});

test("a --runtime commit that lacks a caller file altogether predates callable workflows, and the error names the file", async (context) => {
  const checkout = scratch(context);
  git(checkout, "init", "--quiet");
  writeCallableWorkflows(checkout, { except: ["factory-reviewer.yml"] });
  assert.equal(existsSync(join(checkout, ".github/workflows/factory-reviewer.yml")), false);
  writeFileSync(join(checkout, "f"), "x");
  git(checkout, "add", "-A");
  git(checkout, "commit", "--quiet", "-m", "no reviewer");
  const sha = git(checkout, "rev-parse", "HEAD");
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--sha", sha, "--runtime", checkout], run.io), 2, run.err());
  assert.equal(run.err(), runtimeRefusal(sha, "factory-reviewer.yml", checkout));
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
});

test("without a release or a checkout HEAD to name, every `pin a commit` message gives the same command, and a failed lookup gives it too", async (context) => {
  const command = `mordecai sync --sha <a commit of ${SLUG} that includes modular adoption> --runtime PATH`;
  const offline = harness(scratch(context), ["pullRequestReview"], { git: () => ({ status: 1, stdout: "", stderr: "offline" }) });
  assert.equal(await realMain(["--forge", "github"], offline.io), 2);
  assert.equal(offline.err(), `mordecai sync: Pin a commit: ${command} (could not look up the newest Mordecai release: git ls-remote https://github.com/${SLUG} failed: offline)\n`);
  assert.doesNotMatch(offline.err(), /--upgrade TAG|--runtime-ref/);

  const none = harness(scratch(context), ["pullRequestReview"], { git: () => ({ status: 0, stdout: "", stderr: "" }) });
  assert.equal(await realMain(["--forge", "github"], none.io), 2);
  assert.equal(none.err(), `mordecai sync: Pin a commit: ${command} (no vX.Y.Z release tag was found in ${SLUG})\n`);

  // --no-verify-pin does not look for a callable release, but it still needs the newest one: the same advice when that fails.
  const unchecked = harness(scratch(context), ["pullRequestReview"], { git: () => ({ status: 1, stdout: "", stderr: "offline" }) });
  assert.equal(await realMain(["--forge", "github", "--no-verify-pin"], unchecked.io), 2);
  assert.equal(unchecked.err(), `mordecai sync: Pin a commit: ${command} (could not look up the newest Mordecai release: git ls-remote https://github.com/${SLUG} failed: offline)\n`);

  // With a checkout, the command names its HEAD, even when the lookup of the releases fails.
  const checkout = runtime(context);
  for (const tag of ["v1.0.0", "v1.1.0", "v1.2.0", "v2.0.0"]) git(checkout.dir, "tag", "-d", tag);
  const head = git(checkout.dir, "rev-parse", "HEAD");
  const withHead = harness(scratch(context), ["pullRequestReview"], { git: localGit });
  assert.equal(await realMain(["--forge", "github", "--runtime", checkout.dir], withHead.io), 2);
  assert.equal(withHead.err(), `mordecai sync: Pin a commit: mordecai sync --sha ${head} --runtime PATH (could not look up the newest Mordecai release: git ls-remote https://github.com/${SLUG} failed: offline)\n`);
});

const harnessWithFetch = (cwd: string) => harness(cwd, ["pullRequestReview"], { fetch: callableFetch().fetch });

test("a downgrade is refused in the same words for --sha and --upgrade, naming the tags or `untagged`", async (context) => {
  const checkout = scratch(context);
  git(checkout, "init", "--quiet");
  const commit = (name: string, tag?: string) => {
    writeCallableWorkflows(checkout);
    writeFileSync(join(checkout, "f"), name);
    git(checkout, "add", "-A");
    git(checkout, "commit", "--quiet", "-m", name);
    if (tag) git(checkout, "tag", tag);
    return git(checkout, "rev-parse", "HEAD");
  };
  const oldUntagged = commit("old");
  const oldTagged = commit("older tagged", "v1.0.0");
  const newTagged = commit("new tagged", "v2.0.0");
  const newUntagged = commit("new untagged");
  const pin = async (sha: string, ...more: string[]) => {
    const run = harness(dir, ["pullRequestReview"]);
    const code = await realMain(["--forge", "github", "--sha", sha, "--runtime", checkout, ...more], run.io);
    return { code, err: run.err() };
  };
  const dir = scratch(context);
  assert.equal((await pin(newTagged)).code, 0);
  assert.equal((await pin(oldUntagged)).err, `mordecai sync: --sha ${oldUntagged} (untagged) is older than the current pin ${newTagged} (v2.0.0); pass --allow-downgrade to move back\n`);
  assert.equal((await pin(oldTagged)).err, `mordecai sync: --sha ${oldTagged} (v1.0.0) is older than the current pin ${newTagged} (v2.0.0); pass --allow-downgrade to move back\n`);
  // The current pin is untagged: the message says so.
  assert.equal((await pin(newUntagged, "--allow-downgrade")).code, 0);
  assert.equal((await pin(oldTagged)).err, `mordecai sync: --sha ${oldTagged} (v1.0.0) is older than the current pin ${newUntagged} (untagged); pass --allow-downgrade to move back\n`);
  // A file that records no tag still gets the release the checkout knows for its commit.
  const bare = scratch(context);
  const noTag = harnessWithFetch(bare);
  assert.equal(await realMain(["--forge", "github", "--sha", newTagged], noTag.io), 0, noTag.err());
  assert.ok(!readFileSync(join(bare, WORKFLOW), "utf8").includes("# v2.0.0"), "pinned without a runtime: no tag comment");
  const known = harness(bare, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--sha", oldTagged, "--runtime", checkout], known.io), 2);
  assert.equal(known.err(), `mordecai sync: --sha ${oldTagged} (v1.0.0) is older than the current pin ${newTagged} (v2.0.0); pass --allow-downgrade to move back\n`);
  const upgrade = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v1.0.0", "--runtime", checkout], upgrade.io), 2);
  assert.equal(upgrade.err(), `mordecai sync: --upgrade v1.0.0 (${oldTagged}) is older than the current pin ${newUntagged} (untagged); pass --allow-downgrade to move back\n`);
});

// ---- K3: only a real trigger counts ----

test("a workflow_call that is only a comment, a job or a string is not a trigger; the inline forms are", async (context) => {
  const accepts = (text: string) => acceptsWorkflowCall(text);
  assert.equal(accepts("on:\n  workflow_call:\n"), true);
  assert.equal(accepts("name: x\non:\n  push:\n  workflow_call:\n    inputs: {}\njobs: {}\n"), true);
  assert.equal(accepts("on:\n    workflow_call:\n"), true, "any indentation");
  assert.equal(accepts("on: workflow_call\n"), true);
  assert.equal(accepts("on: [push, workflow_call]\n"), true);
  assert.equal(accepts("on: [push,\n  workflow_call]\n"), true);
  assert.equal(accepts("on:\n  - push\n  - workflow_call\n"), true);
  assert.equal(accepts("on: { push: {}, workflow_call: {} }\n"), true);
  assert.equal(accepts('"on":\n  workflow_call:\n'), true);
  assert.equal(accepts('on:\n  "workflow_call":\n'), true, "a double-quoted key");
  assert.equal(accepts("on:\n  'workflow_call':\n"), true, "a single-quoted key");
  assert.equal(accepts("'on':\n  'workflow_call':\n"), true);
  assert.equal(accepts('on:\n  - "workflow_call"\n'), true);
  assert.equal(accepts("on: ['push', 'workflow_call']\n"), true);
  assert.equal(accepts("on: 'workflow_call'\n"), true);
  assert.equal(accepts('on:\n  "workflow_call_not":\n'), false, "quoted, but another name");
  assert.equal(accepts("on: # what starts this\n  workflow_call:\n"), true, "a comment after on:");
  assert.equal(accepts("on: [push, # a comment\n  workflow_call]\n"), true, "a comment inside a flow list");
  assert.equal(accepts("on: # what starts this\n  push:\n"), false);

  assert.equal(accepts("on:\n  push:\n  #   workflow_call:\n"), false, "a commented key");
  assert.equal(accepts("on: push # workflow_call\n"), false, "a trailing comment");
  assert.equal(accepts("on: [push] # workflow_call\n"), false);
  assert.equal(accepts("on:\n  push:\n#  workflow_call:\n"), false);
  assert.equal(accepts("on:\n  push:\n    branches: [workflow_call]\n"), false, "a value deeper in the block");
  assert.equal(accepts("on:\n  push:\n    paths:\n      - workflow_call\n"), false);
  assert.equal(accepts("on:\n  push:\njobs:\n  workflow_call:\n    runs-on: x\n"), false, "a job with that name");
  assert.equal(accepts("on:\n  push:\njobs:\n  a:\n    steps:\n      - run: echo workflow_call\n"), false);
  assert.equal(accepts("name: workflow_call\non: push\n"), false);
  assert.equal(accepts("on:\n  workflow_call_not:\n"), false);
  assert.equal(accepts("on: [push, pull_request]\n"), false);
  assert.equal(accepts(""), false);
  assert.equal(accepts("jobs:\n  workflow_call:\n"), false, "no on: at all");

  // Through sync: the old check (any line `  workflow_call:`) accepted this commented file.
  const dir = scratch(context);
  const commented = { ok: true, status: 200, text: async () => "on:\n  workflow_dispatch:\n#   workflow_call:\n" };
  const run = harness(dir, ["pullRequestReview"], { fetch: async () => commented });
  assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], run.io), 2, run.err());
  assert.ok(run.err().includes(refusal(NEW_SHA, "factory-reviewer.yml")), run.err());
});

test("a --runtime checkout is judged by the same trigger test", async (context) => {
  const dir = scratch(context);
  const checkout = scratch(context);
  git(checkout, "init", "--quiet");
  mkdirSync(join(checkout, ".github/workflows"), { recursive: true });
  for (const file of CALLED_FILES) writeFileSync(join(checkout, ".github/workflows", file), "on:\n  push:\n#   workflow_call:\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "--quiet", "-m", "commented");
  const sha = git(checkout, "rev-parse", "HEAD");
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--sha", sha, "--runtime", checkout], run.io), 2, run.err());
  assert.equal(run.err(), runtimeRefusal(sha, "factory-reviewer.yml", checkout));
});

test("the test fixture adds workflow_call to every shape of on: it can, and throws on one it cannot", () => {
  for (const [before, shape] of [
    ["on:\n  push:\n", "map"], ["on:\n  - push\n", "list"], ["on: [push]\n", "inline list"], ["on: push\n", "scalar"], ["on: []\n", "empty inline list"],
  ] as const) {
    const after = addWorkflowCall(before);
    assert.equal(acceptsWorkflowCall(after), true, `${shape}: ${after}`);
  }
  assert.equal(addWorkflowCall("on:\n  workflow_call:\n"), "on:\n  workflow_call:\n", "already callable: unchanged");
  assert.throws(() => addWorkflowCall("jobs: {}\n"), /no top-level `on:`/);
  assert.throws(() => addWorkflowCall("on: {push: {}}\n"), /cannot add workflow_call/);
});

// ---- K8, K9: --upgrade TAG with --sha, and a tag the checkout lacks ----

test("--upgrade TAG --sha SHA: with --runtime the tag must be that commit; without it the file names no tag", async (context) => {
  const checkout = runtime(context);
  const dir = scratch(context);

  const matching = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v2.0.0", "--sha", checkout.callable, "--runtime", checkout.dir], matching.io), 0, matching.err());
  assert.match(readFileSync(join(dir, WORKFLOW), "utf8"), new RegExp(`@${checkout.callable} # v2\\.0\\.0`));
  assert.equal(matching.err(), "");

  const other = scratch(context);
  const wrong = harness(other, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v1.2.0", "--sha", checkout.callable, "--runtime", checkout.dir], wrong.io), 2);
  assert.equal(wrong.err(), `mordecai sync: tag v1.2.0 points at ${checkout.noDaily}, not ${checkout.callable}; drop --sha or pass the matching commit\n`);
  assert.equal(existsSync(join(other, WORKFLOW)), false);

  // Without a checkout nobody can say the tag is that commit: the commit is pinned, with a note and no tag comment.
  const bare = scratch(context);
  const noted = harness(bare, ["pullRequestReview"], { fetch: callableFetch().fetch });
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v2.0.0", "--sha", NEW_SHA], noted.io), 0, noted.err());
  assert.equal(noted.err(), `note: v2.0.0 was not checked against --sha ${NEW_SHA}, so the file names no tag; pass --runtime PATH to check it\nverified ${NEW_SHA} accepts workflow_call (raw.githubusercontent.com)\n`);
  const line = readFileSync(join(bare, WORKFLOW), "utf8").split("\n").find((text) => text.includes("factory-reviewer.yml@"))!;
  assert.ok(line.endsWith(`@${NEW_SHA}`), line);
});

test("a tag the --runtime checkout lacks is an error and the remote is never asked; without --runtime the error says the lookup went to github.com", async (context) => {
  const checkout = runtime(context);
  const calls: string[][] = [];
  const spy = (args: string[], options: object = {}) => { calls.push(args); return localGit(args, options); };
  const dir = scratch(context);
  const local = harness(dir, ["pullRequestReview"], { git: spy });
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v9.9.9", "--runtime", checkout.dir], local.io), 2);
  assert.equal(local.err(), `mordecai sync: tag v9.9.9 not found in --runtime ${checkout.dir}; fetch tags there or pass --sha\n`);
  assert.deepEqual(calls.filter((args) => args[0] === "ls-remote" || args[0] === "fetch"), []);

  const remote = harness(dir, ["pullRequestReview"], { git: () => ({ status: 0, stdout: "", stderr: "" }) });
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v9.9.9"], remote.io), 2);
  assert.equal(remote.err(), `mordecai sync: tag v9.9.9 was not found on github.com (git ls-remote https://github.com/${SLUG}); pass --sha to pin a commit without network access\n`);
});

// ---- K11: the downgrade guard covers --sha ----

test("--sha to a commit older than the current pin is refused without --allow-downgrade, which both --sha and --upgrade accept", async (context) => {
  const checkout = runtime(context);
  const dir = scratch(context);
  const modulesOn = ["dailyReview"]; // callable at noReview, noDaily is not
  const pinned = harness(dir, modulesOn);
  assert.equal(await realMain(["--forge", "github", "--sha", checkout.callable, "--runtime", checkout.dir], pinned.io), 0, pinned.err());
  const before = readFileSync(join(dir, WORKFLOW), "utf8");

  const refused = harness(dir, modulesOn);
  assert.equal(await realMain(["--forge", "github", "--sha", checkout.noReview, "--runtime", checkout.dir], refused.io), 2);
  assert.equal(refused.err(), `mordecai sync: --sha ${checkout.noReview} (v1.1.0) is older than the current pin ${checkout.callable} (v2.0.0); pass --allow-downgrade to move back\n`);
  assert.equal(readFileSync(join(dir, WORKFLOW), "utf8"), before, "nothing was written");

  const allowed = harness(dir, modulesOn);
  assert.equal(await realMain(["--forge", "github", "--sha", checkout.noReview, "--runtime", checkout.dir, "--allow-downgrade"], allowed.io), 0, allowed.err());
  assert.match(readFileSync(join(dir, WORKFLOW), "utf8"), new RegExp(`@${checkout.noReview}`));

  // Forward, and the same commit, are not downgrades.
  const forward = harness(dir, modulesOn);
  assert.equal(await realMain(["--forge", "github", "--sha", checkout.callable, "--runtime", checkout.dir], forward.io), 0, forward.err());

  // Without a checkout nothing can tell, and --sha says nothing more than it already did.
  const blind = harness(dir, modulesOn, { fetch: callableFetch().fetch });
  assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], blind.io), 0, blind.err());
  assert.equal(blind.err(), `verified ${NEW_SHA} accepts workflow_call (raw.githubusercontent.com)\n`);

  assert.doesNotThrow(() => realParse(["--sha", NEW_SHA, "--allow-downgrade"]));
  assert.doesNotThrow(() => realParse(["--upgrade", "v1.0.0", "--allow-downgrade"]));
  assert.throws(() => realParse(["--allow-downgrade"]), { message: "--allow-downgrade only applies with --upgrade or --sha" });
});

// ---- the real CLI, with the network closed ----

/**
 * A preload (`node --require`) that makes every network call of the CLI under test visible and impossible: fetch and
 * net.connect / net.createConnection / Socket#connect append what they were asked to `log` and throw. The CLI's git calls
 * are a separate process, which `refusingGit` (a git in front of the real one on PATH) records the same way.
 */
function networkProbe(context: Context) {
  const dir = scratch(context);
  const log = join(dir, "network.log");
  const preload = join(dir, "block-network.cjs");
  writeFileSync(log, "");
  writeFileSync(preload, `const { appendFileSync } = require("node:fs");
const net = require("node:net");
const record = (line) => appendFileSync(${JSON.stringify(log)}, line + "\\n");
const blocked = (what) => new Error("blocked in tests: " + what);
globalThis.fetch = async (input) => {
  const url = String(input?.url ?? input);
  record("fetch " + url);
  throw new TypeError("fetch failed", { cause: blocked(url) });
};
for (const name of ["connect", "createConnection"]) {
  net[name] = (...args) => { record("net." + name + " " + JSON.stringify(args.map((arg) => (typeof arg === "object" ? arg : String(arg))))); throw blocked("net." + name); };
}
net.Socket.prototype.connect = function (...args) { record("Socket.connect " + JSON.stringify(args)); throw blocked("Socket.connect"); };
`);
  return { preload, recorded: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

/**
 * The environment of a child that runs under the probe: NODE_OPTIONS is exactly `--require <probe.preload>`, whatever the
 * outer run was started with (an outer preload, a flag): an inherited value is overwritten, never appended to.
 */
function probeEnv(probe: { preload: string }, extra: Record<string, string | undefined> = {}) {
  return cleanEnv({ ...extra, NODE_OPTIONS: `--require ${probe.preload}` });
}

test("a child under the network probe has exactly the probe as NODE_OPTIONS, not what the outer run was started with", (context) => {
  const probe = networkProbe(context);
  const outer = process.env.NODE_OPTIONS;
  context.after(() => { if (outer === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = outer; });
  process.env.NODE_OPTIONS = "--require /nonexistent/outer-preload.cjs";
  const env = probeEnv(probe, { HTTPS_PROXY: "http://127.0.0.1:9" });
  assert.equal(env.NODE_OPTIONS, `--require ${probe.preload}`);
  const child = spawnSync(process.execPath, ["-e", "console.log(process.env.NODE_OPTIONS)"], { encoding: "utf8", env });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, `--require ${probe.preload}\n`);
  // Without the probe the outer value is not inherited either.
  assert.equal(cleanEnv().NODE_OPTIONS, undefined);
});

test("the real CLI reports a pin it cannot fetch, naming the URL it asked for; with --runtime, --no-verify-pin or a recorded pin it asks the network nothing", (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  // A git that refuses every remote operation, recorded, in front of the real one on PATH.
  const bin = scratch(context);
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const log = join(bin, "git.log");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do case "$a" in ls-remote|fetch) echo "$*" >> "${log}"; echo "refused: no network in tests" >&2; exit 1;; esac; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const probe = networkProbe(context);
  const gitAsked = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  const env = probeEnv(probe, { PATH: `${bin}:${process.env.PATH}`, HTTPS_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" });
  const cli = join(import.meta.dirname, "../bin/mordecai.mjs");
  const run = (...argv: string[]) => spawnSync(process.execPath, [cli, "sync", "--forge", "github", ...argv], { cwd: dir, encoding: "utf8", env });

  // Without a checkout the called files are fetched, one at a time, and the first failure ends the check: that URL is the evidence.
  const asked = rawUrl(NEW_SHA, "factory-reviewer.yml");
  const unverifiable = run("--sha", NEW_SHA);
  assert.equal(unverifiable.status, 2, unverifiable.stderr);
  assert.deepEqual(probe.recorded(), [`fetch ${asked}`], "exactly one request, for the URL the message names");
  assert.equal(unverifiable.stderr, `mordecai sync: could not verify that ${NEW_SHA} accepts workflow_call (${asked}: blocked in tests: ${asked}); pass --runtime PATH, or --no-verify-pin to skip\n`);
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
  assert.deepEqual(gitAsked(), [], "a pin named with --sha is not looked up with git");

  // No pin at all: the newest release is looked up with git (refused), and nothing is fetched.
  const defaulted = run();
  assert.equal(defaulted.status, 2, defaulted.stderr);
  assert.match(defaulted.stderr, /Pin a commit: mordecai sync --sha .* --runtime PATH \(could not look up the newest Mordecai release: git ls-remote https:\/\/github\.com\/[\w.-]+\/mordecai failed: refused: no network in tests\)/);
  assert.equal(probe.recorded().length, 1, "the release lookup made no request of its own");
  assert.equal(gitAsked().length, 1);
  assert.match(gitAsked()[0], /^ls-remote --tags https:\/\/github\.com\/[\w.-]+\/mordecai$/);

  // From here on nothing may be asked of the network, by this process or by git.
  const before = { net: probe.recorded().length, git: gitAsked().length };
  const skipped = run("--sha", NEW_SHA, "--no-verify-pin");
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(existsSync(join(dir, WORKFLOW)), true);
  assert.match(skipped.stderr, /was not checked for workflow_call \(--no-verify-pin\)/);

  // The recorded pin is read from the file: checking it asks nothing (--no-verify-pin keeps this about the lookup, not the check).
  const recorded = run("--check", "--no-verify-pin");
  assert.equal(recorded.status, 0, recorded.stderr);

  const checkout = runtime(context);
  const local = scratch(context);
  writeFileSync(join(local, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  for (const argv of [["--sha", checkout.callable, "--runtime", checkout.dir], ["--upgrade", "v2.0.0", "--runtime", checkout.dir], ["--runtime", checkout.dir]]) {
    const result = spawnSync(process.execPath, [cli, "sync", "--forge", "github", "--dry-run", ...argv], { cwd: local, encoding: "utf8", env });
    assert.equal(result.status, 0, `${argv.join(" ")}: ${result.stderr}`);
  }
  assert.deepEqual(probe.recorded().length, before.net, "--runtime, --no-verify-pin and a recorded pin never touched the network");
  assert.equal(gitAsked().length, before.git, "nor did they ask git for a remote");
});

// ---- the probe itself: it records and throws, so an empty record means something ----

test("the network probe records fetch and net.connect and blocks them", (context) => {
  const probe = networkProbe(context);
  const script = `
    const net = require("node:net");
    const attempts = [];
    const swallow = (fn) => { try { fn(); } catch (error) { attempts.push(String(error.message)); } };
    fetch("https://example.invalid/x").catch((error) => attempts.push(error.cause.message)).then(() => {
      swallow(() => net.connect(9, "127.0.0.1"));
      swallow(() => net.createConnection({ port: 9, host: "127.0.0.1" }));
      swallow(() => new net.Socket().connect(9, "127.0.0.1"));
      console.log(JSON.stringify(attempts));
    });`;
  const result = spawnSync(process.execPath, ["--require", probe.preload, "-e", script], { encoding: "utf8", env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    "blocked in tests: https://example.invalid/x", "blocked in tests: net.connect", "blocked in tests: net.createConnection", "blocked in tests: Socket.connect",
  ]);
  assert.deepEqual(probe.recorded().map((line) => line.split(" ")[0]), ["fetch", "net.connect", "net.createConnection", "Socket.connect"]);
});

// ---- a --runtime checkout is the only place a pin is looked up ----

const ABSENT = "9".repeat(40);

/** The behavior under test, against any `main`: a pin whose commit the checkout lacks fails, and nothing is fetched. */
async function refusesAbsentPins(main: Main, context: Context) {
  const checkout = runtime(context);
  const expected = `mordecai sync: commit ${ABSENT} is not in --runtime ${checkout.dir}; fetch it there or pass a commit it has\n`;
  // A fetch that answers `callable` for everything: a run that reaches it was not stopped by the checkout.
  const fetched: string[] = [];
  const fetch = async (url: string) => { fetched.push(url); return callableFetch().fetch(url); };
  // The file records a commit the checkout does not have (it was pinned with --sha and no checkout).
  const recorded = scratch(context);
  const first = harness(recorded, ["pullRequestReview"], { fetch: callableFetch().fetch });
  assert.equal(await realMain(["--forge", "github", "--sha", ABSENT], first.io), 0, first.err());
  const before = readFileSync(join(recorded, WORKFLOW), "utf8");
  const filePin = harness(recorded, ["pullRequestReview"], { fetch });
  assert.equal(await main(["--forge", "github", "--runtime", checkout.dir], filePin.io), 2, filePin.err());
  assert.equal(filePin.err(), expected);
  assert.equal(readFileSync(join(recorded, WORKFLOW), "utf8"), before);
  // --check and --no-verify-pin are no way around it.
  for (const extra of [["--check"], ["--no-verify-pin"]]) {
    const run = harness(recorded, ["pullRequestReview"], { fetch });
    assert.equal(await main(["--forge", "github", "--runtime", checkout.dir, ...extra], run.io), 2, run.err());
    assert.equal(run.err(), expected);
  }
  for (const argv of [["--sha", ABSENT], ["--upgrade", "v2.0.0", "--sha", ABSENT]]) {
    const dir = scratch(context);
    const run = harness(dir, ["pullRequestReview"], { fetch });
    assert.equal(await main(["--forge", "github", ...argv, "--runtime", checkout.dir], run.io), 2, run.err());
    assert.equal(run.err(), expected);
    assert.equal(existsSync(join(dir, WORKFLOW)), false, "nothing was written");
  }
  assert.deepEqual(fetched, [], "the checkout answered; the network was never asked");
}

test("with --runtime a pin the checkout lacks fails in one line for the file pin, --sha and --upgrade --sha, and never fetches", async (context) => {
  await refusesAbsentPins(realMain, context);
});

test("mutant: a file pin that is not looked up in --runtime falls through to the network and fails the absent-pin test", async (context) => {
  const mutant = await mutantSync(context, "pin.mjs", "({ sha, tag } = existing);\n    verified(sha);", "({ sha, tag } = existing);");
  await assert.rejects(() => refusesAbsentPins(mutant, context), { name: "AssertionError" });
});

// ---- --check --sha, and the order of the pin's refusals ----

test("--check --sha X regenerates with X: a file that pins another commit is drift (exit 1 with the diff); without a pin it checks consistency only", async (context) => {
  const dir = scratch(context);
  const OTHER = "a".repeat(40);
  const fetch = callableFetch().fetch;
  const first = harness(dir, ["pullRequestReview"], { fetch });
  assert.equal(await realMain(["--forge", "github", "--sha", NEW_SHA], first.io), 0, first.err());

  const drift = harness(dir, ["pullRequestReview"], { fetch });
  assert.equal(await realMain(["--forge", "github", "--check", "--sha", OTHER], drift.io), 1, drift.err());
  assert.match(drift.out(), new RegExp(`^-.*@${NEW_SHA}$`, "m"));
  assert.match(drift.out(), new RegExp(`^\\+.*@${OTHER}$`, "m"));
  assert.match(drift.err(), /is out of date/);

  const same = harness(dir, ["pullRequestReview"], { fetch });
  assert.equal(await realMain(["--forge", "github", "--check", "--sha", NEW_SHA], same.io), 0, same.err());
  // No pin argument: only the file's own consistency is checked, whatever is newer elsewhere.
  const plain = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--check", "--no-verify-pin"], plain.io), 0, plain.err());
  assert.match(plain.out(), /is up to date/);
  assert.match(readHelp(), /^ {2}--check {19}exit 1 and print the diff when the generated file is out of date\n {28}\(exit 2, with the diff, when the file would also drop a module and --yes is absent\)\n {2}--check with --sha\/--upgrade\n {28}compare against that pin, so a file that pins another commit is drift\n {2}--check alone {13}compare against the file's own pin and factory\.yaml; the pin's workflows are fetched from\n {28}raw\.githubusercontent\.com unless you pass --runtime PATH or --no-verify-pin\n/m);
});

function readHelp(): string {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/mordecai.mjs"), "sync", "--help"], { encoding: "utf8", env: cleanEnv() });
  return result.stdout;
}

/** The behavior under test: --check --sha OLDER (a downgrade) still reports drift, it does not refuse. */
async function checkReportsDriftForOlderPin(main: Main, context: Context) {
  const checkout = runtime(context);
  const dir = scratch(context);
  const pinned = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--sha", checkout.callable, "--runtime", checkout.dir], pinned.io), 0, pinned.err());
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--check", "--sha", checkout.noDaily, "--runtime", checkout.dir], run.io), 1, run.err());
  assert.match(run.out(), new RegExp(`^\\+.*@${checkout.noDaily}`, "m"));
  assert.doesNotMatch(run.err(), /older than the current pin/);
}

test("--check --sha an older commit reports drift instead of refusing the downgrade; nothing is written", async (context) => {
  await checkReportsDriftForOlderPin(realMain, context);
});

test("mutant: --check that still runs the downgrade guard fails the older-pin drift test", async (context) => {
  const mutant = await mutantSync(context, "pin.mjs", "if (!options.allowDowngrade && !options.check) downgrade = () => refuseDowngrade({ git, runtime, existing, sha, named: `--sha", "if (!options.allowDowngrade) downgrade = () => refuseDowngrade({ git, runtime, existing, sha, named: `--sha");
  await assert.rejects(() => checkReportsDriftForOlderPin(mutant, context), { name: "AssertionError" });
});

/** The behavior under test: an --upgrade to a tag that cannot be called says so, even when it is also older than the pin. */
async function uncallableBeatsDowngrade(main: Main, context: Context) {
  const checkout = runtime(context);
  const dir = scratch(context);
  const pinned = harness(dir, ["pullRequestReview"]);
  assert.equal(await realMain(["--forge", "github", "--upgrade", "v2.0.0", "--runtime", checkout.dir], pinned.io), 0, pinned.err());
  const before = readFileSync(join(dir, WORKFLOW), "utf8");
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.0.0", "--runtime", checkout.dir], run.io), 2);
  assert.ok(run.err().includes(runtimeRefusal(checkout.label(checkout.old), "factory-reviewer.yml", checkout.dir, { sha: checkout.callable, ref: "v2.0.0" })), run.err());
  assert.doesNotMatch(run.err(), /is older than the current pin/);
  assert.equal(readFileSync(join(dir, WORKFLOW), "utf8"), before);
  // A callable but older tag still gets the downgrade refusal, after the callable check passed.
  const callableOlder = harness(dir, ["dailyReview"]);
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.1.0", "--runtime", checkout.dir], callableOlder.io), 2);
  assert.match(callableOlder.err(), /is older than the current pin/);
}

test("--upgrade to a tag that predates callable workflows says so before any downgrade check", async (context) => {
  await uncallableBeatsDowngrade(realMain, context);
});

test("mutant: a downgrade check that runs before the callable check fails the uncallable-first test", async (context) => {
  const mutant = await mutantSync(context, "pin.mjs", "  const pin = { sha, tag };\n  if (files && !checked) {", "  const pin = { sha, tag };\n  downgrade();\n  if (files && !checked) {");
  await assert.rejects(() => uncallableBeatsDowngrade(mutant, context), { name: "AssertionError" });
});

// ---- SHAs are case-insensitive; value errors are one line, flag errors print usage ----

test("an uppercase 40-hex SHA is accepted by sync and written lowercase; --from too", async (context) => {
  const upper = NEW_SHA.toUpperCase();
  const parsed = (...argv: string[]) => realParse(argv) as Record<string, any>;
  assert.equal(parsed("--sha", upper).sha, NEW_SHA);
  assert.equal(parsed("--migrate", "--from", upper).from, NEW_SHA);
  assert.equal(parsed("--migrate", "--from", "v1.2.3").from, "v1.2.3", "a tag is left alone");
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { fetch: callableFetch().fetch });
  assert.equal(await realMain(["--forge", "github", "--sha", upper], run.io), 0, run.err());
  const text = readFileSync(join(dir, WORKFLOW), "utf8");
  assert.ok(text.includes(`@${NEW_SHA}`) && !text.includes(upper), "the pin is lowercase");
});

test("sync: a bad value prints one line and no usage block; a flag-parsing error prints the usage block", async (context) => {
  const values: [string[], string][] = [
    [["--sha", "abc"], "mordecai sync: --sha must be a full 40-character commit SHA\n"],
    [["--sha", `${"g".repeat(40)}`], "mordecai sync: --sha must be a full 40-character commit SHA\n"],
    [["--upgrade", "v1 2"], "mordecai sync: --upgrade is not a valid tag: v1 2\n"],
    [["--forge", "bitbucket"], "mordecai sync: --forge must be github or gitlab\n"],
  ];
  for (const [argv, message] of values) {
    const run = harness(scratch(context), ["pullRequestReview"]);
    assert.equal(await realMain(argv, run.io), 2);
    assert.equal(run.err(), message, argv.join(" "));
  }
  for (const argv of [["--bogus"], ["--sha"], ["--apply"]]) {
    const run = harness(scratch(context), ["pullRequestReview"]);
    assert.equal(await realMain(argv, run.io), 2);
    assert.match(run.err(), /\n\nUsage: mordecai sync \[options\]\n/, argv.join(" "));
  }
});
