import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { appPermissions } from "../scripts/factory/modules.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { normalizeConfig } from "../scripts/factory/modules.mjs";
import { adoptionBody, buildPlan, DetectionError, detectRepository, explainPlan, githubRepoFromRemote, main as init, modulesYaml, parseInitArgs } from "../scripts/factory/cli/init.mjs";
import { main as tryIt, parseTryArgs } from "../scripts/factory/cli/try.mjs";
import { GhAuthError, gh as runGh, isAuthFailure } from "../scripts/factory/onboarding/enrollment.mjs";
import { spawnSync } from "node:child_process";
import { cleanEnv } from "./fixtures/clean-env.ts";
import { callableFetch, noFetch, rawUrl } from "./fixtures/callable.ts";
import { REPO, SHA, capture, createWorld } from "./fixtures/factory-init-world.ts";
import { SLUG } from "./fixtures/slug.ts";

// The directory init runs "in": empty, so Mordecai's own factory.yaml (the test process's cwd) is never mistaken for the repository's.
const HERE = mkdtempSync(join(tmpdir(), "mordecai-init-cwd-"));
after(() => rmSync(HERE, { recursive: true, force: true }));

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nPEMSECRETVALUE\n-----END RSA PRIVATE KEY-----\n";
const MODEL_KEY = "MODELSECRETVALUE123";
const LEGACY_YAML = "identity: master\nidentities:\n  master:\n    login: legacy[bot]\n";

function files(context: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-init-files-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "app.pem"), PEM);
  writeFileSync(join(dir, "model.key"), MODEL_KEY);
  return { pem: join(dir, "app.pem"), model: join(dir, "model.key") };
}

/**
 * A stand-in for the `git ls-remote` init's pin lookups make: release tags (peeled), the tag list and main.
 * Anything else, and any tag it does not know, fails as it would offline. `calls` records every call.
 */
function remoteGit(tags: Record<string, string> = { "v1.22.0": SHA, "v1.6.0": SHA }, main?: string, calls: string[][] = []) {
  return (args: string[], options: object = {}) => {
    calls.push(args);
    // `git -C <checkout> ...` is a local read: the real git answers it.
    if (args[0] === "-C") {
      const result = spawnSync("git", args, { encoding: "utf8", env: cleanEnv(), ...options });
      return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    }
    if (args[0] === "ls-remote" && args[1] === "--tags") {
      return { status: 0, stdout: Object.entries(tags).map(([tag, sha]) => `${sha}\trefs/tags/${tag}\n`).join(""), stderr: "" };
    }
    const peeled = args[0] === "ls-remote" ? /^refs\/tags\/(.+)\^\{\}$/.exec(args[2] ?? "")?.[1] : undefined;
    if (peeled && tags[peeled]) return { status: 0, stdout: `${tags[peeled]}\trefs/tags/${peeled}^{}\n`, stderr: "" };
    if (args[0] === "ls-remote" && args[2] === "refs/heads/main" && main) return { status: 0, stdout: `${main}\trefs/heads/main\n`, stderr: "" };
    return { status: args[0] === "ls-remote" ? 0 : 1, stdout: "", stderr: "offline" };
  };
}

// Every side effect that is not `gh` or `git`: no prompts, no network.
function offline(extra: Record<string, unknown> = {}) {
  const output = capture();
  const apps: unknown[][] = [];
  const io = {
    ...output.io, cwd: HERE, interactive: false, ask: async () => { throw new Error("unexpected prompt"); },
    git: remoteGit(), fetch: callableFetch().fetch,
    verifyApp: async (...args: unknown[]) => { apps.push(args); return { id: Number(args[1]), slug: "acme-bot" }; },
    ...extra,
  };
  return { ...output, io, apps };
}

const reviewArgs = (f: { pem: string; model: string }, ...more: string[]) =>
  ["--repo", REPO, "--module", "review", "--app-id", "42", "--key-file", f.pem, "--model-key-file", f.model, "--runtime-ref", "v1.6.0", ...more];

// ---- dry run ----

test("dry-run plans each module: permissions, files and a pull request body with the explain output", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  for (const module of ["review", "scheduledReview", "delivery"]) {
    const run = offline();
    const code = await init(["--dry-run", "--repo", REPO, "--module", module], run.io);
    assert.equal(code, 0, run.stderr());
    const text = run.stdout();
    const wanted = appPermissions(normalizeConfig(parseSimpleYaml(modulesYaml([module]))).modules);
    for (const [scope, level] of Object.entries(wanted)) assert.ok(text.includes(`${scope}:${level}`), `${module} requests ${scope}:${level}`);
    assert.match(text, /factory\.yaml/);
    assert.match(text, /\.github\/workflows\/mordecai\.yml/);
    assert.match(text, new RegExp(`${module}\\s+enabled`), "the explain output is in the pull request body");
    assert.match(text, /nothing was changed/);
  }
  // The sign-in probe, then two reads to see whether the repository already has a factory.yaml.
  assert.equal(world.called("auth", "status").length, 3);
  assert.equal(world.calls().filter((call) => call[0] === "api").length, 6);
  // It lists secret names (to leave out the inputs already configured) and writes none.
  assert.deepEqual(world.called("secret").filter((call) => call[1] !== "list"), []);
  assert.deepEqual(world.called("variable", "set"), []);
  assert.deepEqual(world.called("pr"), []);
  assert.deepEqual(world.branches(), ["main"]);
});

test("review-only requests the least App permissions; delivery adds write scopes", () => {
  const review = buildPlan({ repo: REPO, modules: ["review"], runtimeRef: "v1.22.0" });
  assert.deepEqual(review.permissions, { contents: "read", pull_requests: "write", issues: "read", checks: "write" });
  const delivery = buildPlan({ repo: REPO, modules: ["delivery"], runtimeRef: "v1.22.0" });
  assert.equal(delivery.permissions.contents, "write");
  assert.deepEqual(delivery.labels.includes("needs-human"), true);
  assert.deepEqual(review.labels, []);
  assert.throws(() => buildPlan({ repo: REPO, modules: ["review"], model: "nobody/model", runtimeRef: "v1.22.0" }), /supported provider/);
  assert.throws(() => buildPlan({ repo: REPO, modules: ["review"], runtimeRef: undefined as unknown as string }), /needs the Mordecai release to pin/);
});

test("the pull request body lists the CI checks for delivery, or says none were found", () => {
  const plan = buildPlan({ repo: REPO, modules: ["delivery"], runtimeRef: "v1.22.0" });
  assert.match(adoptionBody(plan, "explain", ["CI / test", "lint"]), /- CI \/ test\n- lint/);
  assert.match(adoptionBody(plan, "explain", []), /no CI checks found — configure them before enabling delivery/);
  assert.doesNotMatch(adoptionBody(buildPlan({ repo: REPO, modules: ["review"], runtimeRef: "v1.22.0" }), "explain", []), /no CI checks found/);
});

test("init rejects unknown modules, a missing module, and conflicting App flags", async () => {
  assert.throws(() => parseInitArgs(["--module", "operations"]), /Unknown module/);
  assert.throws(() => parseInitArgs(["--app-id", "1", "--create-app"]), /either --app-id or --create-app/);
  assert.throws(() => parseInitArgs(["--repo", "nope"]), /OWNER\/REPO/);
  const run = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO], run.io), 2);
  assert.match(run.stderr(), /--module/);
});

test("init: a bad value prints one line and no usage block; a flag error prints the usage block; an uppercase SHA is the same commit", async () => {
  const bad: [string[], string][] = [
    [["--sha", "abc", "--module", "review"], "mordecai init: --sha must be a full 40-character commit SHA\n"],
    [["--module", "operations"], 'mordecai init: Unknown module "operations" (want review, scheduledReview, delivery)\n'],
    [["--repo", "nope", "--module", "review"], "mordecai init: Specify the repository as OWNER/REPO\n"],
    [["--app-id", "x", "--module", "review"], "mordecai init: --app-id is the numeric GitHub App ID\n"],
    [["--runtime-ref", "a b", "--module", "review"], "mordecai init: --runtime-ref is not a valid tag\n"],
  ];
  for (const [argv, message] of bad) {
    const run = offline();
    assert.equal(await init(argv, run.io), 2, argv.join(" "));
    assert.equal(run.stderr(), message);
  }
  for (const argv of [["--bogus"], ["--module"], ["--app-id", "1", "--create-app", "--module", "review"]]) {
    const run = offline();
    assert.equal(await init(argv, run.io), 2, argv.join(" "));
    assert.match(run.stderr(), /\n\nUsage: mordecai init \[options\]\n/, argv.join(" "));
  }
  const upper = SHA.toUpperCase();
  assert.equal(parseInitArgs(["--sha", upper]).sha, SHA);
  // try: the same rule for its values.
  const tried = offline();
  assert.equal(await tryIt(["--repo", "nope"], { ...tryIo(), ...tried.io }), 2);
  assert.equal(tried.stderr(), "mordecai try: Specify the repository as OWNER/REPO\n");
});

test("init refuses a pin from another release than the CLI's own", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline({ cliRelease: { tag: "v2.0.0", sha: "a".repeat(40) } });
  assert.equal(await init(reviewArgs(f), run.io), 2);
  assert.equal(run.stderr(), "mordecai init: Mordecai CLI v2.0.0 does not match the pinned runtime v1.6.0. Run `npx mordecai@v1.6.0` (or a checkout of v1.6.0), or move the pin to v2.0.0 with `mordecai sync --upgrade v2.0.0`.\n");
  assert.equal(world.called("pr", "create").length, 0);
});

// ---- apply ----

test("init sets up review-only: environments, secrets, variables, and one adoption pull request off the default branch", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 0, run.stderr());

  const state = world.state();
  assert.deepEqual(Object.keys(state.environments).sort(), ["factory-model", "factory-publish"]);
  assert.deepEqual(state.secrets["factory-publish"].sort(), ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"]);
  assert.deepEqual(state.secrets["factory-model"], ["OPENCODE_API_KEY"]);
  assert.deepEqual(state.variables, {
    FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "opencode-go/muse-ember-1.1-free",
    FACTORY_RUNTIME_SHA: SHA, FACTORY_OWNER: "owner", FACTORY_PAUSED: "true",
  });
  assert.equal(state.secretValues["factory-publish/FACTORY_APP_KEY"], PEM);
  assert.equal(state.secretValues["factory-model/OPENCODE_API_KEY"], MODEL_KEY);
  assert.match(state.secretValues["factory-publish/FACTORY_REVIEW_KEY"], /^[a-f0-9]{64}$/);
  assert.deepEqual(world.called("label"), [], "review-only creates no delivery labels");

  // The installation was checked against the review-only permission set.
  assert.deepEqual(run.apps[0][3], { contents: "read", pull_requests: "write", issues: "read", checks: "write" });

  // One branch pushed, the default branch untouched.
  assert.deepEqual(world.branches(), ["main", "mordecai/adopt"]);
  assert.equal(world.show("mordecai/adopt", "factory.yaml"), "version: 1\nmodules:\n  review: {}");
  const workflow = world.show("mordecai/adopt", ".github/workflows/mordecai.yml");
  assert.match(workflow, /^# Generated by `mordecai sync`/);
  assert.ok(workflow.includes(`@${SHA}`), "the workflow pins the resolved release commit");
  assert.equal(state.createdArgs[state.createdArgs.indexOf("--head") + 1], "mordecai/adopt");
  assert.equal(state.createdArgs[state.createdArgs.indexOf("--base") + 1], "main");
  assert.match(state.createdBody, /review\s+enabled/);
  assert.match(run.stdout(), /Opened the adoption pull request: https:\/\/github\.invalid\/acme\/widgets\/pull\/9/);
});

test("no secret value reaches output, arguments, or the pull request body", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 0, run.stderr());
  const reviewKey = world.state().secretValues["factory-publish/FACTORY_REVIEW_KEY"];
  const everything = [run.stdout(), run.stderr(), JSON.stringify(world.calls()), world.state().createdBody].join("\n");
  for (const secret of ["PEMSECRETVALUE", MODEL_KEY, reviewKey]) assert.ok(!everything.includes(secret), "a secret leaked");
  for (const call of world.called("secret", "set")) assert.ok(call.includes("--env"), "secrets are environment-scoped");
});

test("init never overwrites a legacy factory.yaml and writes nothing", async (context) => {
  const world = createWorld({ files: { "factory.yaml": LEGACY_YAML } });
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 1);
  assert.equal(run.stderr(), "factory.yaml on main has no `version: 1` line, and this release reads only version 1: init keeps it unchanged; rewrite it as a version 1 file (docs/reference/factory-yaml.md) first.\n");
  for (const write of [["secret", "set"], ["variable", "set"], ["pr", "create"], ["repo", "clone"]]) {
    assert.deepEqual(world.called(...write), [], `${write.join(" ")} must not run`);
  }
  assert.deepEqual(world.branches(), ["main"]);
});

test("init does not edit an existing v1 factory.yaml, and refuses one that lacks the chosen module", async (context) => {
  const world = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  scheduledReview: {}\n" } });
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 2);
  assert.equal(run.stderr(), "mordecai init: factory.yaml exists and does not enable review. Add this under modules, then run mordecai init again:\n  review: {}\n");
  assert.doesNotMatch(run.stderr(), /Usage:/);
  assert.equal(run.stdout(), "", "no plan was printed");
  assert.deepEqual(world.called("secret", "set"), []);
  assert.deepEqual(world.called("pr", "create"), []);

  const resumed = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  review: {}\n  scheduledReview: {}\n" } });
  context.after(() => resumed.cleanup());
  const ok = offline();
  assert.equal(await init(reviewArgs(f), ok.io), 0, ok.stderr());
  assert.equal(resumed.show("mordecai/adopt", "factory.yaml"), "version: 1\nmodules:\n  review: {}\n  scheduledReview: {}",
    "the owner's file is kept as it was");
});

test("re-running init resumes: nothing is set twice and no second pull request opens", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  assert.equal(await init(reviewArgs(f), offline().io), 0);
  const before = world.calls().length;

  const again = offline();
  assert.equal(await init(reviewArgs(f), again.io), 0, again.stderr());
  const added = world.calls().slice(before);
  for (const write of [["secret", "set"], ["variable", "set"], ["pr", "create"], ["repo", "clone"]]) {
    assert.equal(added.filter((call) => write.every((word, index) => call[index] === word)).length, 0, `${write.join(" ")} must not run twice`);
  }
  assert.match(again.stdout(), /already open: https:\/\/github\.invalid/);
  assert.equal(world.state().secrets["factory-publish"].length, 2);

  // Without --app-id, a resume reuses the App recorded in the variables.
  const noApp = offline();
  assert.equal(await init(["--repo", REPO, "--module", "review", "--model-key-file", f.model], noApp.io), 0, noApp.stderr());
  assert.equal(noApp.apps.length, 0);
  assert.match(noApp.stdout(), /Using the App already configured/);
});

test("init keeps going when only the pull request is missing", async (context) => {
  const world = createWorld({
    environments: { "factory-publish": { custom: true, policies: [{ name: "main", type: "branch" }] }, "factory-model": { custom: true, policies: [{ name: "main", type: "branch" }] } },
    secrets: { "factory-publish": ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"], "factory-model": ["OPENCODE_API_KEY"] },
    variables: { FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "opencode-go/muse-ember-1.1-free",
      FACTORY_RUNTIME_SHA: SHA, FACTORY_OWNER: "owner", FACTORY_PAUSED: "true" },
  });
  context.after(() => world.cleanup());
  const run = offline();
  assert.equal(await init(["--repo", REPO, "--module", "review"], run.io), 0, run.stderr());
  assert.deepEqual(world.called("secret", "set"), []);
  assert.deepEqual(world.called("variable", "set"), []);
  assert.equal(world.called("pr", "create").length, 1);
});

test("init stops before any write when the App installation is unusable", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline({ verifyApp: async () => { throw new Error("The installation requires checks:write"); } });
  assert.equal(await init(reviewArgs(f), run.io), 1);
  assert.match(run.stderr(), /requires checks:write/);
  for (const write of [["secret", "set"], ["variable", "set"], ["pr", "create"]]) assert.deepEqual(world.called(...write), []);
});

test("init asks for the model key when none is stored, and never takes it from a flag", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  const args = reviewArgs(f).filter((arg, index, all) => arg !== "--model-key-file" && all[index - 1] !== "--model-key-file");
  assert.equal(await init(args, run.io), 2);
  assert.match(run.stderr(), /--model-key-file/);
  assert.throws(() => parseInitArgs(["--model-key", "secret"]), /Unknown option/i);
});

test("init for delivery creates the delivery labels and lists the existing CI checks in the pull request", async (context) => {
  const world = createWorld({ checkRuns: [{ name: "CI / test" }, { name: "CI / test" }, { name: "lint" }] });
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  const args = reviewArgs(f).map((arg) => (arg === "review" ? "delivery" : arg));
  assert.equal(await init(args, run.io), 0, run.stderr());
  assert.deepEqual(world.state().labels.sort(), ["factory:blocked", "factory:review", "needs-human", "ready-for-agent"]);
  assert.match(world.state().createdBody, /- CI \/ test\n- lint/);
  assert.equal((run.apps[0][3] as Record<string, string>).contents, "write");
});

test("init for delivery says when the repository has no CI checks", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  const args = reviewArgs(f).map((arg) => (arg === "review" ? "delivery" : arg));
  assert.equal(await init(args, run.io), 0, run.stderr());
  assert.match(world.state().createdBody, /no CI checks found — configure them before enabling delivery/);
});

test("init --create-app registers an App with only the chosen permissions, then waits for the installation", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const registered: Record<string, unknown>[] = [];
  const run = offline({ registerApp: async (options: Record<string, unknown>) => { registered.push(options); return { id: 77, slug: "acme-new", url: "https://github.com/apps/acme-new/installations/new" }; } });
  const code = await init(["--repo", REPO, "--module", "review", "--create-app", "--key-file", f.pem, "--model-key-file", f.model], run.io);
  assert.equal(code, 0, run.stderr());
  assert.deepEqual(registered[0].permissions, { contents: "read", pull_requests: "write", issues: "read", checks: "write" });
  assert.match(run.stdout(), /installations\/new/);
  assert.match(run.stdout(), /--app-id 77/);
  assert.deepEqual(world.called("secret", "set"), [], "non-interactive create-app stops before touching the repository");
});

// ---- try ----

// The fake gh stamps every run it starts from this clock, and try reads the same one: no test depends on the time of day.
const CLOCK = "2026-06-01T12:00:00Z";

function adopted(extra: Record<string, unknown> = {}) {
  return {
    clock: CLOCK,
    files: { ".github/workflows/mordecai.yml": "# generated\n", "factory.yaml": "version: 1\nmodules:\n  review: {}\n" },
    variables: { FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "m/x", FACTORY_RUNTIME_SHA: SHA, FACTORY_PAUSED: "true" },
    pulls: [
      { number: 5, title: "Add search", url: `https://github.invalid/${REPO}/pull/5`, isDraft: false, isCrossRepository: false },
      { number: 6, title: "Draft", url: `https://github.invalid/${REPO}/pull/6`, isDraft: true, isCrossRepository: false },
      { number: 7, title: "From a fork", url: `https://github.invalid/${REPO}/pull/7`, isDraft: false, isCrossRepository: true },
    ],
    ...extra,
  };
}
const tryIo = (extra: Record<string, unknown> = {}) => ({ ...offline().io, sleep: async () => {}, now: () => Date.parse(CLOCK), ...extra });

test("try refuses until the adoption pull request is merged", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const run = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...run.io }), 1);
  assert.match(run.stderr(), /not on main\. Run `mordecai init/);

  world.update((state) => { state.adoptionPr = "https://github.invalid/acme/widgets/pull/9"; });
  const open = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...open.io }), 1);
  assert.match(open.stderr(), /not merged yet: https:\/\/github\.invalid\/acme\/widgets\/pull\/9/);
  for (const write of [["workflow", "run"], ["variable", "set"]]) assert.deepEqual(world.called(...write), []);
});

test("try dispatches a review of the chosen pull request and links the run and the pull request", async (context) => {
  const world = createWorld(adopted());
  context.after(() => world.cleanup());
  const run = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "5", "--yes"], { ...tryIo(), ...run.io }), 0, run.stderr());
  assert.deepEqual(world.called("workflow", "run"), [
    ["workflow", "run", "mordecai.yml", "--repo", REPO, "-f", "job=pull-request-review", "-f", "pr=5"],
  ]);
  assert.deepEqual(world.called("variable", "set"), [["variable", "set", "FACTORY_PAUSED", "--repo", REPO, "--body", "false"]]);
  assert.match(run.stdout(), /actions\/runs\/100/);
  assert.match(run.stdout(), /review comment will appear on https:\/\/github\.invalid\/acme\/widgets\/pull\/5/);
});

test("try picks the only eligible pull request and ignores drafts and forks", async (context) => {
  const world = createWorld(adopted());
  context.after(() => world.cleanup());
  const run = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...run.io }), 0, run.stderr());
  assert.ok(world.called("workflow", "run")[0].includes("pr=5"));

  const draft = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "6", "--yes"], { ...tryIo(), ...draft.io }), 1);
  assert.match(draft.stderr(), /#6 is not one of the eligible pull requests: #5/);
  const fork = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "7", "--yes"], { ...tryIo(), ...fork.io }), 1);
});

test("try asks before setting FACTORY_PAUSED=false", async (context) => {
  const world = createWorld(adopted());
  context.after(() => world.cleanup());

  const refused = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "5"], { ...tryIo({ interactive: false }), ...refused.io }), 1);
  assert.match(refused.stderr(), /Pass --yes/);

  const declined = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "5"], { ...tryIo({ interactive: true, ask: async () => "n" }), ...declined.io }), 1);
  assert.deepEqual(world.called("variable", "set"), []);
  assert.deepEqual(world.called("workflow", "run"), []);

  const questions: string[] = [];
  const accepted = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "5"], { ...tryIo({ interactive: true, ask: async (q: string) => { questions.push(q); return "y"; } }), ...accepted.io }), 0, accepted.stderr());
  assert.match(questions[0], /FACTORY_PAUSED=false/);
  assert.equal(world.called("variable", "set").length, 1);
});

test("try with no open pull request says the next one will be reviewed", async (context) => {
  const world = createWorld(adopted({ pulls: [] }));
  context.after(() => world.cleanup());
  const run = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...run.io }), 0, run.stderr());
  assert.match(run.stdout(), /next pull request opened .* will be reviewed/);
  assert.deepEqual(world.called("workflow", "run"), []);
});

test("try runs the daily review in preview mode and points at the run summary", async (context) => {
  const world = createWorld(adopted({ files: { ".github/workflows/mordecai.yml": "x", "factory.yaml": "version: 1\nmodules:\n  scheduledReview: {}\n" } }));
  context.after(() => world.cleanup());
  const run = capture();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...run.io }), 0, run.stderr());
  assert.deepEqual(world.called("workflow", "run"), [
    ["workflow", "run", "mordecai.yml", "--repo", REPO, "-f", "job=daily-review", "-f", "publish=preview"],
  ]);
  assert.match(run.stdout(), /run summary/);
});

test("try defaults to the first enabled module and refuses a disabled one", async (context) => {
  const world = createWorld(adopted());
  context.after(() => world.cleanup());
  const run = capture();
  assert.equal(await tryIt(["--repo", REPO, "--module", "scheduledReview", "--yes"], { ...tryIo(), ...run.io }), 1);
  assert.match(run.stderr(), /scheduledReview is not enabled/);
  assert.throws(() => parseTryArgs(["--pr", "x"]), /number/);
});

test("try for delivery picks an unoffered issue and calls the pilot activation", async (context) => {
  const world = createWorld(adopted({
    files: { ".github/workflows/mordecai.yml": "x", "factory.yaml": "version: 1\nmodules:\n  delivery: {}\n" },
    issues: [
      { number: 2, title: "Offered", url: `https://github.invalid/${REPO}/issues/2`, labels: [{ name: "ready-for-agent" }] },
      { number: 3, title: "Small fix", url: `https://github.invalid/${REPO}/issues/3`, labels: [] },
    ],
  }));
  context.after(() => world.cleanup());
  const activations: string[][] = [];
  const io = { ...tryIo(), activate: (...args: string[]) => { activations.push(args); } };

  const first = capture();
  assert.equal(await tryIt(["--repo", REPO, "--issue", "3", "--yes"], { ...io, ...first.io }), 0, first.stderr());
  assert.match(first.stdout(), /mordecai setup --repo acme\/widgets/);
  assert.deepEqual(activations, []);

  const second = capture();
  assert.equal(await tryIt(["--repo", REPO, "--issue", "3", "--setup-run", "55", "--yes"], { ...io, ...second.io }), 0, second.stderr());
  assert.deepEqual(activations, [[REPO, "3", "55"]]);
  assert.match(second.stdout(), /issues\/3/);

  const offered = capture();
  assert.equal(await tryIt(["--repo", REPO, "--issue", "2", "--yes"], { ...io, ...offered.io }), 1);
  assert.match(offered.stderr(), /#2 is not one of the eligible issues: #3/);
});

// ---- repository detection ----

test("detectRepository reports why gh failed, points at gh auth login, and falls back to the origin remote", () => {
  const gh = (message: string) => () => { throw new Error(message); };
  const origin = (url: string) => () => url;
  assert.equal(detectRepository({ gh: () => '{"nameWithOwner":"acme/widgets"}', origin: origin("") }), "acme/widgets");
  assert.equal(detectRepository({ gh: gh("gh repo failed: boom"), origin: origin("git@github.com:acme/widgets.git") }), "acme/widgets");
  assert.equal(detectRepository({ gh: gh("gh repo failed"), origin: origin("https://github.com/acme/wid.gets") }), "acme/wid.gets");
  assert.equal(githubRepoFromRemote("https://gitlab.com/acme/widgets.git"), undefined);

  assert.throws(
    () => detectRepository({ gh: gh("gh repo failed: To get started with GitHub CLI, please run:  gh auth login"), origin: origin("") }),
    (error: Error) => error instanceof DetectionError && error.message === [
      "gh is not signed in. Run `gh auth login` as an administrator of the repository, then run this command again.",
      "Or pass --repo OWNER/REPO.",
      "gh said: To get started with GitHub CLI, please run: gh auth login",
    ].join("\n"),
  );
  assert.throws(
    () => detectRepository({ gh: gh("gh repo failed: no git remotes found"), origin: origin("") }),
    (error: Error) => /no git remotes found/.test(error.message) && !/gh is not signed in/.test(error.message) && /pass --repo/.test(error.message),
  );
});

test("init and try print the gh failure without the usage block", async () => {
  const defaultRepo = () => detectRepository({ gh: () => { throw new Error("gh repo failed: not logged in"); }, origin: () => "" });
  const initRun = offline({ defaultRepo });
  assert.equal(await init(["--dry-run", "--module", "review"], initRun.io), 2);
  assert.match(initRun.stderr(), /gh is not signed in\. Run `gh auth login` as an administrator of the repository, then run this command again\.\n.*\ngh said: not logged in\n/);
  assert.doesNotMatch(initRun.stderr(), /Usage:/);
  const tryRun = offline({ defaultRepo });
  assert.equal(await tryIt(["--yes"], { ...tryIo(), ...tryRun.io, defaultRepo }), 2);
  assert.match(tryRun.stderr(), /gh is not signed in\. Run `gh auth login` as an administrator of the repository/);
  assert.doesNotMatch(tryRun.stderr(), /Usage:/);
  // A real usage error still prints it.
  const usage = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO], usage.io), 2);
  assert.match(usage.stderr(), /Usage:/);
});

test("the adoption pull request names the real repository in its try step", () => {
  const body = adoptionBody(buildPlan({ repo: REPO, modules: ["review"], runtimeRef: "v1.22.0" }), "explain", []);
  assert.match(body, new RegExp(`Run \`mordecai try --repo ${REPO}\` to see Mordecai work`));
  assert.doesNotMatch(body, /mordecai try --module/);
});

// ---- not signed in: one message for every command, one probe on a dry run ----

const SIGNED_OUT_SAID = "gh said: To get started with GitHub CLI, please run: gh auth login Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.";
// `gh auth status` has its own wording; every other call says "To get started".
const SIGNED_OUT_STATUS_SAID = "gh said: You are not logged into any GitHub hosts. To log in, run: gh auth login";
const signedOut = (repo: string, said = SIGNED_OUT_SAID) =>
  `gh is not signed in. Run \`gh auth login\` as an administrator of ${repo}, then run this command again.\n${said}\n`;

test("any gh call that fails for lack of a sign-in prints the same message, naming the repository", async (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const f = files(context);

  // A real init fails at its first read, which is not repository detection.
  const initRun = offline();
  assert.equal(await init(reviewArgs(f), initRun.io), 2);
  assert.equal(initRun.stderr(), `mordecai init: ${signedOut(REPO, SIGNED_OUT_STATUS_SAID).replace(/\n$/, "")}\n`);
  assert.doesNotMatch(initRun.stderr(), /Usage:/);
  assert.deepEqual(world.called("secret"), [], "nothing was changed");

  const tryRun = offline();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...tryRun.io }), 2);
  assert.equal(tryRun.stderr(), `mordecai try: ${signedOut(REPO).replace(/\n$/, "")}\n`);

  // Detection (no --repo, no github remote) says it too, with the way out.
  const detect = offline({ defaultRepo: () => detectRepository({ origin: () => "" }) });
  assert.equal(await init(["--dry-run", "--module", "review"], detect.io), 2);
  assert.match(detect.stderr(), /^mordecai init: gh is not signed in\. Run `gh auth login` as an administrator of the repository, then run this command again\.\nOr pass --repo OWNER\/REPO\.\ngh said: To get started/);
});

test("a dry run says when a real run could not start, and still exits 0", async (context) => {
  const out = createWorld({ signedOut: true });
  context.after(() => out.cleanup());
  const run = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], run.io), 0, run.stderr());
  assert.match(run.stdout(), new RegExp(`nothing was changed\\.\ngh: not signed in\\. A real run needs \`gh auth login\` as an administrator of ${REPO}\\.\ngh said: `));
  assert.deepEqual(out.calls(), [["auth", "status"]]);
  assert.match(run.stdout(), /\ngh said: You are not logged into any GitHub hosts\. To log in, run: gh auth login\n\n/);
  assert.equal(run.stdout().match(/gh said:/g)?.length, 1, "only the first line of what gh said");
  out.cleanup();

  const ready = createWorld();
  context.after(() => ready.cleanup());
  const again = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], again.io), 0, again.stderr());
  assert.doesNotMatch(again.stdout(), /not signed in|gh said/);
  assert.equal(ready.called("auth", "status").length, 1);
});

test("a fake world whose setup throws leaves no directory and no PATH change behind", (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "mordecai-init-leak-"));
  const saved = { TMPDIR: process.env.TMPDIR, PATH: process.env.PATH };
  context.after(() => {
    process.env.TMPDIR = saved.TMPDIR;
    if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
    rmSync(scratch, { recursive: true, force: true });
  });
  process.env.TMPDIR = scratch;
  // A path with a NUL byte makes the seeding step throw after the directory exists.
  assert.throws(() => createWorld({ files: { "bad\0name": "x" } }));
  assert.deepEqual(readdirSync(scratch), []);
  assert.equal(process.env.PATH, saved.PATH);
});

// ---- H1: the default release is the newest tag ----

test("without --runtime-ref init pins the newest release that accepts workflow_call, says so, and uses it for the pin and the plan", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);

  const calls: string[][] = [];
  const dry = offline({ git: remoteGit({ "v1.22.0": SHA, "v1.21.0": "e".repeat(40) }, undefined, calls) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], dry.io), 0, dry.stderr());
  assert.equal(dry.stderr(), "pinning v1.22.0 (newest release)\n");
  assert.match(dry.stdout(), new RegExp(`pinned to Mordecai v1\\.22\\.0 \\(commit ${SHA}\\)`));
  assert.match(dry.stdout(), /Mordecai v1\.22\.0 · factory\.yaml v1/);
  assert.doesNotMatch(dry.stdout(), /v1\.6\.0/, "the package version is not the release");
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["ls-remote", "--tags"]], "one lookup of the tags");

  const real = offline({ git: remoteGit({ "v1.22.0": SHA }, undefined, calls) });
  const args = reviewArgs(f).filter((arg, index, all) => arg !== "--runtime-ref" && all[index - 1] !== "--runtime-ref");
  assert.equal(await init(args, real.io), 0, real.stderr());
  assert.equal(real.stderr(), "pinning v1.22.0 (newest release)\n");
  assert.ok(world.show("mordecai/adopt", ".github/workflows/mordecai.yml").includes(`@${SHA} # v1.22.0`));

  // An explicit ref is taken as given: its commit is looked up, and nothing is said about newer releases.
  const looked: string[][] = [];
  const explicit = offline({ git: remoteGit({ "v1.5.0": SHA }, undefined, looked) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--runtime-ref", "v1.5.0"], explicit.io), 0, explicit.stderr());
  assert.equal(explicit.stderr(), "");
  assert.match(explicit.stdout(), /pinned to Mordecai v1\.5\.0/);
  assert.deepEqual(looked.map((args) => args[2]), ["refs/tags/v1.5.0^{}"]);
});

test("init says how to pin by hand when the newest release cannot be looked up", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const run = offline({ git: () => ({ status: 1, stdout: "", stderr: "offline" }) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], run.io), 2);
  assert.equal(run.stderr(), `mordecai init: Pin a commit: mordecai init --sha <a commit of ${SLUG} that includes modular adoption> --runtime PATH (could not look up the newest Mordecai release: git ls-remote https://github.com/${SLUG} failed: offline)\n`);
  assert.doesNotMatch(run.stderr(), /Usage:/);
});

// ---- K5: init pins like sync does, and refuses a pin that cannot be called, before any write ----

const REFUSED = (label: string, release = "") =>
  `mordecai init: ${label} predates callable workflows (factory-reviewer.yml lack a workflow_call trigger). Pin a commit that has them: --sha <commit> --runtime PATH${release}\n`;

test("init --dry-run refuses a pin that does not accept workflow_call, exit 2, like a real run (a signed-out gh is only a warning)", async (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const uncallable = callableFetch({ uncallable: ["factory-reviewer.yml"] });
  const dry = offline({ git: remoteGit({ "v1.6.0": SHA }), fetch: uncallable.fetch });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--runtime-ref", "v1.6.0"], dry.io), 2);
  assert.equal(dry.stderr(), REFUSED(`v1.6.0 (${SHA})`));
  assert.equal(dry.stdout(), "", "no plan is printed for a pin that cannot work");
  assert.deepEqual(uncallable.urls, [rawUrl(SHA, "factory-reviewer.yml")]);
  assert.deepEqual(world.calls(), [], "it did not even ask gh");

  // --sha is checked the same way, with the same words.
  const bySha = offline({ fetch: uncallable.fetch });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--sha", SHA], bySha.io), 2);
  assert.ok(bySha.stderr().endsWith(REFUSED(SHA)), bySha.stderr());
});

test("a real init refuses an uncallable pin before it changes anything", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline({ fetch: callableFetch({ uncallable: ["factory-reviewer.yml"] }).fetch });
  assert.equal(await init(reviewArgs(f), run.io), 2);
  assert.equal(run.stderr(), REFUSED(`v1.6.0 (${SHA})`));
  for (const write of [["secret", "set"], ["variable", "set"], ["pr", "create"], ["repo", "clone"]]) assert.deepEqual(world.called(...write), [], `${write.join(" ")} must not run`);
  assert.deepEqual(world.branches(), ["main"]);
});

test("the refusal names --runtime-ref <tag> only when an older release does accept workflow_call", async () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  // v1.5.0 is callable, v1.6.0 (the one asked for) is not.
  const fetch = async (url: string) => ({ ok: true, status: 200, text: async () => (url.includes(`/${a}/`) ? "on:\n  workflow_call:\n" : "on:\n  push:\n") });
  const withRelease = offline({ git: remoteGit({ "v1.6.0": b, "v1.5.0": a }), fetch });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--runtime-ref", "v1.6.0"], withRelease.io), 2);
  assert.equal(withRelease.stderr(), REFUSED(`v1.6.0 (${b})`, " or --runtime-ref v1.5.0"));

  const none = offline({ git: remoteGit({ "v1.6.0": b }), fetch: callableFetch({ uncallable: ["factory-reviewer.yml"] }).fetch });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--runtime-ref", "v1.6.0"], none.io), 2);
  assert.equal(none.stderr(), REFUSED(`v1.6.0 (${b})`));
});

test("with no release that accepts workflow_call init says to pin a commit, with the command it would run", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const run = offline({ git: remoteGit({ "v1.22.0": SHA }, "9".repeat(40)), fetch: callableFetch({ uncallable: ["factory-reviewer.yml"] }).fetch });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], run.io), 2);
  assert.equal(run.stderr(), `mordecai init: Pin a commit: mordecai init --sha <a commit of ${SLUG} that includes modular adoption> --runtime PATH (no Mordecai release accepts workflow_call yet; newest: v1.22.0)\n`);
  assert.doesNotMatch(run.stderr(), /Usage:|--runtime-ref|--upgrade|current main/);
});

test("a pin nobody could fetch is `could not verify`; --no-verify-pin skips the check with a note", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const unreachable = offline({ fetch: callableFetch({ fail: "ECONNRESET" }).fetch });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--sha", SHA], unreachable.io), 2);
  assert.equal(unreachable.stderr().split("\n").at(-2), `mordecai init: could not verify that ${SHA} accepts workflow_call (${rawUrl(SHA, "factory-reviewer.yml")}: ECONNRESET); pass --runtime PATH, or --no-verify-pin to skip`);

  const skipped = offline({ fetch: noFetch(context) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--sha", SHA, "--no-verify-pin"], skipped.io), 0, skipped.stderr());
  assert.match(skipped.stderr(), new RegExp(`note: ${SHA} was not checked for workflow_call \\(--no-verify-pin\\)`));
});

test("init --sha with --runtime checks the commit in the checkout; the pull request body states the exact pin", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const checkout = mkdtempSync(join(tmpdir(), "mordecai-init-runtime-"));
  context.after(() => rmSync(checkout, { recursive: true, force: true }));
  const run = (...argv: string[]) => { const result = spawnSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...argv], { encoding: "utf8", env: cleanEnv() }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  run("init", "--quiet");
  mkdirSync(join(checkout, ".github/workflows"), { recursive: true });
  writeFileSync(join(checkout, ".github/workflows/factory-reviewer.yml"), "on: push\n");
  run("add", "-A"); run("commit", "--quiet", "-m", "old");
  const old = run("rev-parse", "HEAD");
  writeFileSync(join(checkout, ".github/workflows/factory-reviewer.yml"), "on: [push, workflow_call]\n");
  run("add", "-A"); run("commit", "--quiet", "-m", "new");
  const tip = run("rev-parse", "HEAD");
  const args = reviewArgs(f).filter((arg, index, all) => arg !== "--runtime-ref" && all[index - 1] !== "--runtime-ref");

  // An untagged commit, found callable in the checkout (an inline `on: [..]` list counts); no network at all.
  const live = offline({ git: remoteGit({}), fetch: noFetch(context) });
  assert.equal(await init([...args, "--sha", tip, "--runtime", checkout], live.io), 0, live.stderr());
  assert.equal(live.stderr(), "");
  assert.match(world.state().createdBody, new RegExp(`pinned to Mordecai commit ${tip} \\(untagged commit\\)`));
  assert.ok(world.show("mordecai/adopt", ".github/workflows/mordecai.yml").includes(`@${tip}\n`));
  assert.equal(world.state().variables.FACTORY_RUNTIME_SHA, tip);

  // The old commit does not accept workflow_call.
  const refused = offline({ git: remoteGit({}), fetch: noFetch(context) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--sha", old, "--runtime", checkout], refused.io), 2);
  // With --runtime the message names the next command: the newest callable commit the checkout has.
  assert.equal(refused.stderr(), `mordecai init: ${old} predates callable workflows (factory-reviewer.yml lack a workflow_call trigger). The newest callable commit in ${checkout} is ${tip} (${run("branch", "--show-current")}); run again with --sha ${tip}\n`);

  // A tag in the checkout names the commit and the body says both.
  run("tag", "v3.0.0");
  const tagged = offline({ git: remoteGit({}), fetch: noFetch(context) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--sha", tip, "--runtime", checkout], tagged.io), 0, tagged.stderr());
  assert.match(tagged.stdout(), new RegExp(`pinned to Mordecai v3\\.0\\.0 \\(commit ${tip}\\)`));
});

test("a repository that records another FACTORY_RUNTIME_SHA is not silently re-pinned", async (context) => {
  const other = "e".repeat(40);
  const world = createWorld({ variables: { FACTORY_RUNTIME_SHA: other } });
  context.after(() => world.cleanup());
  const f = files(context);
  // An explicit pin that differs from the recorded one is an error that says how to keep the recorded one.
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 1);
  assert.equal(run.stderr(), `mordecai init: ${REPO} already has FACTORY_RUNTIME_SHA=${other}, not ${SHA}; pin that commit with --sha ${other}, or update the variable first\n`);
  assert.deepEqual(world.called("secret", "set"), []);
  // Without an explicit pin the recorded one is kept, and checked like any other.
  const keep = offline({ fetch: callableFetch().fetch });
  assert.equal(await init(["--repo", REPO, "--module", "review", "--app-id", "42", "--key-file", f.pem, "--model-key-file", f.model], keep.io), 0, keep.stderr());
  assert.ok(world.show("mordecai/adopt", ".github/workflows/mordecai.yml").includes(`@${other}\n`));
});

// ---- H3: an existing factory.yaml is kept, and the preview says so ----

const KEPT = "factory.yaml exists; init keeps it unchanged. review is already enabled";
const filesListed = (text: string) => text.slice(text.indexOf("with these files:"), text.indexOf("Pull request body:")).split("\n").map((line) => line.trim()).filter((line) => /\.ya?ml$/.test(line));

test("a dry run says an existing factory.yaml is kept and leaves it out of the file list", async (context) => {
  const onBranch = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  review: {}\n" } });
  context.after(() => onBranch.cleanup());
  const run = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], run.io), 0, run.stderr());
  assert.match(run.stdout(), new RegExp(`nothing was changed\\.\\n${KEPT}\\n`));
  assert.deepEqual(filesListed(run.stdout()), [".github/workflows/mordecai.yml"]);
  assert.match(run.stdout(), /- `factory\.yaml` is already in the repository; this pull request does not touch it\./);
  assert.doesNotMatch(run.stdout(), /adds the two files/);
  onBranch.cleanup();

  // Nothing there: both files are added, and nothing is said.
  const empty = createWorld();
  context.after(() => empty.cleanup());
  const fresh = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], fresh.io), 0, fresh.stderr());
  assert.doesNotMatch(fresh.stdout(), /exists; init keeps it/);
  assert.deepEqual(filesListed(fresh.stdout()), ["factory.yaml", ".github/workflows/mordecai.yml"]);
});

test("a dry run finds factory.yaml in the working tree even when gh is signed out, and flags a legacy one", async (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const cwd = mkdtempSync(join(tmpdir(), "mordecai-init-wt-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));

  writeFileSync(join(cwd, "factory.yaml"), "version: 1\nmodules:\n  review: {}\n");
  const kept = offline({ cwd });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], kept.io), 0, kept.stderr());
  assert.match(kept.stdout(), new RegExp(`\\n${KEPT}\\n`));
  assert.deepEqual(filesListed(kept.stdout()), [".github/workflows/mordecai.yml"]);

  writeFileSync(join(cwd, "factory.yaml"), LEGACY_YAML);
  // A dry run behaves like the real run: exit 1 with the convert message, no plan body.
  const legacy = offline({ cwd });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], legacy.io), 1, legacy.stderr());
  assert.ok(legacy.stderr().endsWith("factory.yaml in the working tree has no `version: 1` line, and this release reads only version 1: init keeps it unchanged; rewrite it as a version 1 file (docs/reference/factory-yaml.md) first.\n"), legacy.stderr());
  assert.doesNotMatch(legacy.stderr(), /Usage:/);
  assert.equal(legacy.stdout(), "", "no plan, no pull request body");

  // Exactly what the real run says and returns for the same file.
  writeFileSync(join(cwd, "factory.yaml"), LEGACY_YAML);
  const onBranch = createWorld({ files: { "factory.yaml": LEGACY_YAML } });
  context.after(() => onBranch.cleanup());
  const f = files(context);
  const real = offline();
  assert.equal(await init(reviewArgs(f), real.io), 1);
  // The same words, each naming where the file was found.
  assert.equal(legacy.stderr().replace("in the working tree", "on main"), real.stderr());
});

test("a dry run refuses a factory.yaml that lacks a chosen module before printing any plan, and gives the lines to add", async (context) => {
  const world = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  review: {}\n" } });
  context.after(() => world.cleanup());
  const run = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--module", "scheduledReview"], run.io), 2);
  // (the pin is looked up first, so a "pinning ..." note may precede the message; no plan is printed)
  assert.ok(run.stderr().endsWith("mordecai init: factory.yaml exists and does not enable scheduledReview. Add this under modules, then run mordecai init again:\n  scheduledReview: {}\n"), run.stderr());
  assert.doesNotMatch(run.stderr(), /Usage:/);
  assert.equal(run.stdout(), "", "the plan never lists a module factory.yaml does not enable");
  // Every missing module is named, with its line.
  const both = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "scheduledReview", "--module", "delivery"], both.io), 2);
  assert.ok(both.stderr().endsWith("mordecai init: factory.yaml exists and does not enable scheduledReview, delivery. Add this under modules, then run mordecai init again:\n  scheduledReview: {}\n  delivery: {}\n"), both.stderr());
  assert.equal(both.stdout(), "");
  // The working tree counts as well as the default branch.
  const cwd = mkdtempSync(join(tmpdir(), "mordecai-init-wt-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "factory.yaml"), "version: 1\nmodules:\n  scheduledReview: {}\n");
  const local = offline({ cwd });
  world.update((state) => { delete state.files["factory.yaml"]; });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], local.io), 2);
  assert.match(local.stderr(), /(?:^|\n)mordecai init: factory\.yaml exists and does not enable review\./);
  assert.equal(local.stdout(), "");
});

test("a real run says it keeps an existing factory.yaml and the pull request body does not claim to add it", async (context) => {
  const world = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  review: {}\n" } });
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 0, run.stderr());
  assert.ok(run.stdout().includes(`${KEPT}\n`), run.stdout());
  assert.match(world.state().createdBody, /- `factory\.yaml` is already in the repository; this pull request does not touch it\./);
  assert.doesNotMatch(world.state().createdBody, /the modules above and nothing else/);
});

// The explanation of a kept factory.yaml is what that file enables, never what this command line asked for.
const WIDER_YAML = "version: 1\nmodules:\n  review: {}\n  scheduledReview: {}\n";
const enabledLine = (text: string, module: string) => new RegExp(`^${module}\\s+enabled`, "m").test(text);

test("a kept factory.yaml is explained from the file: a module it enables is never reported as disabled (dry run and real run)", async (context) => {
  const world = createWorld({ files: { "factory.yaml": WIDER_YAML } });
  context.after(() => world.cleanup());
  const dry = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], dry.io), 0, dry.stderr());
  assert.ok(enabledLine(dry.stdout(), "review"), dry.stdout());
  assert.ok(enabledLine(dry.stdout(), "scheduledReview"), "scheduledReview is enabled in the kept file");
  assert.doesNotMatch(dry.stdout(), /^scheduledReview\s+disabled/m);

  const f = files(context);
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 0, run.stderr());
  const body = world.state().createdBody;
  assert.ok(enabledLine(body, "scheduledReview"), body);
  assert.doesNotMatch(body, /^scheduledReview\s+disabled/m);

  // The plan carries the text, only when the file is kept; a new file is still explained from the chosen modules.
  const kept = buildPlan({ repo: REPO, modules: ["review"], runtimeRef: "v1.22.0", keepsFactoryYaml: true, existingYaml: WIDER_YAML });
  assert.equal(kept.existingYaml, WIDER_YAML);
  assert.equal(buildPlan({ repo: REPO, modules: ["review"], runtimeRef: "v1.22.0", existingYaml: WIDER_YAML }).existingYaml, undefined);
});

// ---- H15: what gh says is shown, except next to a secret ----

test("an auth failure on `secret set` never repeats what gh said; other calls do", async (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const secret = () => runGh(["secret", "set", "FACTORY_APP_KEY", "--env", "factory-publish", "--repo", REPO], "SECRETVALUE");
  assert.throws(secret, (error: Error) => error instanceof GhAuthError && !error.message.includes("gh said:") && error.message.startsWith("gh is not signed in. Run `gh auth login` as an administrator of acme/widgets"));
  assert.throws(() => runGh(["variable", "list", "--repo", REPO]), (error: Error) => error instanceof GhAuthError && /\ngh said: To get started/.test(error.message));
});

test("gh's own wordings of 'not signed in' are all recognised, and ordinary failures are not", () => {
  for (const said of [
    "HTTP 401: Bad credentials (https://api.github.com/user)", "gh: HTTP 401", "bad credentials", "Bad Credentials",
    "To get started with GitHub CLI, please run:  gh auth login", "You are not logged into any GitHub hosts", "not signed in",
    "authentication required", "authentication failed", "this command requires authentication",
  ]) assert.equal(isAuthFailure(said), true, said);
  for (const said of ["HTTP 404: Not Found", "HTTP 403: Resource not accessible by integration", "rate limit exceeded", "", undefined]) {
    assert.equal(isAuthFailure(said), false, String(said));
  }
});

// ---- the fake gh keeps secrets per app and stamps updatedAt from a settable clock ----

test("the fake gh lists only the secrets of the app asked for, and every init and doctor listing asks for Actions", async (context) => {
  const world = createWorld({
    environments: { "factory-publish": { custom: true, policies: [{ name: "main", type: "branch" }] } },
    secrets: { repo: ["ACTIONS_ONE", { name: "DEPENDABOT_ONE", app: "dependabot" }], "factory-publish": ["FACTORY_APP_KEY"] },
    variables: { FACTORY_APP_ID: "42" },
  });
  context.after(() => world.cleanup());
  const gh = (...args: string[]) => spawnSync("gh", args, { encoding: "utf8", env: cleanEnv() });
  const names = (...args: string[]) => JSON.parse(gh("secret", "list", "--repo", REPO, "--json", "name,updatedAt", ...args).stdout).map((entry: { name: string }) => entry.name);
  assert.deepEqual(names("--app", "actions"), ["ACTIONS_ONE"]);
  assert.deepEqual(names("--app", "dependabot"), ["DEPENDABOT_ONE"]);
  assert.deepEqual(names(), ["ACTIONS_ONE"], "gh lists Actions secrets unless told otherwise");
  assert.deepEqual(names("--app", "actions", "--env", "factory-publish"), ["FACTORY_APP_KEY"]);
  assert.equal(gh("secret", "list", "--repo", REPO, "--app", "dependabot", "--env", "factory-publish").status, 1, "environment secrets are Actions only");
  assert.equal(gh("secret", "list", "--repo", REPO, "--app", "nope").status, 1);

  // updatedAt comes from the clock at the time of the write, and a stamp can be set for one entry.
  const stamps = () => Object.fromEntries(JSON.parse(gh("variable", "list", "--repo", REPO, "--json", "name,value,updatedAt").stdout).map((entry: { name: string; updatedAt: string }) => [entry.name, entry.updatedAt]));
  assert.equal(stamps().FACTORY_APP_ID, "2026-01-01T00:00:00Z");
  world.update((state) => { state.clock = "2026-06-01T12:00:00Z"; });
  gh("variable", "set", "FACTORY_MODEL", "--repo", REPO, "--body", "x/y");
  assert.deepEqual(stamps(), { FACTORY_APP_ID: "2026-01-01T00:00:00Z", FACTORY_MODEL: "2026-06-01T12:00:00Z" });
  const set = spawnSync("gh", ["secret", "set", "FACTORY_REVIEW_KEY", "--repo", REPO, "--env", "factory-publish"], { input: "v", encoding: "utf8", env: cleanEnv() });
  assert.equal(set.status, 0, set.stderr);
  const listed = JSON.parse(gh("secret", "list", "--repo", REPO, "--app", "actions", "--env", "factory-publish", "--json", "name,updatedAt").stdout);
  assert.deepEqual(Object.fromEntries(listed.map((entry: { name: string; updatedAt: string }) => [entry.name, entry.updatedAt])),
    { FACTORY_APP_KEY: "2026-01-01T00:00:00Z", FACTORY_REVIEW_KEY: "2026-06-01T12:00:00Z" });
  world.update((state) => { state.stamps["variable/FACTORY_APP_ID"] = "2027-01-01T00:00:00Z"; });
  assert.equal(stamps().FACTORY_APP_ID, "2027-01-01T00:00:00Z");

  // A real run and a dry run list secrets for Actions explicitly, every time.
  const fresh = createWorld({ environments: { "factory-publish": { custom: true, policies: [{ name: "main", type: "branch" }] } },
    secrets: { "factory-publish": [{ name: "FACTORY_APP_KEY", app: "dependabot" }] }, variables: { FACTORY_APP_ID: "42" } });
  context.after(() => fresh.cleanup());
  const run = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], run.io), 0, run.stderr());
  const lists = fresh.called("secret", "list");
  assert.ok(lists.length > 0);
  for (const call of lists) assert.equal(call[call.indexOf("--app") + 1], "actions", JSON.stringify(call));
  // The only FACTORY_APP_KEY is a dependabot one, so the App is not configured and the dry run still asks for it.
  assert.match(run.stdout(), /Inputs still needed for a real run: --app-id ID --key-file PATH \(or --create-app\), --model-key-file PATH/);
});

// ---- H18: the fake gh implements the --jq forms it is asked for and refuses the rest ----

test("the fake gh answers --jq .field and --jq '.[0].field', and fails loudly for any other expression", (context) => {
  const world = createWorld({ labels: ["first", "second"] });
  context.after(() => world.cleanup());
  const gh = (...args: string[]) => spawnSync("gh", args, { encoding: "utf8", env: cleanEnv() });
  const field = gh("api", `repos/${REPO}`, "--jq", ".default_branch");
  assert.deepEqual([field.status, field.stdout], [0, "main\n"]);
  const first = gh("api", `repos/${REPO}/labels`, "--jq", ".[0].name");
  assert.deepEqual([first.status, first.stdout], [0, "first\n"]);
  const missing = gh("api", `repos/${REPO}/labels`, "--jq", ".[5].name");
  assert.deepEqual([missing.status, missing.stdout], [0, "null\n"]);
  for (const expression of [".[] | .name", ".default_branch | length", "map(.name)", ".a.b", ".[0]"]) {
    const refused = gh("api", `repos/${REPO}`, "--jq", expression);
    assert.equal(refused.status, 1, expression);
    assert.match(refused.stderr, /unsupported --jq expression/, expression);
    assert.equal(refused.stdout, "", expression);
  }
});

// ---- review round 5: --sha is verified on raw.githubusercontent.com, a real run probes gh first, the dry run says what is missing ----

test("init --sha without --runtime is verified on raw.githubusercontent.com and says so in one line, in a dry run and a real run", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const fetched = callableFetch();
  const dry = offline({ fetch: fetched.fetch });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--sha", SHA], dry.io), 0, dry.stderr());
  assert.equal(dry.stderr(), `verified ${SHA} accepts workflow_call (raw.githubusercontent.com)\n`);
  assert.deepEqual(fetched.urls, [rawUrl(SHA, "factory-reviewer.yml")], "the commit was really looked up");

  const real = callableFetch();
  const run = offline({ fetch: real.fetch });
  const args = reviewArgs(f).filter((arg, index, all) => arg !== "--runtime-ref" && all[index - 1] !== "--runtime-ref");
  assert.equal(await init([...args, "--sha", SHA], run.io), 0, run.stderr());
  assert.equal(run.stderr(), `verified ${SHA} accepts workflow_call (raw.githubusercontent.com)\n`, "sync, called with that pin, does not repeat it");
  assert.deepEqual(real.urls, [rawUrl(SHA, "factory-reviewer.yml")], "checked once");

  // --no-verify-pin is the only way out, and then nothing claims it was verified.
  const skipped = offline({ fetch: noFetch(context) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--sha", SHA, "--no-verify-pin"], skipped.io), 0);
  assert.equal(skipped.stderr(), `note: ${SHA} was not checked for workflow_call (--no-verify-pin)\n`);
});

test("a real run asks gh whether it is signed in before it reads anything, and stops with the same message, exit 2, nothing changed", async (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline({ fetch: noFetch(context) });
  assert.equal(await init(reviewArgs(f), run.io), 2);
  assert.deepEqual(world.calls(), [["auth", "status"]], "the sign-in probe is the first and only gh call");
  assert.equal(run.stderr(), `mordecai init: ${signedOut(REPO, SIGNED_OUT_STATUS_SAID).replace(/\n$/, "")}\n`);
  assert.doesNotMatch(run.stderr(), /Usage:/);
  assert.deepEqual(world.branches(), ["main"]);

  // Signed in: the probe passes and the run goes on to its reads.
  const ready = createWorld();
  context.after(() => ready.cleanup());
  const again = offline();
  assert.equal(await init(reviewArgs(f), again.io), 0, again.stderr());
  assert.deepEqual(ready.calls()[0], ["auth", "status"]);
});

test("a dry run lists the inputs a real run would still need, and only the missing ones", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const needed = async (...more: string[]) => {
    const run = offline();
    assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", ...more], run.io), 0, run.stderr());
    return run.stdout().split("\n").filter((line) => line.startsWith("Inputs still needed"));
  };
  const line = (text: string) => [`Inputs still needed for a real run: ${text}`];
  // Files the command line names are looked for: one that is there is no longer needed, one that is not is still needed.
  const [key, model] = [join(world.dir, "k.pem"), join(world.dir, "m.key")];
  writeFileSync(key, "key");
  writeFileSync(model, "model");
  const missing = join(world.dir, "absent.pem");
  assert.deepEqual(await needed(), line("--app-id ID --key-file PATH (or --create-app), --model-key-file PATH"));
  assert.deepEqual(await needed("--app-id", "42"), line("--key-file PATH, --model-key-file PATH"));
  assert.deepEqual(await needed("--key-file", key), line("--app-id ID (or --create-app), --model-key-file PATH"));
  assert.deepEqual(await needed("--create-app"), line("--key-file PATH, --model-key-file PATH"));
  assert.deepEqual(await needed("--create-app", "--key-file", missing), line("--model-key-file PATH"), "--create-app writes the key file itself");
  assert.deepEqual(await needed("--app-id", "42", "--key-file", key), line("--model-key-file PATH"));
  assert.deepEqual(await needed("--app-id", "42", "--key-file", key, "--model-key-file", model), [], "nothing missing, nothing said");
  assert.deepEqual(await needed("--app-id", "42", "--key-file", missing, "--model-key-file", model), line(`--key-file PATH (${missing} does not exist)`));
  assert.deepEqual(await needed("--app-id", "42", "--key-file", key, "--model-key-file", missing), line(`--model-key-file PATH (${missing} does not exist)`));
  assert.deepEqual(await needed("--key-file", missing), line(`--app-id ID (or --create-app), --key-file PATH (${missing} does not exist), --model-key-file PATH`));
});

test("a dry run leaves out the inputs the repository already has, and says `(if not already configured)` when gh cannot tell", async (context) => {
  const dry = ["--dry-run", "--repo", REPO, "--module", "review"];
  const needed = async (...more: string[]) => {
    const run = offline();
    assert.equal(await init([...dry, ...more], run.io), 0, run.stderr());
    return run.stdout().split("\n").filter((line) => line.startsWith("Inputs still needed"));
  };

  // The App is set up (its ID variable and its key secret in factory-publish): no App inputs. The model key is not.
  const app = createWorld({ variables: { FACTORY_APP_ID: "42" }, secrets: { "factory-publish": ["FACTORY_APP_KEY"] }, environments: { "factory-publish": { custom: true, policies: [] }, "factory-model": { custom: true, policies: [] } } });
  context.after(() => app.cleanup());
  assert.deepEqual(await needed(), ["Inputs still needed for a real run: --model-key-file PATH"]);
  app.cleanup();

  // The model secret exists in factory-model: no --model-key-file. The App is not.
  const model = createWorld({ secrets: { "factory-model": ["OPENCODE_API_KEY"] }, environments: { "factory-publish": { custom: true, policies: [] }, "factory-model": { custom: true, policies: [] } } });
  context.after(() => model.cleanup());
  assert.deepEqual(await needed(), ["Inputs still needed for a real run: --app-id ID --key-file PATH (or --create-app)"]);
  const key = join(model.dir, "k.pem");
  writeFileSync(key, "key");
  assert.deepEqual(await needed("--app-id", "42", "--key-file", key), [], "nothing missing, nothing said");
  model.cleanup();

  // A key secret without the ID variable (or the other way round) is not an App.
  const half = createWorld({ variables: { FACTORY_APP_ID: "42" }, secrets: { "factory-model": ["OPENCODE_API_KEY"] }, environments: { "factory-publish": { custom: true, policies: [] }, "factory-model": { custom: true, policies: [] } } });
  context.after(() => half.cleanup());
  assert.deepEqual(await needed(), ["Inputs still needed for a real run: --app-id ID --key-file PATH (or --create-app)"], "the ID variable alone is not the App: its key is missing");
  half.cleanup();

  // Everything configured: the line is gone.
  const all = createWorld({ variables: { FACTORY_APP_ID: "42" }, secrets: { "factory-publish": ["FACTORY_APP_KEY"], "factory-model": ["OPENCODE_API_KEY"] }, environments: { "factory-publish": { custom: true, policies: [] }, "factory-model": { custom: true, policies: [] } } });
  context.after(() => all.cleanup());
  assert.deepEqual(await needed(), []);
  all.cleanup();

  // Signed out, gh cannot say: everything is listed, and the line says that it may already be set up.
  const out = createWorld({ signedOut: true });
  context.after(() => out.cleanup());
  assert.deepEqual(await needed(), ["Inputs still needed for a real run (if not already configured): --app-id ID --key-file PATH (or --create-app), --model-key-file PATH"]);
});

test("a dry run plans the pin the repository records, like a real run, and names its release", async (context) => {
  const other = "e".repeat(40);
  const world = createWorld({ variables: { FACTORY_RUNTIME_SHA: other } });
  context.after(() => world.cleanup());
  const tags = { "v1.22.0": SHA, "v1.20.0": other };
  const dryArgs = ["--dry-run", "--repo", REPO, "--module", "review"];

  // The recorded pin wins over the newest release; the release list names it.
  const fetched = callableFetch();
  const dry = offline({ git: remoteGit(tags), fetch: fetched.fetch });
  assert.equal(await init(dryArgs, dry.io), 0, dry.stderr());
  assert.match(dry.stdout(), new RegExp(`pinned to Mordecai v1\\.20\\.0 \\(commit ${other}\\)`));
  assert.match(dry.stdout(), /Mordecai v1\.20\.0 · factory\.yaml v1/);
  assert.doesNotMatch(dry.stdout(), new RegExp(SHA));
  assert.doesNotMatch(dry.stderr(), /pinning/, "a recorded pin is not `the newest release`");
  assert.deepEqual(fetched.urls, [rawUrl(other, "factory-reviewer.yml")], "and it is checked like any other pin");

  // Not a release: the commit, untagged.
  const untagged = offline({ git: remoteGit({ "v1.22.0": SHA }) });
  assert.equal(await init(dryArgs, untagged.io), 0, untagged.stderr());
  assert.match(untagged.stdout(), new RegExp(`pinned to Mordecai commit ${other} \\(untagged commit\\)`));

  // An explicit pin on the command line replaces it, in the plan as in a real run.
  const explicit = offline({ git: remoteGit(tags) });
  assert.equal(await init([...dryArgs, "--runtime-ref", "v1.22.0"], explicit.io), 0, explicit.stderr());
  assert.match(explicit.stdout(), new RegExp(`pinned to Mordecai v1\\.22\\.0 \\(commit ${SHA}\\)`));

  // A signed-out gh cannot say what is recorded: the newest release is planned, with the usual warning.
  const out = createWorld({ signedOut: true });
  context.after(() => out.cleanup());
  const blind = offline({ git: remoteGit(tags) });
  assert.equal(await init(dryArgs, blind.io), 0, blind.stderr());
  assert.match(blind.stdout(), new RegExp(`pinned to Mordecai v1\\.22\\.0 \\(commit ${SHA}\\)`));
  assert.match(blind.stdout(), /gh: not signed in/);
});

test("a recorded pin names its release in the plan, the pull request and the caller, from the release list or the --runtime checkout", async (context) => {
  const other = "e".repeat(40);
  const world = createWorld({ variables: { FACTORY_RUNTIME_SHA: other } });
  context.after(() => world.cleanup());
  const f = files(context);
  const bare = ["--repo", REPO, "--module", "review", "--app-id", "42", "--key-file", f.pem, "--model-key-file", f.model];
  const run = offline({ git: remoteGit({ "v1.22.0": SHA, "v1.20.0": other }) });
  assert.equal(await init(bare, run.io), 0, run.stderr());
  assert.ok(world.show("mordecai/adopt", ".github/workflows/mordecai.yml").includes(`@${other} # v1.20.0`));
  assert.match(world.state().createdBody, new RegExp(`pinned to Mordecai v1\\.20\\.0 \\(commit ${other}\\)`));
  assert.equal(world.state().variables.FACTORY_RUNTIME_SHA, other);

  // With --runtime the checkout answers (`git tag --points-at`), and the remote's list is not asked.
  const checkout = mkdtempSync(join(tmpdir(), "mordecai-init-recorded-"));
  context.after(() => rmSync(checkout, { recursive: true, force: true }));
  const git = (...argv: string[]) => { const result = spawnSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...argv], { encoding: "utf8", env: cleanEnv() }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git("init", "--quiet");
  mkdirSync(join(checkout, ".github/workflows"), { recursive: true });
  writeFileSync(join(checkout, ".github/workflows/factory-reviewer.yml"), "on: [workflow_call]\n");
  git("add", "-A"); git("commit", "--quiet", "-m", "callable"); git("tag", "v3.0.0");
  const tip = git("rev-parse", "HEAD");
  const local = createWorld({ variables: { FACTORY_RUNTIME_SHA: tip } });
  context.after(() => local.cleanup());
  const asked: string[][] = [];
  const viaCheckout = offline({ git: remoteGit({}, undefined, asked), fetch: noFetch(context) });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review", "--runtime", checkout], viaCheckout.io), 0, viaCheckout.stderr());
  assert.match(viaCheckout.stdout(), new RegExp(`pinned to Mordecai v3\\.0\\.0 \\(commit ${tip}\\)`));
  assert.deepEqual(asked.filter((args) => args[0] === "ls-remote"), [], "the remote was not asked");
});

// ---- a kept factory.yaml that lacks a module: the next command depends on whether the workflow exists ----

test("a factory.yaml that does not enable a module says to run `mordecai sync` when the workflow exists, `mordecai init` when it does not", async (context) => {
  const lacking = "version: 1\nmodules:\n  scheduledReview: {}\n";
  const message = (command: string) => `mordecai init: factory.yaml exists and does not enable review. Add this under modules, then run ${command} again:\n  review: {}\n`;
  const withWorkflow = createWorld({ files: { "factory.yaml": lacking, ".github/workflows/mordecai.yml": "# generated\n" } });
  context.after(() => withWorkflow.cleanup());
  const f = files(context);

  const real = offline();
  assert.equal(await init(reviewArgs(f), real.io), 2);
  assert.equal(real.stderr(), message("mordecai sync"));
  const dry = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], dry.io), 2);
  assert.ok(dry.stderr().endsWith(message("mordecai sync")), dry.stderr());
  assert.deepEqual(withWorkflow.called("pr", "create"), []);

  // The working tree counts too: a workflow on disk is a workflow.
  const bare = createWorld({ signedOut: true });
  context.after(() => bare.cleanup());
  const cwd = mkdtempSync(join(tmpdir(), "mordecai-init-wt-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "factory.yaml"), lacking);
  const none = offline({ cwd });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], none.io), 2);
  assert.ok(none.stderr().endsWith(message("mordecai init")), none.stderr());
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  writeFileSync(join(cwd, ".github/workflows/mordecai.yml"), "# generated\n");
  const local = offline({ cwd });
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], local.io), 2);
  assert.ok(local.stderr().endsWith(message("mordecai sync")), local.stderr());
});

// ---- the pull request body does not claim what it has not read ----

test("the adoption pull request says init configured the settings; a plan says init sets them on a real run, and neither says `Already configured`", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const real = offline();
  assert.equal(await init(reviewArgs(f), real.io), 0, real.stderr());
  const body = world.state().createdBody;
  assert.match(body, /^### Configured by mordecai init \(not in this diff\)$/m);

  const dry = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "review"], dry.io), 0, dry.stderr());
  assert.match(dry.stdout(), /^### Set by mordecai init on a real run \(not in this diff; not checked\)$/m);
  assert.doesNotMatch(dry.stdout(), /Configured by mordecai init/);
  for (const text of [body, dry.stdout()]) assert.doesNotMatch(text, /Already configured/);

  // The pure function: only a body for the pull request init opens says `Configured`.
  const plan = buildPlan({ repo: REPO, modules: ["review"], runtimeRef: "v1.6.0" });
  assert.match(adoptionBody(plan, "x"), /^### Set by mordecai init on a real run \(not in this diff; not checked\)$/m);
  assert.match(adoptionBody(plan, "x", undefined, { configured: true }), /^### Configured by mordecai init \(not in this diff\)$/m);
});

// ---- the fake gh lists like gh does: it filters by the flags it is given, and refuses the ones it does not model ----

function gh(args: string[]) {
  const result = spawnSync("gh", args, { encoding: "utf8", env: process.env });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: () => JSON.parse(result.stdout) };
}

test("the fake gh filters `pr list` by --head and --state, `run list` by --workflow and --event, `issue list` by --state and --label, and honours --limit", (context) => {
  const world = createWorld({
    clock: CLOCK,
    pulls: [
      { number: 1, title: "A", url: "u/1", headRefName: "feature/a", state: "open" },
      { number: 2, title: "B", url: "u/2", headRefName: "feature/b", state: "closed" },
      { number: 3, title: "C", url: "u/3", headRefName: "feature/a", state: "merged" },
    ],
    issues: [
      { number: 1, title: "x", url: "u/i1", labels: [{ name: "bug" }], state: "open" },
      { number: 2, title: "y", labels: [{ name: "bug" }, { name: "ready-for-agent" }], state: "open" },
      { number: 3, title: "z", labels: [{ name: "bug" }], state: "closed" },
    ],
    runs: [
      { databaseId: 1, url: "r/1", createdAt: "2026-05-01T00:00:00Z", displayTitle: "old", event: "workflow_dispatch", workflow: "mordecai.yml" },
      { databaseId: 2, url: "r/2", createdAt: "2026-05-03T00:00:00Z", displayTitle: "push", event: "push", workflow: "mordecai.yml" },
      { databaseId: 3, url: "r/3", createdAt: "2026-05-02T00:00:00Z", displayTitle: "ci", event: "push", workflow: "ci.yml" },
    ],
  });
  context.after(() => world.cleanup());
  const numbers = (list: any[]) => list.map((item) => item.number ?? item.databaseId);

  // pull requests: open by default, --state all, --head
  assert.deepEqual(numbers(gh(["pr", "list", "--repo", REPO, "--json", "number"]).json()), [1]);
  assert.deepEqual(numbers(gh(["pr", "list", "--repo", REPO, "--state", "all", "--json", "number"]).json()), [1, 2, 3]);
  assert.deepEqual(numbers(gh(["pr", "list", "--repo", REPO, "--state", "merged", "--json", "number"]).json()), [3]);
  assert.deepEqual(numbers(gh(["pr", "list", "--repo", REPO, "--state", "all", "--head", "feature/a", "--json", "number"]).json()), [1, 3]);
  assert.deepEqual(numbers(gh(["pr", "list", "--repo", REPO, "--state", "open", "--head", "feature/b", "--json", "number"]).json()), []);
  assert.deepEqual(numbers(gh(["pr", "list", "--repo", REPO, "--state", "all", "--limit", "2", "--json", "number"]).json()), [1, 2]);
  assert.deepEqual(gh(["pr", "list", "--repo", REPO, "--json", "number,url"]).json(), [{ number: 1, url: "u/1" }], "only the fields asked for");
  // the adoption pull request is a pull request on mordecai/adopt
  world.update((state) => { state.adoptionPr = "https://github.invalid/acme/widgets/pull/9"; });
  assert.deepEqual(gh(["pr", "list", "--repo", REPO, "--state", "open", "--head", "mordecai/adopt", "--json", "url"]).json(), [{ url: "https://github.invalid/acme/widgets/pull/9" }]);
  assert.deepEqual(gh(["pr", "list", "--repo", REPO, "--state", "open", "--head", "other", "--json", "url"]).json(), []);

  // issues
  assert.deepEqual(numbers(gh(["issue", "list", "--repo", REPO, "--json", "number"]).json()), [1, 2]);
  assert.deepEqual(numbers(gh(["issue", "list", "--repo", REPO, "--state", "open", "--label", "ready-for-agent", "--json", "number"]).json()), [2]);
  assert.deepEqual(numbers(gh(["issue", "list", "--repo", REPO, "--state", "all", "--label", "bug", "--limit", "2", "--json", "number"]).json()), [1, 2]);
  assert.deepEqual(numbers(gh(["issue", "list", "--repo", REPO, "--state", "closed", "--label", "bug", "--json", "number"]).json()), [3]);

  // runs: newest first, filtered by workflow and event
  assert.deepEqual(numbers(gh(["run", "list", "--repo", REPO, "--json", "databaseId"]).json()), [2, 3, 1]);
  assert.deepEqual(numbers(gh(["run", "list", "--repo", REPO, "--workflow", "mordecai.yml", "--json", "databaseId"]).json()), [2, 1]);
  assert.deepEqual(numbers(gh(["run", "list", "--repo", REPO, "--workflow", "mordecai.yml", "--event", "workflow_dispatch", "--json", "databaseId"]).json()), [1]);
  assert.deepEqual(numbers(gh(["run", "list", "--repo", REPO, "--limit", "1", "--json", "databaseId"]).json()), [2]);
  // `workflow run` starts a workflow_dispatch run of that workflow, stamped from the clock
  assert.equal(gh(["workflow", "run", "mordecai.yml", "--repo", REPO, "-f", "job=daily-review"]).status, 0);
  const started = gh(["run", "list", "--repo", REPO, "--event", "workflow_dispatch", "--workflow", "mordecai.yml", "--limit", "1", "--json", "databaseId,createdAt,displayTitle,event"]).json();
  assert.deepEqual(started, [{ databaseId: 103, createdAt: CLOCK, displayTitle: "mordecai daily-review", event: "workflow_dispatch" }]);

  // A flag the fake does not model exits 1, naming it, instead of being ignored.
  for (const args of [["pr", "list", "--author", "me", "--json", "number"], ["issue", "list", "--assignee", "me", "--json", "number"],
    ["run", "list", "--status", "in_progress", "--json", "databaseId"], ["run", "list", "--branch", "main", "--json", "databaseId"],
    ["pr", "list", "--state", "bogus", "--json", "number"], ["pr", "list", "--limit", "0", "--json", "number"], ["pr", "list", "--head"], ["pr", "list"]]) {
    const result = gh(args);
    assert.equal(result.status, 1, `${args.join(" ")}: ${result.stdout}`);
    assert.match(result.stderr, /fake gh:/);
  }

  // Each list has the --json fields gh documents for it, no more: a field of another list, or one gh renamed, exits 1.
  const PR_FIELDS = "number,title,url,headRefName,baseRefName,isDraft,isCrossRepository,state";
  const RUN_FIELDS = "databaseId,url,createdAt,displayTitle,event,workflowName,status,conclusion";
  const ISSUE_FIELDS = "number,title,url,labels,state";
  assert.deepEqual(Object.keys(gh(["pr", "list", "--repo", REPO, "--json", PR_FIELDS]).json()[0]).sort(), PR_FIELDS.split(",").sort(), "every pull request field is modelled");
  assert.deepEqual(Object.keys(gh(["run", "list", "--repo", REPO, "--json", RUN_FIELDS]).json()[0]).sort(), RUN_FIELDS.split(",").sort(), "every run field is modelled");
  assert.deepEqual(Object.keys(gh(["issue", "list", "--repo", REPO, "--json", ISSUE_FIELDS]).json()[0]).sort(), ISSUE_FIELDS.split(",").sort(), "every issue field is modelled");
  for (const [args, field] of [
    [["pr", "list", "--repo", REPO, "--json", "number,labels"], "labels"], [["pr", "list", "--repo", REPO, "--json", "workflow"], "workflow"],
    [["run", "list", "--repo", REPO, "--json", "workflow"], "workflow"], [["run", "list", "--repo", REPO, "--json", "headBranch"], "headBranch"], [["run", "list", "--repo", REPO, "--json", "state"], "state"],
    [["issue", "list", "--repo", REPO, "--json", "number,headRefName"], "headRefName"], [["issue", "list", "--repo", REPO, "--json", "isDraft"], "isDraft"],
  ] as [string[], string][]) {
    const result = gh(args);
    assert.equal(result.status, 1, `${args.join(" ")}: ${result.stdout}`);
    assert.equal(result.stderr, `Unknown JSON field "${field}"\n`);
    assert.equal(result.stdout, "");
  }
  // --state is checked per command: merged is a pull request state only; a run list has none.
  assert.equal(gh(["issue", "list", "--repo", REPO, "--state", "merged", "--json", "number"]).status, 1);
  assert.equal(gh(["pr", "list", "--repo", REPO, "--state", "merged", "--json", "number"]).status, 0);
  assert.equal(gh(["run", "list", "--repo", REPO, "--state", "all", "--json", "databaseId"]).status, 1);
  // `state` prints as gh does: OPEN, CLOSED, MERGED.
  assert.deepEqual(gh(["pr", "list", "--repo", REPO, "--state", "all", "--json", "number,state"]).json(), [
    { number: 1, state: "OPEN" }, { number: 2, state: "CLOSED" }, { number: 3, state: "MERGED" }, { number: 9, state: "OPEN" }, // 9: the adoption pull request above
  ]);
  assert.deepEqual(gh(["issue", "list", "--repo", REPO, "--state", "all", "--json", "number,state"]).json().map((issue: any) => issue.state), ["OPEN", "OPEN", "CLOSED"]);
  assert.deepEqual(gh(["run", "list", "--repo", REPO, "--workflow", "ci.yml", "--json", "databaseId,workflowName,status"]).json(), [{ databaseId: 3, workflowName: "ci.yml", status: "completed" }]);
});

test("try reports the run its dispatch started, and never another one: not a newer push run, not another job's dispatch", async (context) => {
  const newer = "2026-06-01T12:00:20Z";
  const world = createWorld(adopted({
    // GitHub has not registered our run: only other runs, all newer than the dispatch, are listed.
    noRun: true,
    runs: [
      { databaseId: 7, url: "https://github.invalid/acme/widgets/actions/runs/7", createdAt: newer, displayTitle: "mordecai push", event: "push", workflow: "mordecai.yml" },
      { databaseId: 8, url: "https://github.invalid/acme/widgets/actions/runs/8", createdAt: newer, displayTitle: "mordecai daily-review", event: "workflow_dispatch", workflow: "mordecai.yml" },
      { databaseId: 9, url: "https://github.invalid/acme/widgets/actions/runs/9", createdAt: newer, displayTitle: "mordecai pull-request-review", event: "workflow_dispatch", workflow: "ci.yml" },
    ],
  }));
  context.after(() => world.cleanup());
  const run = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "5", "--yes"], { ...tryIo({ attempts: 2 }), ...run.io }), 0, run.stderr());
  assert.match(run.stdout(), /^Dispatched the review of #5; follow it at https:\/\/github\.com\/acme\/widgets\/actions\/workflows\/mordecai\.yml$/m);
  assert.doesNotMatch(run.stdout(), /actions\/runs/, "no run URL: none of the listed runs is the one this dispatch started");
  // It asked for dispatch runs of the generated workflow only.
  const lists = world.called("run", "list");
  assert.ok(lists.length >= 1);
  for (const call of lists) {
    assert.equal(call[call.indexOf("--workflow") + 1], "mordecai.yml");
    assert.equal(call[call.indexOf("--event") + 1], "workflow_dispatch");
  }

  // With the run registered, it is the one reported, though a push run is newer still.
  world.update((state) => { delete state.noRun; });
  const found = capture();
  assert.equal(await tryIt(["--repo", REPO, "--pr", "5", "--yes"], { ...tryIo(), ...found.io }), 0, found.stderr());
  assert.match(found.stdout(), /Started the review of #5: https:\/\/github\.invalid\/acme\/widgets\/actions\/runs\/103\n/);
});

// ---- the explanation of a plan names the App the plan will use ----

test("explainPlan loads the planned file under the App's slug: the login explain reads, and prints, is <slug>[bot]", async () => {
  const plan = buildPlan({ repo: REPO, modules: ["review"], runtimeRef: "v1.6.0" });
  // What explain is handed: the loaded config, whose identity is the one the environment gives it.
  const seen: { login?: string; options?: any }[] = [];
  const spy = { explain: async () => ({ explain: (config: any, options: any) => { seen.push({ login: config.identities[config.identity].login, options }); return "explained\n"; } }) };
  assert.equal(await explainPlan(plan, spy, { id: 42, slug: "acme-bot" }), "explained\n");
  assert.equal(seen[0].login, "acme-bot[bot]", "the config was loaded with FACTORY_APP_SLUG");
  assert.equal(seen[0].options.appSlug, "acme-bot");
  assert.equal(seen[0].options.appId, 42);
  // Without an App, the release's own login stays, and explain is told of no App.
  assert.equal(await explainPlan(plan, spy, {}), "explained\n");
  assert.equal(seen[1].login, "mordecai-factory[bot]");
  assert.equal(seen[1].options.appSlug, undefined);

  // The real explain says the same in words.
  const text = await explainPlan(plan, {}, { id: 42, slug: "acme-bot" });
  assert.match(text, /^ {2}Identity {5}acme-bot\[bot\] \(GitHub App 42\)$/m);
  assert.doesNotMatch(await explainPlan(plan, {}, {}), /acme-bot/);
  assert.match(await explainPlan(plan, {}, {}), /^ {2}Identity {5}not set \(set FACTORY_APP_SLUG/m);
});
