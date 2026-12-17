import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { main } from "../scripts/factory/sync/cli.mjs";
import { githubWorkflow } from "../scripts/factory/sync/generate.mjs";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

// The default loader reads the process environment; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const SHA = "0123456789abcdef0123456789abcdef01234567";
const WORKFLOW = ".github/workflows/mordecai.yml";
type Context = { after: (fn: () => void) => void };
type Modules = Record<string, any>;

function scratch(context: Context): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-sync-pin-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function modules(enabled: string[], dailyReview: Modules = {}): Modules {
  const on = (name: string) => enabled.includes(name);
  return {
    pullRequestReview: { enabled: on("pullRequestReview"), skills: [] },
    dailyReview: { enabled: on("dailyReview"), schedule: "17 7 * * *", timezone: "UTC", experts: ["security"], publish: "digest", ...dailyReview },
    delivery: { enabled: on("delivery"), intake: "off", merge: "manual", conflicts: "manual", requiredChecks: [], limits: {}, generatedPaths: [] },
    operations: { enabled: on("operations"), url: null, apps: [], recovery: "report" },
  };
}

function realGit(calls: string[][] = []) {
  return (args: string[], options: object = {}) => {
    calls.push(args);
    const result = spawnSync("git", args, { encoding: "utf8", env: cleanEnv(), ...options });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
}

function harness(cwd: string, enabled: string[], extra: Record<string, unknown> = {}, config: Modules = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    cwd, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    loadConfig: () => ({ modules: modules(enabled), ...config }),
    packageTag: () => "v1.6.0",
    git: () => ({ status: 1, stdout: "", stderr: "no network in tests" }),
    ...extra,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

/** A Mordecai checkout: c0 (v1.2.0, v1.9.0, v1.10.0), c1 (v1.5.0), c2 (v1.6.0), c3 (no tag). */
function runtimeCheckout(context: Context) {
  const dir = scratch(context);
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet");
  const commit = (name: string, ...tags: string[]) => {
    writeFileSync(join(dir, "f"), name);
    git("add", ".");
    git("commit", "--quiet", "-m", name);
    for (const tag of tags) git("tag", tag);
    return git("rev-parse", "HEAD");
  };
  return {
    dir,
    c0: commit("c0", "v1.2.0", "v1.9.0", "v1.10.0"),
    c1: commit("c1", "v1.5.0"),
    c2: commit("c2", "v1.6.0"),
    c3: commit("c3"),
  };
}

const written = (dir: string) => readFileSync(join(dir, WORKFLOW), "utf8");
const pinLine = (text: string) => text.split("\n").find((line) => line.includes("/.github/workflows/factory-reviewer.yml@"))!;

// ---- G4: a pin comment names a tag that points at the commit ----

test("--sha without --runtime pins the commit, names no tag, and says it was not verified", async (context) => {
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], run.io), 0);
  assert.equal(written(dir), githubWorkflow(modules(["pullRequestReview"]), { sha: SHA }));
  assert.ok(pinLine(written(dir)).endsWith(`@${SHA}`), pinLine(written(dir)));
  assert.equal(run.err(), `note: --sha ${SHA} was not verified locally; pass --runtime PATH to check it\n`);
});

test("--sha with --runtime names the highest semver tag at that commit and refuses a commit the checkout lacks", async (context) => {
  const runtime = runtimeCheckout(context);
  const calls: string[][] = [];
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: realGit(calls) });
  assert.equal(await main(["--forge", "github", "--sha", runtime.c0, "--runtime", runtime.dir], run.io), 0, run.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c0} # v1.10.0`), pinLine(written(dir)));
  assert.equal(run.err(), "", "a verified commit needs no note");

  const untagged = harness(dir, ["pullRequestReview"], { git: realGit(calls) });
  assert.equal(await main(["--forge", "github", "--sha", runtime.c3, "--runtime", runtime.dir], untagged.io), 0, untagged.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c3}`), "an untagged commit gets no comment");

  const missing = harness(dir, ["pullRequestReview"], { git: realGit(calls) });
  assert.equal(await main(["--forge", "github", "--sha", SHA, "--runtime", runtime.dir], missing.io), 2);
  assert.equal(missing.err(), `mordecai sync: --sha ${SHA} is not a commit in --runtime ${runtime.dir}\n`);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c3}`), "the refused run wrote nothing");
  assert.ok(!calls.some((args) => args[0] === "ls-remote"));
});

test("a recorded tag is kept only while its commit is; --upgrade TAG always names TAG", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const git = realGit();

  // v1.6.0 also points at c2, but the caller asked for v1.5.0's commit by name.
  const upgrade = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0", "--runtime", runtime.dir], upgrade.io), 0, upgrade.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c1} # v1.5.0`), pinLine(written(dir)));

  // A plain run reads the pin from the file and has no reason to change it.
  const plain = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github"], plain.io), 0);
  assert.match(plain.out(), /is up to date/);

  // A different commit must not inherit the old tag. Without a checkout there is no comment...
  const moved = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--sha", runtime.c2], moved.io), 0);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2}`), pinLine(written(dir)));
  // ...and with one it names a tag of that commit.
  const named = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--sha", runtime.c2, "--runtime", runtime.dir], named.io), 0);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));

  // With a checkout the comment is looked up again, so a stale one is corrected.
  writeFileSync(join(dir, WORKFLOW), written(dir).replace("# v1.6.0", "# v0.9.0"));
  const corrected = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--runtime", runtime.dir], corrected.io), 0, corrected.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));
});

// ---- G5: a sync that drops a module says so ----

test("a module the file enables but factory.yaml no longer does is warned about, and removing it needs --yes", async (context) => {
  const dir = scratch(context);
  const both = harness(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], both.io), 0);
  const before = written(dir);
  const warning = `warning: dailyReview is enabled in ${WORKFLOW} but not in factory.yaml; this sync removes it\n`;

  const refused = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github"], refused.io), 2);
  assert.ok(refused.err().startsWith(warning), refused.err());
  assert.match(refused.err(), /--yes/);
  assert.doesNotMatch(refused.err(), /Usage:/);
  assert.equal(written(dir), before, "nothing was written");

  const dry = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--dry-run"], dry.io), 0);
  assert.equal(dry.err(), warning);
  const check = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--check"], check.io), 1);
  assert.equal(check.err().split("\n")[0] + "\n", warning);
  assert.equal(written(dir), before);

  const allowed = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--yes"], allowed.io), 0);
  assert.equal(allowed.err(), warning);
  assert.match(written(dir), /^# Modules: pullRequestReview$/m);

  // Enabling more is not a removal.
  const grown = harness(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await main(["--forge", "github"], grown.io), 0);
  assert.doesNotMatch(grown.err(), /warning/);
});

// ---- G8: custom experts are validated, not run ----

test("sync warns that a custom expert in dailyReview.experts is validated but not run", async (context) => {
  const dir = scratch(context);
  mkdirSync(join(dir, ".github/mordecai"), { recursive: true });
  writeFileSync(join(dir, ".github/mordecai/architecture.md"), "# architecture\n");
  const customExperts = { architecture: { instructions: ".github/mordecai/architecture.md", tools: [] } };
  const withCustom = harness(dir, ["dailyReview"], {
    loadConfig: () => ({ modules: modules(["dailyReview"], { experts: ["security", "architecture"] }), customExperts }),
  });
  assert.equal(await main(["--forge", "github", "--sha", SHA], withCustom.io), 0);
  assert.match(withCustom.err(), /^warning: dailyReview\.experts: architecture is a custom expert; custom experts are validated but not run in this release$/m);

  // Defined but not selected, or only built-ins selected: nothing to say.
  const unused = harness(dir, ["dailyReview"], { loadConfig: () => ({ modules: modules(["dailyReview"]), customExperts }) });
  assert.equal(await main(["--forge", "github"], unused.io), 0);
  assert.doesNotMatch(unused.err(), /custom expert/);
});

// ---- G10, G11, G18: --migrate ----

test("--migrate prints what the caller pins and where the copies came from, and says when applying upgrades", async (context) => {
  const runtime = runtimeCheckout(context);
  const calls: string[][] = [];
  const git = realGit(calls);
  const dir = scratch(context);
  const plan = async (...argv: string[]) => {
    const run = harness(dir, ["pullRequestReview"], { git });
    assert.equal(await main(["--migrate", "--forge", "github", "--runtime", runtime.dir, ...argv], run.io), 0, run.err());
    return run.out();
  };

  const upgrade = await plan("--from", "v1.5.0", "--sha", runtime.c2);
  assert.match(upgrade, new RegExp(`^Migration plan \\(nothing is committed\\):\\nCaller pins ${runtime.c2} \\(v1\\.6\\.0\\); copies were taken from v1\\.5\\.0\\nApplying this also upgrades from v1\\.5\\.0 to v1\\.6\\.0\\.\\n\\n`));

  const byCommit = await plan("--from", runtime.c1, "--sha", runtime.c2);
  assert.match(byCommit, new RegExp(`copies were taken from ${runtime.c1}\\nApplying this also upgrades from v1\\.5\\.0 to v1\\.6\\.0\\.\\n`));

  const same = await plan("--from", "v1.6.0", "--sha", runtime.c2);
  assert.match(same, /Caller pins [0-9a-f]{40} \(v1\.6\.0\); copies were taken from v1\.6\.0\n\n/);
  assert.doesNotMatch(same, /upgrades from/);

  const untagged = await plan("--sha", runtime.c3);
  assert.match(untagged, new RegExp(`Caller pins ${runtime.c3} \\(untagged\\); copies were taken from ${runtime.c3}\\n\\n`));
  assert.deepEqual(calls.filter((args) => args[0] === "ls-remote"), [], "--from TAG --runtime PATH resolves the tag in the checkout, never on the network");
});

test("--migrate --from TAG without the tag anywhere names --runtime in the error; --sha says how to stay offline", async (context) => {
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: () => ({ status: 0, stdout: "", stderr: "" }) });
  assert.equal(await main(["--migrate", "--forge", "github", "--sha", SHA, "--from", "v9.9.9"], run.io), 2);
  assert.match(run.err(), /tag v9\.9\.9 was not found in Cabeda\/mordecai; pass --runtime PATH .*--from SHA/);

  const help = harness(dir, ["pullRequestReview"]);
  assert.equal(await main(["--help"], help.io), 0);
  assert.match(help.out(), /^ {2}--sha SHA {17}pin this commit \(no tag lookup; with --migrate also pass --runtime to stay offline\)$/m);
});

// ---- G13, G16: the real loader, in the directory sync was given ----

test("with the real loader, sync reads the factory.yaml in io.cwd and nowhere else", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), 'version: 1\nmodules:\n  dailyReview:\n    schedule: "5 4 * * 2"\n');
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["--forge", "github", "--sha", SHA], {
    cwd: dir, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    git: () => ({ status: 1, stdout: "", stderr: "" }),
  });
  assert.equal(code, 0, err.join(""));
  const text = written(dir);
  // The process cwd holds Mordecai's own factory.yaml (a different module set); it must not be what was read.
  assert.match(text, /^# Modules: dailyReview$/m);
  assert.match(text, /- cron: "5 4 \* \* 2"/);
});

test("a configuration sync cannot read is reported with the file it tried", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 7\n");
  const err: string[] = [];
  const code = await main(["--forge", "github", "--sha", SHA], { cwd: dir, stdout: () => {}, stderr: (text: string) => err.push(text), git: () => ({ status: 1, stdout: "", stderr: "" }) });
  assert.equal(code, 2);
  assert.equal(err.join(""), `mordecai sync: Cannot read ${join(dir, "factory.yaml")}: Unsupported factory config version: 7 (this release reads version: 1, or no version for the legacy shape)\n`);
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
});

// ---- G18: the generator keeps the action clause when a job listens to fewer actions than the union ----

test("a job that listens to a strict subset of an event's actions keeps its github.event.action clause", () => {
  const routing = (text: string) => text.match(/^  pull-request-review:\n    if: >-\n((?:      .*\n)+)/m)![1];
  const alone = routing(githubWorkflow(modules(["pullRequestReview"]), { sha: SHA }));
  assert.equal(alone, [
    "      github.event_name == 'pull_request_target' ||",
    "      github.event.schedule == '*/30 * * * *' ||",
    "      (github.event_name == 'workflow_dispatch' && inputs.job == 'pull-request-review')",
    "",
  ].join("\n"), "the union is the job's own actions: no clause");

  // Delivery adds `labeled` to pull_request_target, so review's actions are now a strict subset.
  const widened = routing(githubWorkflow(modules(["pullRequestReview", "delivery"]), { sha: SHA }));
  assert.equal(widened, [
    "      (github.event_name == 'pull_request_target' && (github.event.action == 'opened' || github.event.action == 'synchronize' || github.event.action == 'reopened' || github.event.action == 'ready_for_review')) ||",
    "      github.event.schedule == '*/30 * * * *' ||",
    "      (github.event_name == 'workflow_dispatch' && inputs.job == 'pull-request-review')",
    "",
  ].join("\n"));
});
