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
  const run = harness(dir, ["pullRequestReview"], { fetch });
  assert.equal(await main(["--forge", "github", "--sha", SHA], run.io), 0);
  assert.equal(written(dir), githubWorkflow(modules(["pullRequestReview"]), { sha: SHA }));
  assert.ok(pinLine(written(dir)).endsWith(`@${SHA}`), pinLine(written(dir)));
  assert.equal(run.err(), `verified ${SHA} accepts workflow_call (raw.githubusercontent.com)\n`);
  assert.deepEqual(urls, [rawUrl(SHA, "factory-reviewer.yml")], "the commit was really looked up");

  // The only way out of the check is --no-verify-pin, and then nothing claims it was verified.
  const skipped = harness(scratch(context), ["pullRequestReview"], { fetch: noFetch(context) });
  assert.equal(await main(["--forge", "github", "--sha", SHA, "--no-verify-pin"], skipped.io), 0);
  assert.equal(skipped.err(), `note: ${SHA} was not checked for workflow_call (--no-verify-pin)\n`);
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
  assert.equal(missing.err(), `mordecai sync: commit ${SHA} is not in --runtime ${runtime.dir}; fetch it there or pass a commit it has\n`);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c3}`), "the refused run wrote nothing");
  assert.ok(!calls.some((args) => args[0] === "ls-remote"));
});

test("a recorded tag is kept only while its commit is; --upgrade TAG always names TAG", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const git = realGit();

  // v1.6.0 also points at c2, but the caller asked for v1.5.0's commit by name.
  const upgrade = harnessNet(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0", "--runtime", runtime.dir], upgrade.io), 0, upgrade.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c1} # v1.5.0`), pinLine(written(dir)));

  // A plain run reads the pin from the file and has no reason to change it.
  const plain = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github"], plain.io), 0);
  assert.match(plain.out(), /is up to date/);

  // A different commit must not inherit the old tag. Without a checkout there is no comment...
  const moved = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--sha", runtime.c2], moved.io), 0);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2}`), pinLine(written(dir)));
  // ...and with one it names a tag of that commit.
  const named = harnessNet(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--sha", runtime.c2, "--runtime", runtime.dir], named.io), 0);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));

  // With a checkout the comment is looked up again, so a stale one is corrected.
  writeFileSync(join(dir, WORKFLOW), written(dir).replace("# v1.6.0", "# v0.9.0"));
  const corrected = harnessNet(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--runtime", runtime.dir], corrected.io), 0, corrected.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));
});

// ---- G5: a sync that drops a module says so ----

test("a module the file enables but factory.yaml no longer does is warned about, and removing it needs --yes", async (context) => {
  const dir = scratch(context);
  const both = harnessNet(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], both.io), 0);
  const before = written(dir);
  const warning = `warning: dailyReview is enabled in ${WORKFLOW} but not in factory.yaml; this sync removes it\n`;
  const note = "";

  const refused = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github"], refused.io), 2);
  assert.ok(refused.err().startsWith(note + warning), refused.err());
  assert.match(refused.err(), /--yes/);
  assert.doesNotMatch(refused.err(), /Usage:/);
  assert.equal(written(dir), before, "nothing was written");

  // K10: a preview and a check say the same, and refuse the same way, as the write they stand for. They still show the diff.
  const refusal = "mordecai sync: nothing was written. Pass --yes to remove dailyReview, or enable it in factory.yaml.\n";
  for (const flag of ["--dry-run", "--check"]) {
    // With --yes they run as before.
    const allowedPreview = harnessNet(dir, ["pullRequestReview"]);
    assert.equal(await main(["--forge", "github", flag, "--yes"], allowedPreview.io), flag === "--check" ? 1 : 0, flag);
    assert.equal(allowedPreview.err().startsWith(note + warning), true, allowedPreview.err());
    assert.equal(written(dir), before, `${flag} --yes still writes nothing`);

    const preview = harnessNet(dir, ["pullRequestReview"]);
    assert.equal(await main(["--forge", "github", flag], preview.io), 2, flag);
    assert.equal(preview.err(), note + warning + refusal, flag);
    assert.match(preview.out(), /^--- a\/\.github\/workflows\/mordecai\.yml\n\+\+\+ b\/\.github\/workflows\/mordecai\.yml\n/, `${flag} shows the diff the refusal is about`);
    assert.match(preview.out(), /^-# Modules: pullRequestReview, dailyReview\n\+# Modules: pullRequestReview$/m);
    assert.ok(allowedPreview.out().endsWith(preview.out()), `${flag}: the same diff the allowed run prints`);
    assert.equal(written(dir), before);
  }

  const allowed = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--yes"], allowed.io), 0);
  assert.equal(allowed.err(), note + warning);
  assert.match(written(dir), /^# Modules: pullRequestReview$/m);

  // Enabling more is not a removal.
  const grown = harnessNet(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await main(["--forge", "github"], grown.io), 0);
  assert.doesNotMatch(grown.err(), /warning/);
});

// ---- G8: custom experts are validated, not run ----

test("sync warns that a custom expert in dailyReview.experts is validated but not run", async (context) => {
  const dir = scratch(context);
  mkdirSync(join(dir, ".github/mordecai"), { recursive: true });
  writeFileSync(join(dir, ".github/mordecai/architecture.md"), "# architecture\n");
  const customExperts = { architecture: { instructions: ".github/mordecai/architecture.md", tools: [] } };
  const withCustom = harnessNet(dir, ["dailyReview"], {
    loadConfig: () => ({ modules: modules(["dailyReview"], { experts: ["security", "architecture"] }), customExperts }),
  });
  assert.equal(await main(["--forge", "github", "--sha", SHA], withCustom.io), 0);
  assert.match(withCustom.err(), /^warning: experts\.architecture overrides the built-in architecture expert; in this release the built-in still runs and \.github\/mordecai\/architecture\.md is not read$/m);
  assert.doesNotMatch(withCustom.err(), /dailyReview\.experts/, "one warning, attributed to the experts entry the user wrote");

  // Defined but not selected, or only built-ins selected: nothing to say.
  const unused = harnessNet(dir, ["dailyReview"], { loadConfig: () => ({ modules: modules(["dailyReview"]), customExperts }) });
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
  assert.match(byCommit, new RegExp(`copies were taken from ${runtime.c1} \\(v1\\.5\\.0\\)\\nApplying this also upgrades from v1\\.5\\.0 to v1\\.6\\.0\\.\\n`));

  const same = await plan("--from", "v1.6.0", "--sha", runtime.c2);
  assert.match(same, /Caller pins [0-9a-f]{40} \(v1\.6\.0\); copies were taken from v1\.6\.0\n\n/);
  assert.doesNotMatch(same, /upgrades from/);

  // Without --from nobody said where the copies came from: the header says what they were compared against, and no more.
  const untagged = await plan("--sha", runtime.c3);
  assert.match(untagged, new RegExp(`^Migration plan \\(nothing is committed\\):\\nCopies compared against ${runtime.c3} \\(untagged\\); pass --from to name the release they came from\\n\\n`));
  assert.doesNotMatch(untagged, /copies were taken from/);
  const tagged = await plan("--sha", runtime.c2);
  assert.match(tagged, new RegExp(`\\nCopies compared against ${runtime.c2} \\(v1\\.6\\.0\\); pass --from to name the release they came from\\n\\n`));
  assert.deepEqual(calls.filter((args) => args[0] === "ls-remote"), [], "--from TAG --runtime PATH resolves the tag in the checkout, never on the network");
});

test("--migrate --from SHA names the release that commit is, from the remote's release list when there is no --runtime", async (context) => {
  const [five, six] = ["5".repeat(40), "6".repeat(40)];
  const listed = (calls: string[][]) => (args: string[]) => {
    calls.push(args);
    return args[0] === "ls-remote" && args[1] === "--tags"
      ? { status: 0, stdout: `${five}\trefs/tags/v1.5.0\n${six}\trefs/tags/v1.6.0\n${"7".repeat(40)}\trefs/tags/v1.6.0^{}\n`, stderr: "" }
      : { status: 1, stdout: "", stderr: "offline" };
  };
  const plan = async (from: string, extra: Record<string, unknown> = {}) => {
    const calls: string[][] = [];
    const run = harnessNet(scratch(context), ["pullRequestReview"], { git: listed(calls), migrateSource: { read: async () => null }, ...extra });
    assert.equal(await main(["--migrate", "--forge", "github", "--sha", SHA, "--from", from], run.io), 0, run.err());
    return { out: run.out(), calls };
  };
  const named = await plan(five);
  assert.match(named.out, new RegExp(`Caller pins ${SHA} \\(untagged\\); copies were taken from ${five} \\(v1\\.5\\.0\\)\\n`));
  // An annotated tag names the commit it peels to, not its own object.
  const peeled = await plan("7".repeat(40));
  assert.match(peeled.out, /copies were taken from 7{40} \(v1\.6\.0\)\n/);
  const none = await plan("8".repeat(40));
  assert.match(none.out, /copies were taken from 8{40} \(untagged\)\n/);
  // A release list that cannot be read is not an error: the commit is untagged.
  const offline = await plan(five, { git: () => ({ status: 1, stdout: "", stderr: "offline" }) });
  assert.match(offline.out, new RegExp(`copies were taken from ${five} \\(untagged\\)\\n`));
  // A pin whose tag is known needs no lookup.
  const same = await plan(SHA, {});
  assert.match(same.out, new RegExp(`copies were taken from ${SHA} \\(untagged\\)\\n`));
});

test("--migrate --from TAG without the tag anywhere names --runtime in the error; --sha says how to stay offline", async (context) => {
  const dir = scratch(context);
  const run = harnessNet(dir, ["pullRequestReview"], { git: () => ({ status: 0, stdout: "", stderr: "" }) });
  assert.equal(await main(["--migrate", "--forge", "github", "--sha", SHA, "--from", "v9.9.9"], run.io), 2);
  assert.match(run.err(), /tag v9\.9\.9 was not found on github\.com \(git ls-remote https:\/\/github\.com\/Cabeda\/mordecai\); pass --runtime PATH .*--from SHA/);

  const help = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--help"], help.io), 0);
  assert.match(help.out(), /^ {2}--sha SHA {17}pin this commit \(no tag lookup\); the pin is checked in --runtime PATH, or on raw\.githubusercontent\.com without it$/m);
});

// ---- G13, G16: the real loader, in the directory sync was given ----

test("with the real loader, sync reads the factory.yaml in io.cwd and nowhere else", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), 'version: 1\nmodules:\n  dailyReview:\n    schedule: "5 4 * * 2"\n');
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["--forge", "github", "--sha", SHA], {
    cwd: dir, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch,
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
  const code = await main(["--forge", "github", "--sha", SHA], { cwd: dir, stdout: () => {}, stderr: (text: string) => err.push(text), git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch });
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

// ---- H1: the newest release comes from the --runtime checkout's tags before the network ----

test("the default pin is the highest vX.Y.Z tag in --runtime; a checkout without release tags falls back to the remote", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const calls: string[][] = [];
  const local = harness(dir, ["pullRequestReview"], { git: realGit(calls) });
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
  const remote = harness(fresh, ["pullRequestReview"], {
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
  const review = harnessNet(scratch(context), ["pullRequestReview"]);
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
  const pinned = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--runtime", runtime.dir], pinned.io), 0, pinned.err());
  const before = written(dir);

  const refused = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0", "--runtime", runtime.dir], refused.io), 2);
  assert.equal(refused.err(), `mordecai sync: --upgrade v1.5.0 (${runtime.c1}) is older than the current pin ${runtime.c2} (v1.6.0); pass --allow-downgrade to move back\n`);
  assert.equal(written(dir), before, "nothing was written");

  // The same release, and a newer one, are not downgrades.
  const same = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--runtime", runtime.dir], same.io), 0, same.err());
  assert.equal(spawnSync("git", ["-C", runtime.dir, "tag", "v1.11.0", runtime.c3], { env: cleanEnv() }).status, 0);
  const forward = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.11.0", "--runtime", runtime.dir], forward.io), 0, forward.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c3} # v1.11.0`), pinLine(written(dir)));

  // Going back on purpose.
  const allowed = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0", "--allow-downgrade", "--runtime", runtime.dir], allowed.io), 0, allowed.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c1} # v1.5.0`), pinLine(written(dir)));
  assert.throws(() => parseArgs(["--allow-downgrade"]), { message: "--allow-downgrade only applies with --upgrade or --sha" });
});

test("without --runtime the downgrade check is skipped, with a note saying so", async (context) => {
  const dir = scratch(context);
  const first = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], first.io), 0);
  const older = "f".repeat(40);
  const run = harnessNet(dir, ["pullRequestReview"], {
    git: (args: string[]) => (args[0] === "ls-remote" && args[2] === "refs/tags/v1.5.0^{}" ? { status: 0, stdout: `${older}\trefs/tags/v1.5.0^{}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "" }),
  });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.5.0"], run.io), 0, run.err());
  assert.equal(run.err(), `note: could not check whether --upgrade v1.5.0 (${older}) is older than the current pin (no --runtime checkout); pass --runtime PATH to check it\n`);
});

// ---- H13: --from absent means no provenance claim; reasons name the ref that was compared ----

test("migrate reasons name the --from ref, or the compared ref when --from was not given", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, ".github/workflows/factory-reviewer.yml"), "name: copy\n");
  writeFileSync(join(dir, ".github/workflows/factory-setup.yml"), "name: mine\n");
  const run = async (...argv: string[]) => {
    const result = harness(dir, ["pullRequestReview"], { git: realGit(), migrateSource: { read: async (file: string) => (file === "factory-reviewer.yml" ? "name: upstream\n" : null) } });
    assert.equal(await main(["--migrate", "--forge", "github", "--sha", runtime.c2, "--runtime", runtime.dir, ...argv], result.io), 0, result.err());
    return result.out();
  };
  const without = await run();
  assert.match(without, /keep {6}\.github\/workflows\/factory-reviewer\.yml {2}\(locally modified \(\+1 -1 lines against the compared ref\)\)/);
  assert.match(without, /factory-setup\.yml {2}\(not present in Mordecai at the compared ref\)/);
  assert.doesNotMatch(without, /pinned ref/);

  const withFrom = await run("--from", "v1.5.0");
  assert.match(withFrom, /against the --from ref\)\)/);
  assert.match(withFrom, /not present in Mordecai at the --from ref\)/);
  assert.doesNotMatch(withFrom, /compared ref|pinned ref/);
});

// ---- H6: --migrate converts a file that has modules: but no version ----

test("--migrate reads a legacy-shaped factory.yaml that has modules: and plans adding version: 1; a plain sync keeps rejecting it", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "modules:\n  pullRequestReview: {}\n");
  const io = (extra: Record<string, unknown> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    return { out: () => out.join(""), err: () => err.join(""), io: { cwd: dir, stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t),
      git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch, migrateSource: { read: async () => null }, ...extra } };
  };

  const plain = io();
  assert.equal(await main(["--forge", "github", "--sha", SHA], plain.io), 2);
  assert.match(plain.err(), /modules: requires version: 1 at the top of factory\.yaml; run `mordecai sync --migrate --sha <commit> --runtime PATH` to convert this file\./);

  const plan = io();
  assert.equal(await main(["--migrate", "--forge", "github", "--sha", SHA], plan.io), 0, plan.err());
  assert.match(plan.out(), /^factory\.yaml has modules: without version: 1; the conversion adds version: 1$/m);
  assert.match(plan.out(), /^ {2}update {4}factory\.yaml {2}\(adds version: 1\)$/m);
  assert.match(plan.out(), /^ {2}add {7}\.github\/workflows\/mordecai\.yml$/m);
  assert.equal(readFileSync(join(dir, "factory.yaml"), "utf8"), "modules:\n  pullRequestReview: {}\n", "a plan writes nothing");

  const apply = io();
  assert.equal(await main(["--migrate", "--apply", "--forge", "github", "--sha", SHA], apply.io), 0, apply.err());
  assert.equal(readFileSync(join(dir, "factory.yaml"), "utf8"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  assert.match(apply.out(), /^updated factory\.yaml \(added version: 1\)$/m);
  // The converted file is an ordinary v1 file now.
  const check = io();
  assert.equal(await main(["--check", "--forge", "github"], check.io), 0, check.err() + check.out());
});

// ---- K12: the conversion names the file it edits, and edits JSON as JSON ----

/** `sync` with the real configuration loader in `dir`, the pin given, and nothing fetched. */
function realLoader(dir: string, argv: string[], env: Record<string, string> = { FACTORY_APP_SLUG: "convocados-master" }) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(["--forge", "github", "--sha", SHA, ...argv], {
    cwd: dir, env, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch, migrateSource: { read: async () => null },
  });
  return code.then((status) => ({ status, out: out.join(""), err: err.join("") }));
}

test("--migrate on a factory.json that has modules: names factory.json and --apply writes version: 1 into the JSON", async (context) => {
  const dir = scratch(context);
  const file = join(dir, "factory.json");
  writeFileSync(file, '{"owner":"acme","modules":{"pullRequestReview":{}}}');

  const plain = await realLoader(dir, []);
  assert.equal(plain.status, 2);
  assert.match(plain.err, /modules: requires version: 1 at the top of factory\.json; run `mordecai sync --migrate --sha <commit> --runtime PATH` to convert this file\./);
  assert.doesNotMatch(plain.err, /factory\.yaml/);

  const plan = await realLoader(dir, ["--migrate"]);
  assert.equal(plan.status, 0, plan.err);
  assert.match(plan.out, /^factory\.json has modules: without version: 1; the conversion adds version: 1$/m);
  assert.match(plan.out, /^ {2}update {4}factory\.json {2}\(adds version: 1\)$/m);
  assert.doesNotMatch(plan.out, /factory\.yaml/);
  assert.equal(readFileSync(file, "utf8"), '{"owner":"acme","modules":{"pullRequestReview":{}}}', "a plan writes nothing");

  const apply = await realLoader(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 0, apply.err);
  assert.match(apply.out, /^updated factory\.json \(added version: 1\)$/m);
  // Parsed, version set first, two-space indent, trailing newline.
  assert.equal(readFileSync(file, "utf8"), '{\n  "version": 1,\n  "owner": "acme",\n  "modules": {\n    "pullRequestReview": {}\n  }\n}\n');
  const check = await realLoader(dir, ["--check"]);
  assert.equal(check.status, 0, check.err + check.out);
});

// ---- K13: a legacy file with a stray modules: key is converted, or refused when the block conflicts ----

// The Convocados file is a complete legacy file; the stray modules: block is added at the end.
const LEGACY = readFileSync(join(import.meta.dirname, "../examples/convocados.factory.yaml"), "utf8");
const MIXED = `${LEGACY}modules:\n  pullRequestReview: {}\n`;

test("--migrate on a legacy file with a conflicting stray modules: key names the conflicting modules, and --apply refuses until it is fixed", async (context) => {
  const dir = scratch(context);
  const file = join(dir, "factory.yaml");
  writeFileSync(file, MIXED);

  const plan = await realLoader(dir, ["--migrate"]);
  assert.equal(plan.status, 2, "a plan with a blocked entry exits 2");
  assert.match(plan.err, /; remove the modules: block you added, or make it match the legacy keys\n$/);
  assert.match(plan.out, /^ {2}blocked {3}factory\.yaml \(legacy → version 1; cannot be converted\)$/m);
  for (const key of ["dailyReview", "delivery", "operations"]) {
    assert.match(plan.out, new RegExp(`^ {14}modules\\.${key}: the legacy keys enable it, but the modules: block does not$`, "m"));
  }
  assert.doesNotMatch(plan.out, /adds version: 1\)/, "no update line");
  assert.doesNotMatch(plan.out, /has modules: without version/);
  assert.match(plan.out, /^ {2}blocked {3}\.github\/workflows\/mordecai\.yml \(fix factory\.yaml first\)$/m);
  assert.doesNotMatch(plan.out, /Re-run with --apply|This was a plan/);
  assert.equal(readFileSync(file, "utf8"), MIXED);

  const apply = await realLoader(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 2);
  assert.match(apply.err, /^mordecai sync: nothing was changed\. factory\.yaml cannot be converted to version 1: modules\.dailyReview: /m);
  assert.equal(readFileSync(file, "utf8"), MIXED, "version: 1 was not prepended");
  assert.equal(existsSync(join(dir, WORKFLOW)), false, "nothing else was written either");

  // Without the stray block, the legacy file is converted like any other.
  writeFileSync(file, LEGACY);
  const fixed = await realLoader(dir, ["--migrate", "--apply"]);
  assert.equal(fixed.status, 0, fixed.err);
  assert.equal(existsSync(join(dir, WORKFLOW)), true);
  assert.match(readFileSync(file, "utf8"), /^version: 1\n/);
});

test("a sparse legacy file with a stray modules: key is converted from its legacy keys, so a block that enables more conflicts", async (context) => {
  const dir = scratch(context);
  const file = join(dir, "factory.yaml");
  const sparse = "owner: acme\nautonomy:\n  triageMode: off\nmodules:\n  pullRequestReview: {}\n";
  writeFileSync(file, sparse);
  const plan = await realLoader(dir, ["--migrate"], {});
  assert.equal(plan.status, 2, plan.err);
  assert.doesNotMatch(plan.err, /no module is enabled/);
  assert.match(plan.out, /^ {14}modules\.pullRequestReview: the modules: block enables it, but the legacy keys do not$/m);
  assert.match(plan.out, /^ {2}blocked {3}\.github\/workflows\/mordecai\.yml \(fix factory\.yaml first\)$/m);
  assert.doesNotMatch(plan.out, /Re-run with --apply/);

  const apply = await realLoader(dir, ["--migrate", "--apply"]);
  assert.equal(apply.status, 2, apply.out);
  assert.match(apply.err, /^mordecai sync: nothing was changed\. factory\.yaml cannot be converted to version 1: modules\.pullRequestReview: /m);
  assert.equal(readFileSync(file, "utf8"), sparse);
  assert.equal(existsSync(join(dir, WORKFLOW)), false);
});

test("a file with only v1 keys next to modules: is still converted by adding version: 1", async (context) => {
  const dir = scratch(context);
  writeFileSync(join(dir, "factory.yaml"), "owner: acme\nexperts: {}\nmodules:\n  pullRequestReview: {}\n");
  const plan = await realLoader(dir, ["--migrate"]);
  assert.equal(plan.status, 0, plan.err);
  assert.match(plan.out, /^ {2}update {4}factory\.yaml {2}\(adds version: 1\)$/m);
  assert.doesNotMatch(plan.out, /mixes legacy keys/);
});

// ---- H7: a custom expert named like a built-in ----

test("an override of a built-in is warned about once, as experts.<name>, and release-default lists do not blame dailyReview.experts", async (context) => {
  const dir = scratch(context);
  mkdirSync(join(dir, ".github/mordecai"), { recursive: true });
  writeFileSync(join(dir, ".github/mordecai/architecture.md"), "# architecture\n");
  writeFileSync(join(dir, ".github/mordecai/billing.md"), "# billing\n");
  const customExperts = {
    architecture: { instructions: ".github/mordecai/architecture.md", tools: [] },
    billing: { instructions: ".github/mordecai/billing.md", tools: [] },
  };
  const warnings = async (experts: string[], source: string) => {
    const run = harnessNet(dir, ["dailyReview"], {
      loadConfig: () => ({
        modules: modules(["dailyReview"], { experts }), customExperts,
        sources: { "modules.dailyReview.experts": source },
      }),
    });
    assert.equal(await main(["--forge", "github", "--sha", SHA], run.io), 0, run.err());
    return run.err().split("\n").filter((line) => line.startsWith("warning:"));
  };
  const override = "warning: experts.architecture overrides the built-in architecture expert; in this release the built-in still runs and .github/mordecai/architecture.md is not read";
  const billing = "warning: dailyReview.experts: billing is a custom expert; custom experts are validated but not run in this release";

  // The release default lists every built-in, so the override applies; nothing was listed by the user.
  assert.deepEqual(await warnings(["ux", "security", "architecture"], "default"), [override]);
  // A user list naming both: the override once, the custom expert as listed.
  assert.deepEqual(await warnings(["architecture", "billing"], "file"), [override, billing]);
  // The user's own list leaves the override out: it changes nothing, so nothing is said.
  assert.deepEqual(await warnings(["security", "billing"], "file"), [billing]);
});

// ---- H15: pins that must not be taken on trust ----

test("--upgrade TAG --sha SHA --runtime refuses a commit the checkout lacks and writes nothing", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const run = harness(dir, ["pullRequestReview"], { git: realGit() });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--sha", SHA, "--runtime", runtime.dir], run.io), 2);
  assert.equal(run.err(), `mordecai sync: commit ${SHA} is not in --runtime ${runtime.dir}; fetch it there or pass a commit it has\n`);
  assert.equal(existsSync(join(dir, WORKFLOW)), false, "nothing was written");
});

test("when two tags point at the pinned commit the one that was resolved is the comment, not the highest", async (context) => {
  const runtime = runtimeCheckout(context);
  const dir = scratch(context);
  const git = realGit();
  // v1.9.0 and v1.10.0 both point at c0; the caller asked for v1.9.0.
  const first = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.9.0", "--runtime", runtime.dir], first.io), 0, first.err());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c0} # v1.9.0`), pinLine(written(dir)));
  // The next run looks the tag up again (it has --runtime) and keeps the recorded one.
  const again = harness(dir, ["pullRequestReview"], { git });
  assert.equal(await main(["--check", "--forge", "github", "--runtime", runtime.dir], again.io), 0, again.out());
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c0} # v1.9.0`), pinLine(written(dir)));
});

// ---- H4: a write is one line; the diff is for --dry-run and --check ----

test("sync prints one line when it writes, and the full diff only under --dry-run and --check", async (context) => {
  const dir = scratch(context);
  const created = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], created.io), 0);
  const lines = written(dir).split("\n").length - 1;
  assert.equal(created.out(), `${WORKFLOW.replace(/^/, "wrote ")} (new file, ${lines} lines)\n`);

  const grown = harnessNet(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await main(["--forge", "github"], grown.io), 0);
  assert.match(grown.out(), /^updated \.github\/workflows\/mordecai\.yml \(\+\d+ -\d+ lines\)\n$/);
  assert.doesNotMatch(grown.out(), /^[-+@]/m, "no diff in write mode");

  const unchanged = harnessNet(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await main(["--forge", "github"], unchanged.io), 0);
  assert.equal(unchanged.out(), `${WORKFLOW} is up to date.\n`);

  const shrunk = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--dry-run", "--yes"], shrunk.io), 0);
  assert.match(shrunk.out(), /^--- a\/\.github\/workflows\/mordecai\.yml$/m);
  const check = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--check", "--yes"], check.io), 1);
  assert.match(check.out(), /^\+\+\+ b\/\.github\/workflows\/mordecai\.yml$/m);
});

// ---- K16: the summary counts are exact ----

test("the write summary counts the added and the removed lines exactly", async (context) => {
  const dir = scratch(context);
  const first = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], first.io), 0);
  const generated = written(dir);
  const lines = generated.split("\n").slice(0, -1);

  // The file on disk lacks its last three lines: writing it back adds three and removes none.
  writeFileSync(join(dir, WORKFLOW), `${lines.slice(0, -3).join("\n")}\n`);
  const added = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github"], added.io), 0, added.err());
  assert.equal(added.out(), `updated ${WORKFLOW} (+3 -0 lines)\n`);
  assert.equal(written(dir), generated);

  // The file on disk has two lines too many: writing it back removes two and adds none.
  writeFileSync(join(dir, WORKFLOW), `${lines.join("\n")}\n# stray one\n# stray two\n`);
  const removed = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--forge", "github"], removed.io), 0, removed.err());
  assert.equal(removed.out(), `updated ${WORKFLOW} (+0 -2 lines)\n`);
  assert.equal(written(dir), generated);
});

test("--check with --migrate is a parser error that never looks anything up", async (context) => {
  const message = "--check cannot be combined with --migrate";
  assert.throws(() => parseArgs(["--check", "--migrate"]), { message });
  assert.throws(() => parseArgs(["--migrate", "--check"]), { message });
  // Through main: exit 2, the message and the usage block, and no config load, git call or fetch.
  const calls: string[] = [];
  const dir = scratch(context);
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["--check", "--migrate"], {
    cwd: dir, stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
    loadConfig: () => { calls.push("loadConfig"); return { modules: modules(["pullRequestReview"]) }; },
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
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  const bin = join(import.meta.dirname, "../bin/mordecai.mjs");
  const run = (...argv: string[]) => spawnSync(process.execPath, [bin, "sync", "--forge", "github", ...argv], {
    cwd: dir, encoding: "utf8", env: cleanEnv({ GIT_DIR: join(dir, "not-a-repository"), GIT_WORK_TREE: dir }),
  });
  const upgraded = run("--upgrade", "v1.6.0", "--runtime", runtime.dir);
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.ok(pinLine(written(dir)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(dir)));
  // A caller that was edited by hand has something to migrate (a plan with nothing to do prints no refs).
  writeFileSync(join(dir, WORKFLOW), `${written(dir)}# edited\n`);
  const migrated = run("--migrate", "--runtime", runtime.dir);
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /^Copies compared against [0-9a-f]{40} \(v1\.6\.0\);/m);
});

// ---- P10: behaviors a mutation left alive ----

test("--migrate --apply refuses to remove a module without --yes; a plain --migrate plan only warns", async (context) => {
  const dir = scratch(context);
  const migrateSource = { read: async () => null };
  const both = harnessNet(dir, ["pullRequestReview", "dailyReview"]);
  assert.equal(await main(["--forge", "github", "--sha", SHA], both.io), 0);
  const before = written(dir);
  const warning = `warning: dailyReview is enabled in ${WORKFLOW} but not in factory.yaml; this sync removes it\n`;

  // The plan changes nothing, so it says what the write would do and goes on.
  const plan = harnessNet(dir, ["pullRequestReview"], { migrateSource });
  assert.equal(await main(["--migrate", "--forge", "github"], plan.io), 0, plan.err());
  assert.ok(plan.err().startsWith(warning), plan.err());
  assert.match(plan.out(), /This was a plan/);

  // --apply would write the removal: refused until --yes.
  const apply = harnessNet(dir, ["pullRequestReview"], { migrateSource });
  assert.equal(await main(["--migrate", "--apply", "--forge", "github"], apply.io), 2);
  assert.equal(apply.err(), `${warning}mordecai sync: nothing was written. Pass --yes to remove dailyReview, or enable it in factory.yaml.\n`);
  assert.equal(written(dir), before, "nothing was written");
  assert.doesNotMatch(apply.out(), /^updated /m);

  const allowed = harnessNet(dir, ["pullRequestReview"], { migrateSource });
  assert.equal(await main(["--migrate", "--apply", "--yes", "--forge", "github"], allowed.io), 0, allowed.err());
  assert.match(written(dir), /^# Modules: pullRequestReview$/m);
});

test("--from without --migrate is a usage error that names it; every other flag that needs --migrate does too", async (context) => {
  assert.throws(() => parseArgs(["--from", "x"]), { message: "--from only applies with --migrate" });
  assert.throws(() => parseArgs(["--apply"]), /--apply only exists with --migrate/);
  assert.throws(() => parseArgs(["--accept-defaults"]), { message: "--accept-defaults only applies with --migrate" });
  assert.equal(parseArgs(["--migrate", "--from", "v1.5.0", "--accept-defaults"]).from, "v1.5.0");
  const dir = scratch(context);
  const run = harnessNet(dir, ["pullRequestReview"]);
  assert.equal(await main(["--from", "x"], run.io), 2);
  assert.match(run.err(), /^mordecai sync: --from only applies with --migrate\n\nUsage: mordecai sync/);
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
  const run = harnessNet(dir, ["pullRequestReview"], { git });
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
  assert.throws(() => parseArgs(["--runtime-ref", "v1.6.0", "--migrate"]), /--upgrade cannot be combined with --migrate/);

  const runtime = runtimeCheckout(context);
  const git = realGit();
  const alias = scratch(context);
  const named = harnessNet(alias, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--runtime-ref", "v1.6.0", "--runtime", runtime.dir], named.io), 0, named.err());
  const upgrade = scratch(context);
  const same = harnessNet(upgrade, ["pullRequestReview"], { git });
  assert.equal(await main(["--forge", "github", "--upgrade", "v1.6.0", "--runtime", runtime.dir], same.io), 0, same.err());
  assert.ok(pinLine(written(alias)).endsWith(`@${runtime.c2} # v1.6.0`), pinLine(written(alias)));
  assert.equal(written(alias), written(upgrade));

  const help = harnessNet(alias, ["pullRequestReview"]);
  assert.equal(await main(["--help"], help.io), 0);
  assert.match(help.out(), /^ {2}--runtime-ref TAG {9}the same as --upgrade TAG/m);
});
