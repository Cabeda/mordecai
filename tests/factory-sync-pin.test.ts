import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { main, parseArgs } from "../scripts/factory/sync/cli.mjs";
import { githubWorkflow } from "../scripts/factory/sync/generate.mjs";
import { listReleases } from "../scripts/factory/sync/release.mjs";
import { callableFetch, noFetch, rawUrl, writeCallableWorkflows } from "./fixtures/callable.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

// The default loader reads the process environment; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const SHA = "0123456789abcdef0123456789abcdef01234567";
const WORKFLOW = ".github/workflows/mordecai.yml";
type Context = { after: (fn: () => void) => void };
type Modules = Record<string, any>;

// The test that is running (a file's tests run one at a time): a harness given no fetch must not use the network,
// and fails the test afterwards if it did, even when the code under test swallowed the error.
let running: Context | undefined;

function scratch(context: Context): string {
  running = context;
  const dir = mkdtempSync(join(tmpdir(), "mordecai-sync-pin-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function modules(enabled: string[], scheduledReview: Modules = {}): Modules {
  const on = (name: string) => enabled.includes(name);
  return {
    review: { enabled: on("review"), skills: [] },
    scheduledReview: { enabled: on("scheduledReview"), schedule: "17 7 * * *", timezone: "UTC", experts: ["security"], publish: "digest", ...scheduledReview },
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
    git: () => ({ status: 1, stdout: "", stderr: "no network in tests" }),
    // No network unless the test asks for it: a --runtime checkout answers, and a test that fetches passes its own fetch.
    fetch: noFetch(running),
    ...extra,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

/** A harness for a test that pins a commit without --runtime: raw.githubusercontent.com answers (every pin accepts workflow_call). */
const harnessNet = (cwd: string, enabled: string[], extra: Record<string, unknown> = {}, config: Modules = {}) =>
  harness(cwd, enabled, { fetch: callableFetch().fetch, ...extra }, config);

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
    writeCallableWorkflows(dir);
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

test("--sha without --runtime pins the commit, names no tag, and says in one line that raw.githubusercontent.com verified it", async (context) => {
  const dir = scratch(context);
  const { fetch, urls } = callableFetch();
  const run = harness(dir, ["review"], { fetch });
  assert.equal(await main(["--forge", "github", "--sha", SHA], run.io), 0);
  assert.equal(written(dir), githubWorkflow(modules(["review"]), { sha: SHA }));
  assert.ok(pinLine(written(dir)).endsWith(`@${SHA}`), pinLine(written(dir)));
  assert.equal(run.err(), `verified ${SHA} accepts workflow_call (raw.githubusercontent.com)\n`);
  assert.deepEqual(urls, [rawUrl(SHA, "factory-reviewer.yml")], "the commit was really looked up");

  // The only way out of the check is --no-verify-pin, and then nothing claims it was verified.
  const skipped = harness(scratch(context), ["review"], { fetch: noFetch(context) });
  assert.equal(await main(["--forge", "github", "--sha", SHA, "--no-verify-pin"], skipped.io), 0);
  assert.equal(skipped.err(), `note: ${SHA} was not checked for workflow_call (--no-verify-pin)\n`);
});

test("--sha with --runtime names the highest semver tag at that commit and refuses a commit the checkout lacks", async (context) => {
  const runtime = runtimeCheckout(context);
  const calls: string[][] = [];
  const dir = scratch(context);
  const run = harness(dir, ["review"], { git: realGit(calls) });
  assert.equal(await main(["--forge", "github", "--sha", runtime.c0, "--runtime", runtime.dir], run.io), 0, run.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c0} # v1.10.0`), pinLine(written(dir)));
  assert.equal(run.err(), "", "a verified commit needs no note");

  const untagged = harness(dir, ["review"], { git: realGit(calls) });
  assert.equal(await main(["--forge", "github", "--sha", runtime.c3, "--runtime", runtime.dir], untagged.io), 0, untagged.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c3}`), "an untagged commit gets no comment");

  const missing = harness(dir, ["review"], { git: realGit(calls) });
  assert.equal(await main(["--forge", "github", "--sha", SHA, "--runtime", runtime.dir], missing.io), 2);
  assert.equal(missing.err(), `mordecai sync: commit ${SHA} is not in --runtime ${runtime.dir}; fetch it there or pass a commit it has\n`);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c3}`), "the refused run wrote nothing");
  assert.ok(!calls.some((args) => args[0] === "ls-remote"));
});

test("a recorded tag is kept only while its commit is; --upgrade TAG always names TAG", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const git = realGit();

  // v1.6.0 also points at c2, but the caller asked for v1.5.0's commit by name.
  const upgrade = harnessNet(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0", "--runtime", runtime.dir], upgrade.io), 0, upgrade.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c1} # v1.5.0`), pinLine(written(dir)));

  // A plain run reads the pin from the file and has no reason to change it.
  const plain = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github"], plain.io), 0);
  assert.match(plain.out(), /is up to date/);

  // A different commit must not inherit the old tag. Without a checkout there is no comment...
  const moved = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github", "--sha", runtime.c2], moved.io), 0);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2}`), pinLine(written(dir)));
  // ...and with one it names a tag of that commit.
  const named = harnessNet(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--sha", runtime.c2, "--runtime", runtime.dir], named.io), 0);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));

  // With a checkout the comment is looked up again, so a stale one is corrected.
  writeFileSync(join(dir, WORKFLOW), written(dir).replace("# v1.6.0", "# v0.9.0"));
  const corrected = harnessNet(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--runtime", runtime.dir], corrected.io), 0, corrected.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));
});

// ---- G5: a sync that drops a module says so ----

test("a module the file enables but factory.yaml no longer does is warned about, and removing it needs --yes", async (context) => {
  const dir = scratch(context);
  const both = harnessNet(dir, ["review", "scheduledReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], both.io), 0);
  const before = written(dir);
  const warning = `warning: scheduledReview is enabled in ${WORKFLOW} but not in factory.yaml; this sync removes it\n`;
  const note = "";

  const refused = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github"], refused.io), 2);
  assert.ok(refused.err().startsWith(note + warning), refused.err());
  assert.match(refused.err(), /--yes/);
  assert.doesNotMatch(refused.err(), /Usage:/);
  assert.equal(written(dir), before, "nothing was written");

  // K10: a preview and a check say the same, and refuse the same way, as the write they stand for. They still show the diff.
  const refusal = "mordecai sync: nothing was written. Pass --yes to remove scheduledReview, or enable it in factory.yaml.\n";
  for (const flag of ["--dry-run", "--check"]) {
    // With --yes they run as before.
    const allowedPreview = harnessNet(dir, ["review"]);
    assert.equal(await main(["--forge", "github", flag, "--yes"], allowedPreview.io), flag === "--check" ? 1 : 0, flag);
    assert.equal(allowedPreview.err().startsWith(note + warning), true, allowedPreview.err());
    assert.equal(written(dir), before, `${flag} --yes still writes nothing`);

    const preview = harnessNet(dir, ["review"]);
    assert.equal(await main(["--forge", "github", flag], preview.io), 2, flag);
    assert.equal(preview.err(), note + warning + refusal, flag);
    assert.match(preview.out(), /^--- a\/\.github\/workflows\/mordecai\.yml\n\+\+\+ b\/\.github\/workflows\/mordecai\.yml\n/, `${flag} shows the diff the refusal is about`);
    assert.match(preview.out(), /^-# Modules: review, scheduledReview\n\+# Modules: review$/m);
    assert.ok(allowedPreview.out().endsWith(preview.out()), `${flag}: the same diff the allowed run prints`);
    assert.equal(written(dir), before);
  }

  const allowed = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github", "--yes"], allowed.io), 0);
  assert.equal(allowed.err(), note + warning);
  assert.match(written(dir), /^# Modules: review$/m);

  // Enabling more is not a removal.
  const grown = harnessNet(dir, ["review", "scheduledReview"]);
  assert.equal(await main(["--forge", "github"], grown.io), 0);
  assert.doesNotMatch(grown.err(), /warning/);
});

// ---- G8: custom experts are accepted, not run ----

test("sync warns that a custom expert in scheduledReview.experts is accepted but not run", async (context) => {
  const dir = scratch(context);
  const withCustom = harnessNet(dir, ["scheduledReview"], {
    loadConfig: () => ({
      modules: modules(["scheduledReview"], { experts: ["security", "api-review"] }),
      sources: { "modules.scheduledReview.experts": "file" },
    }),
  });
  assert.equal(await main(["--forge", "github", "--sha", SHA], withCustom.io), 0);
  assert.match(withCustom.err(), /^warning: scheduledReview\.experts: api-review is not a built-in expert; custom experts \(\.mordecai\/experts\/api-review\.md\) are accepted but not yet active \(#159\)$/m);

  // Only built-ins selected (or the release default): nothing to say.
  const built = harnessNet(dir, ["scheduledReview"], {
    loadConfig: () => ({ modules: modules(["scheduledReview"]), sources: { "modules.scheduledReview.experts": "default" } }),
  });
  assert.equal(await main(["--forge", "github"], built.io), 0);
  assert.doesNotMatch(built.err(), /custom expert/);
});

// ---- G13, G16: the real loader, in the directory sync was given ----

test("with the real loader, sync reads the factory.yaml in io.cwd and nowhere else", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), 'version: 1\nmodules:\n  scheduledReview:\n    schedule: "5 4 * * 2"\n');
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["--forge", "github", "--sha", SHA], {
    cwd: dir, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch,
  });
  assert.equal(code, 0, err.join(""));
  const text = written(dir);
  // The process cwd holds Mordecai's own factory.yaml (a different module set); it must not be what was read.
  assert.match(text, /^# Modules: scheduledReview$/m);
  assert.match(text, /- cron: "5 4 \* \* 2"/);
});

test("a configuration sync cannot read is reported with the file it tried", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 7\n");
  const err: string[] = [];
  const code = await main(["--forge", "github", "--sha", SHA], { cwd: dir, stdout: () => {}, stderr: (text: string) => err.push(text), git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch });
  assert.equal(code, 2);
  assert.equal(err.join(""), `mordecai sync: ${join(dir, "factory.yaml")}: Unsupported factory config version: 7 (this release reads version: 1)\n`);
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
});

// ---- G18: the generator keeps the action clause when a job listens to fewer actions than the union ----

test("a job that listens to a strict subset of an event's actions keeps its github.event.action clause", () => {
  const routing = (text: string) => text.match(/^  pull-request-review:\n    if: >-\n((?:      .*\n)+)/m)![1];
  const alone = routing(githubWorkflow(modules(["review"]), { sha: SHA }));
  assert.equal(alone, [
    "      github.event_name == 'pull_request_target' ||",
    "      github.event.schedule == '*/30 * * * *' ||",
    "      (github.event_name == 'workflow_dispatch' && inputs.job == 'pull-request-review')",
    "",
  ].join("\n"), "the union is the job's own actions: no clause");

  // Delivery adds `labeled` to pull_request_target, so review's actions are now a strict subset.
  const widened = routing(githubWorkflow(modules(["review", "delivery"]), { sha: SHA }));
  assert.equal(widened, [
    "      (github.event_name == 'pull_request_target' && (github.event.action == 'opened' || github.event.action == 'synchronize' || github.event.action == 'reopened' || github.event.action == 'ready_for_review')) ||",
    "      github.event.schedule == '*/30 * * * *' ||",
    "      (github.event_name == 'workflow_dispatch' && inputs.job == 'pull-request-review')",
    "",
  ].join("\n"));
});

// ---- H1: the newest release comes from the --runtime checkout's tags before the network ----

test("the default pin is the highest vX.Y.Z tag in --runtime; a checkout without release tags falls back to the remote", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const calls: string[][] = [];
  const local = harness(dir, ["review"], { git: realGit(calls) });
  assert.equal(await main(["--forge", "github", "--runtime", runtime.dir], local.io), 0, local.err());
  // v1.10.0 (c0) beats v1.9.0 and v1.6.0 (c2) numerically, even though c2 is the newer commit.
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c0} # v1.10.0`), pinLine(written(dir)));
  assert.equal(local.err(), "pinning v1.10.0 (newest release)\n");
  assert.deepEqual(calls.filter((args) => args[0] === "ls-remote"), [], "no network when the checkout has release tags");

  // A checkout with no vX.Y.Z tag has no answer: the remote decides.
  const bare = scratch(context);
  const bareGit = (...args: string[]) => {
    const result = spawnSync("git", ["-C", bare, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  bareGit("init", "--quiet");
  writeCallableWorkflows(bare);
  bareGit("add", ".");
  bareGit("commit", "--quiet", "-m", "untagged");
  const bareSha = bareGit("rev-parse", "HEAD");
  const fresh = scratch(context);
  const remote = harness(fresh, ["review"], {
    git: (args: string[], options: object = {}) =>
      args[0] === "ls-remote" ? { status: 0, stdout: `${bareSha}\trefs/tags/v1.22.0\n`, stderr: "" } : realGit()(args, options),
  });
  assert.equal(await main(["--forge", "github", "--runtime", bare], remote.io), 0, remote.err());
  assert.ok(pinLine(written(fresh)).endsWith(`@${bareSha} # v1.22.0`), pinLine(written(fresh)));
});

// ---- H8: delivery listens for a CI workflow name sync has to guess ----

test("sync says it assumed the CI workflow name, until one is given or recorded", async (context) => {
  const dir = scratch(context);
  const warning = `warning: assuming your CI workflow is named "CI"; pass --ci-workflow NAME if it differs (delivery's heartbeat listens for it)\n`;

  const first = harnessNet(dir, ["delivery"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], first.io), 0);
  assert.ok(first.err().includes(warning), first.err());

  // The default is now stored in the file's `# options:` header: nothing left to assume.
  const second = harnessNet(dir, ["delivery"]);
  assert.equal(await main(["--forge", "github"], second.io), 0);
  assert.doesNotMatch(second.err(), /assuming your CI workflow/);

  const named = scratch(context);
  const given = harnessNet(named, ["delivery"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA, "--ci-workflow", "Build"], given.io), 0);
  assert.doesNotMatch(given.err(), /assuming your CI workflow/);

  // Not delivery: nothing listens for a CI workflow.
  const review = harnessNet(scratch(context), ["review"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], review.io), 0);
  assert.doesNotMatch(review.err(), /assuming your CI workflow/);

  // The warning also shows under --check and --dry-run, which write nothing.
  const drift = harnessNet(scratch(context), ["delivery"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA, "--dry-run"], drift.io), 0);
  assert.ok(drift.err().includes(warning), drift.err());
});

// ---- H10: --upgrade never moves the pin back by accident ----

test("--upgrade to a release older than the current pin is refused without --allow-downgrade", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const git = realGit();
  const pinned = harness(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--runtime", runtime.dir], pinned.io), 0, pinned.err());
  const before = written(dir);

  const refused = harness(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0", "--runtime", runtime.dir], refused.io), 2);
  assert.equal(refused.err(), `mordecai sync: --upgrade v1.5.0 (${runtime.c1}) is older than the current pin ${runtime.c2} (v1.6.0); pass --allow-downgrade to move back\n`);
  assert.equal(written(dir), before, "nothing was written");

  // The same release, and a newer one, are not downgrades.
  const same = harness(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--runtime", runtime.dir], same.io), 0, same.err());
  assert.equal(spawnSync("git", ["-C", runtime.dir, "tag", "v1.11.0", runtime.c3], { env: cleanEnv() }).status, 0);
  const forward = harness(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.11.0", "--runtime", runtime.dir], forward.io), 0, forward.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c3} # v1.11.0`), pinLine(written(dir)));

  // Going back on purpose.
  const allowed = harness(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0", "--allow-downgrade", "--runtime", runtime.dir], allowed.io), 0, allowed.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c1} # v1.5.0`), pinLine(written(dir)));
  assert.throws(() => parseArgs(["--allow-downgrade"]), { message: "--allow-downgrade only applies with --upgrade or --sha" });
});

test("without --runtime the downgrade check is skipped, with a note saying so", async (context) => {
  const dir = scratch(context);
  const first = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], first.io), 0);
  const older = "f".repeat(40);
  const run = harnessNet(dir, ["review"], {
    git: (args: string[]) => (args[0] === "ls-remote" && args[2] === "refs/tags/v1.5.0^{}" ? { status: 0, stdout: `${older}\trefs/tags/v1.5.0^{}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "" }),
  });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0"], run.io), 0, run.err());
  assert.equal(run.err(), `note: could not check whether --upgrade v1.5.0 (${older}) is older than the current pin (no --runtime checkout); pass --runtime PATH to check it\n`);
});

// ---- H15: pins that must not be taken on trust ----

test("--upgrade TAG --sha SHA --runtime refuses a commit the checkout lacks and writes nothing", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const run = harness(dir, ["review"], { git: realGit() });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--sha", SHA, "--runtime", runtime.dir], run.io), 2);
  assert.equal(run.err(), `mordecai sync: commit ${SHA} is not in --runtime ${runtime.dir}; fetch it there or pass a commit it has\n`);
  assert.equal(existsSync(join(dir, WORKFLOW)), false, "nothing was written");
});

test("when two tags point at the pinned commit the one that was resolved is the comment, not the highest", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const git = realGit();
  // v1.9.0 and v1.10.0 both point at c0; the caller asked for v1.9.0.
  const first = harness(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.9.0", "--runtime", runtime.dir], first.io), 0, first.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c0} # v1.9.0`), pinLine(written(dir)));
  // The next run looks the tag up again (it has --runtime) and keeps the recorded one.
  const again = harness(dir, ["review"], { git });
  assert.equal(await main(["--check", "--forge", "github", "--runtime", runtime.dir], again.io), 0, again.out());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c0} # v1.9.0`), pinLine(written(dir)));
});

// ---- H4: a write is one line; the diff is for --dry-run and --check ----

test("sync prints one line when it writes, and the full diff only under --dry-run and --check", async (context) => {
  const dir = scratch(context);
  const created = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], created.io), 0);
  const lines = written(dir).split("\n").length - 1;
  assert.equal(created.out(), `${WORKFLOW.replace(/^/, "wrote ")} (new file, ${lines} lines)\n`);

  const grown = harnessNet(dir, ["review", "scheduledReview"]);
  assert.equal(await main(["--forge", "github"], grown.io), 0);
  assert.match(grown.out(), /^updated \.github\/workflows\/mordecai\.yml \(\+\d+ -\d+ lines\)\n$/);
  assert.doesNotMatch(grown.out(), /^[-+@]/m, "no diff in write mode");

  const unchanged = harnessNet(dir, ["review", "scheduledReview"]);
  assert.equal(await main(["--forge", "github"], unchanged.io), 0);
  assert.equal(unchanged.out(), `${WORKFLOW} is up to date.\n`);

  const shrunk = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github", "--dry-run", "--yes"], shrunk.io), 0);
  assert.match(shrunk.out(), /^--- a\/\.github\/workflows\/mordecai\.yml$/m);
  const check = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github", "--check", "--yes"], check.io), 1);
  assert.match(check.out(), /^\+\+\+ b\/\.github\/workflows\/mordecai\.yml$/m);
});

// ---- K16: the summary counts are exact ----

test("the write summary counts the added and the removed lines exactly", async (context) => {
  const dir = scratch(context);
  const first = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], first.io), 0);
  const generated = written(dir);
  const lines = generated.split("\n").slice(0, -1);

  // The file on disk lacks its last three lines: writing it back adds three and removes none.
  writeFileSync(join(dir, WORKFLOW), `${lines.slice(0, -3).join("\n")}\n`);
  const added = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github"], added.io), 0, added.err());
  assert.equal(added.out(), `updated ${WORKFLOW} (+3 -0 lines)\n`);
  assert.equal(written(dir), generated);

  // The file on disk has two lines too many: writing it back removes two and adds none.
  writeFileSync(join(dir, WORKFLOW), `${lines.join("\n")}\n# stray one\n# stray two\n`);
  const removed = harnessNet(dir, ["review"]);
  assert.equal(await main(["--forge", "github"], removed.io), 0, removed.err());
  assert.equal(removed.out(), `updated ${WORKFLOW} (+0 -2 lines)\n`);
  assert.equal(written(dir), generated);
});

test("an unknown flag is a parser error that never looks anything up", async (context) => {
  const message = "unknown option --migrate";
  assert.throws(() => parseArgs(["--migrate"]), { message: "unknown option --migrate" });
  // Through main: exit 2, the message and the usage block, and no config load, git call or fetch.
  const calls: string[] = [];
  const dir = scratch(context);
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["--migrate"], {
    cwd: dir, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    loadConfig: () => { calls.push("loadConfig"); return { modules: modules(["review"]) }; },
    git: () => { calls.push("git"); return { status: 1, stdout: "", stderr: "" }; },
    fetch: async () => { calls.push("fetch"); throw new Error("no network"); },
  });
  assert.equal(code, 2);
  assert.equal(err.join("").split("\n")[0], `mordecai sync: ${message}`);
  assert.match(err.join(""), /Usage: mordecai sync/);
  assert.deepEqual(calls, [], "nothing was looked up");
});

// ---- a git hook runs with GIT_DIR set; sync's own git calls must name their repository themselves ----

test("the real CLI resolves tags and reads --runtime files even when GIT_DIR points elsewhere", (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  review: {}\n");
  const bin = join(import.meta.dirname, "../bin/mordecai.mjs");
  const run = (...argv: string[]) => spawnSync(process.execPath, [bin, "sync", "--forge", "github", ...argv], {
    cwd: dir, encoding: "utf8", env: cleanEnv({ GIT_DIR: join(dir, "not-a-repository"), GIT_WORK_TREE: dir }),
  });
  const upgraded = run("--upgrade", "v1.6.0", "--runtime", runtime.dir);
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));
  // A caller that was edited by hand is repaired by the same run.
  writeFileSync(join(dir, WORKFLOW), `${written(dir)}# edited\n`);
  const repaired = run("--upgrade", "v1.6.0", "--runtime", runtime.dir);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /^updated \.github\/workflows\/mordecai\.yml /m);
});

test("the newest release is the highest by major, then minor, then patch, from a checkout and from the remote", (context) => {
  const tags = ["v1.22.0", "v2.0.0", "v1.9.0", "v1.9.10", "v1.9.9", "v0.99.99", "latest", "v1.22.0-rc1"];
  const sha = (tag: string) => (tags.indexOf(tag) + 1).toString(16).padStart(40, "0");
  const remote = (args: string[]) => args[0] === "ls-remote"
    ? { status: 0, stdout: tags.map((tag) => `${sha(tag)}\trefs/tags/${tag}\n`).join(""), stderr: "" }
    : { status: 1, stdout: "", stderr: "" };
  const expected = ["v2.0.0", "v1.22.0", "v1.9.10", "v1.9.9", "v1.9.0", "v0.99.99"];
  assert.deepEqual(listReleases({ git: remote }).map((release: { tag: string }) => release.tag), expected);

  const checkout = (args: string[]) => {
    if (args[2] === "tag") return { status: 0, stdout: `${tags.join("\n")}\n`, stderr: "" };
    if (args[2] === "rev-parse") return { status: 0, stdout: `${sha(args[4].replace(/^refs\/tags\//, "").replace(/\^\{commit\}$/, ""))}\n`, stderr: "" };
    return { status: 1, stdout: "", stderr: "" };
  };
  assert.deepEqual(listReleases({ git: checkout, runtime: "/x" }).map((release: { tag: string }) => release.tag), expected);
  void context;
});

test("sync with no pin chooses the newest release across majors", async (context) => {
  const dir = scratch(context);
  const tags = { "v1.22.0": "1".repeat(40), "v2.0.0": "2".repeat(40), "v1.9.0": "3".repeat(40) };
  const git = (args: string[]) => args[0] === "ls-remote" && args[1] === "--tags"
    ? { status: 0, stdout: Object.entries(tags).map(([tag, sha]) => `${sha}\trefs/tags/${tag}\n`).join(""), stderr: "" }
    : { status: 1, stdout: "", stderr: "offline" };
  const run = harnessNet(dir, ["review"], { git });
  assert.equal(await main(["--forge", "github"], run.io), 0, run.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${tags["v2.0.0"]} # v2.0.0`), pinLine(written(dir)));
});

// ---- P11: --runtime-ref is another name for --upgrade ----

test("sync --runtime-ref TAG is --upgrade TAG: same pin, same checks, same errors, and the help says so", async (context) => {
  assert.equal(parseArgs(["--runtime-ref", "v1.6.0"]).upgrade, "v1.6.0");
  assert.equal(parseArgs(["--runtime-ref=v1.6.0"]).upgrade, "v1.6.0");
  assert.equal(parseArgs(["--upgrade", "v1.6.0", "--runtime-ref", "v1.6.0"]).upgrade, "v1.6.0", "naming it twice, the same way, is fine");
  assert.throws(() => parseArgs(["--upgrade", "v1.5.0", "--runtime-ref", "v1.6.0"]), /--runtime-ref is another name for --upgrade; pass one tag/);
  assert.throws(() => parseArgs(["--runtime-ref", "v1.6.0", "--upgrade", "v1.5.0"]), /--runtime-ref is another name for --upgrade; pass one tag/);
  assert.throws(() => parseArgs(["--runtime-ref"]), /--runtime-ref needs a value/);
  assert.throws(() => parseArgs(["--runtime-ref", "not a tag"]), /--upgrade is not a valid tag: not a tag/);

  const runtime = runtimeCheckout(context);
  const git = realGit();
  const alias = scratch(context);
  const named = harnessNet(alias, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--runtime-ref", "v1.6.0", "--runtime", runtime.dir], named.io), 0, named.err());
  const upgrade = scratch(context);
  const same = harnessNet(upgrade, ["review"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--runtime", runtime.dir], same.io), 0, same.err());
  assert.ok(pinLine(written(alias)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(alias)));
  assert.equal(written(alias), written(upgrade));

  const help = harnessNet(alias, ["review"]);
  assert.equal(await main(["--help"], help.io), 0);
  assert.match(help.out(), /^ {2}--runtime-ref TAG {9}the same as --upgrade TAG/m);
});
