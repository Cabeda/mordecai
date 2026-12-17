import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appPermissions } from "../scripts/factory/modules.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { normalizeConfig } from "../scripts/factory/modules.mjs";
import { adoptionBody, buildPlan, DetectionError, detectRepository, githubRepoFromRemote, main as init, modulesYaml, parseInitArgs } from "../scripts/factory/cli/init.mjs";
import { main as tryIt, parseTryArgs } from "../scripts/factory/cli/try.mjs";
import { REPO, SHA, capture, createWorld } from "./fixtures/factory-init-world.ts";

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

// Every side effect that is not `gh` or `git`: no prompts, no network.
function offline(extra: Record<string, unknown> = {}) {
  const output = capture();
  const apps: unknown[][] = [];
  const io = {
    ...output.io, interactive: false, ask: async () => { throw new Error("unexpected prompt"); },
    resolveRuntimeSha: () => SHA,
    verifyApp: async (...args: unknown[]) => { apps.push(args); return { id: Number(args[1]), slug: "acme-bot" }; },
    ...extra,
  };
  return { ...output, io, apps };
}

const reviewArgs = (f: { pem: string; model: string }, ...more: string[]) =>
  ["--repo", REPO, "--module", "pullRequestReview", "--app-id", "42", "--key-file", f.pem, "--model-key-file", f.model, "--runtime-ref", "v1.6.0", ...more];

// ---- dry run ----

test("dry-run plans each module: permissions, files and a pull request body with the explain output", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  for (const module of ["pullRequestReview", "dailyReview", "delivery"]) {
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
  assert.deepEqual(world.calls(), Array(3).fill(["auth", "status"]), "a dry run's only gh call, with --repo given, is the sign-in probe");
  assert.deepEqual(world.branches(), ["main"]);
});

test("review-only requests the least App permissions; delivery adds write scopes", () => {
  const review = buildPlan({ repo: REPO, modules: ["pullRequestReview"] });
  assert.deepEqual(review.permissions, { contents: "read", pull_requests: "write", issues: "read", checks: "write" });
  const delivery = buildPlan({ repo: REPO, modules: ["delivery"] });
  assert.equal(delivery.permissions.contents, "write");
  assert.deepEqual(delivery.labels.includes("needs-human"), true);
  assert.deepEqual(review.labels, []);
  assert.throws(() => buildPlan({ repo: REPO, modules: ["pullRequestReview"], model: "nobody/model" }), /supported provider/);
});

test("the pull request body lists the CI checks for delivery, or says none were found", () => {
  const plan = buildPlan({ repo: REPO, modules: ["delivery"] });
  assert.match(adoptionBody(plan, "explain", ["CI / test", "lint"]), /- CI \/ test\n- lint/);
  assert.match(adoptionBody(plan, "explain", []), /no CI checks found — configure them before enabling delivery/);
  assert.doesNotMatch(adoptionBody(buildPlan({ repo: REPO, modules: ["pullRequestReview"] }), "explain", []), /no CI checks found/);
});

test("init rejects unknown modules, a missing module, and conflicting App flags", async () => {
  assert.throws(() => parseInitArgs(["--module", "operations"]), /Unknown module/);
  assert.throws(() => parseInitArgs(["--app-id", "1", "--create-app"]), /either --app-id or --create-app/);
  assert.throws(() => parseInitArgs(["--repo", "nope"]), /OWNER\/REPO/);
  const run = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO], run.io), 2);
  assert.match(run.stderr(), /--module/);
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
  assert.equal(world.show("mordecai/adopt", "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}");
  const workflow = world.show("mordecai/adopt", ".github/workflows/mordecai.yml");
  assert.match(workflow, /^# Generated by `mordecai sync`/);
  assert.ok(workflow.includes(`@${SHA}`), "the workflow pins the resolved release commit");
  assert.equal(state.createdArgs[state.createdArgs.indexOf("--head") + 1], "mordecai/adopt");
  assert.equal(state.createdArgs[state.createdArgs.indexOf("--base") + 1], "main");
  assert.match(state.createdBody, /pullRequestReview\s+enabled/);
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
  assert.match(run.stderr(), /legacy factory\.yaml/);
  assert.match(run.stderr(), /mordecai sync --migrate/);
  for (const write of [["secret", "set"], ["variable", "set"], ["pr", "create"], ["repo", "clone"]]) {
    assert.deepEqual(world.called(...write), [], `${write.join(" ")} must not run`);
  }
  assert.deepEqual(world.branches(), ["main"]);
});

test("init does not edit an existing v1 factory.yaml, and refuses one that lacks the chosen module", async (context) => {
  const world = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  dailyReview: {}\n" } });
  context.after(() => world.cleanup());
  const f = files(context);
  const run = offline();
  assert.equal(await init(reviewArgs(f), run.io), 1);
  assert.match(run.stderr(), /does not enable pullRequestReview/);
  assert.deepEqual(world.called("secret", "set"), []);

  const resumed = createWorld({ files: { "factory.yaml": "version: 1\nmodules:\n  pullRequestReview: {}\n  dailyReview: {}\n" } });
  context.after(() => resumed.cleanup());
  const ok = offline();
  assert.equal(await init(reviewArgs(f), ok.io), 0, ok.stderr());
  assert.equal(resumed.show("mordecai/adopt", "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n  dailyReview: {}",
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
  assert.equal(await init(["--repo", REPO, "--module", "pullRequestReview", "--model-key-file", f.model], noApp.io), 0, noApp.stderr());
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
  assert.equal(await init(["--repo", REPO, "--module", "pullRequestReview"], run.io), 0, run.stderr());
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
  const args = reviewArgs(f).map((arg) => (arg === "pullRequestReview" ? "delivery" : arg));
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
  const args = reviewArgs(f).map((arg) => (arg === "pullRequestReview" ? "delivery" : arg));
  assert.equal(await init(args, run.io), 0, run.stderr());
  assert.match(world.state().createdBody, /no CI checks found — configure them before enabling delivery/);
});

test("init --create-app registers an App with only the chosen permissions, then waits for the installation", async (context) => {
  const world = createWorld();
  context.after(() => world.cleanup());
  const f = files(context);
  const registered: Record<string, unknown>[] = [];
  const run = offline({ registerApp: async (options: Record<string, unknown>) => { registered.push(options); return { id: 77, slug: "acme-new", url: "https://github.com/apps/acme-new/installations/new" }; } });
  const code = await init(["--repo", REPO, "--module", "pullRequestReview", "--create-app", "--key-file", f.pem, "--model-key-file", f.model], run.io);
  assert.equal(code, 0, run.stderr());
  assert.deepEqual(registered[0].permissions, { contents: "read", pull_requests: "write", issues: "read", checks: "write" });
  assert.match(run.stdout(), /installations\/new/);
  assert.match(run.stdout(), /--app-id 77/);
  assert.deepEqual(world.called("secret", "set"), [], "non-interactive create-app stops before touching the repository");
});

// ---- try ----

function adopted(extra: Record<string, unknown> = {}) {
  return {
    files: { ".github/workflows/mordecai.yml": "# generated\n", "factory.yaml": "version: 1\nmodules:\n  pullRequestReview: {}\n" },
    variables: { FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "m/x", FACTORY_RUNTIME_SHA: SHA, FACTORY_PAUSED: "true" },
    pulls: [
      { number: 5, title: "Add search", url: `https://github.invalid/${REPO}/pull/5`, isDraft: false, isCrossRepository: false },
      { number: 6, title: "Draft", url: `https://github.invalid/${REPO}/pull/6`, isDraft: true, isCrossRepository: false },
      { number: 7, title: "From a fork", url: `https://github.invalid/${REPO}/pull/7`, isDraft: false, isCrossRepository: true },
    ],
    ...extra,
  };
}
const tryIo = (extra: Record<string, unknown> = {}) => ({ ...offline().io, sleep: async () => {}, ...extra });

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
  const world = createWorld(adopted({ files: { ".github/workflows/mordecai.yml": "x", "factory.yaml": "version: 1\nmodules:\n  dailyReview: {}\n" } }));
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
  assert.equal(await tryIt(["--repo", REPO, "--module", "dailyReview", "--yes"], { ...tryIo(), ...run.io }), 1);
  assert.match(run.stderr(), /dailyReview is not enabled/);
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
  assert.equal(await init(["--dry-run", "--module", "pullRequestReview"], initRun.io), 2);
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
  const body = adoptionBody(buildPlan({ repo: REPO, modules: ["pullRequestReview"] }), "explain", []);
  assert.match(body, new RegExp(`Run \`mordecai try --repo ${REPO}\` to see Mordecai work`));
  assert.doesNotMatch(body, /mordecai try --module/);
});

// ---- not signed in: one message for every command, one probe on a dry run ----

const SIGNED_OUT_SAID = "gh said: To get started with GitHub CLI, please run: gh auth login Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.";
const signedOut = (repo: string) =>
  `gh is not signed in. Run \`gh auth login\` as an administrator of ${repo}, then run this command again.\n${SIGNED_OUT_SAID}\n`;

test("any gh call that fails for lack of a sign-in prints the same message, naming the repository", async (context) => {
  const world = createWorld({ signedOut: true });
  context.after(() => world.cleanup());
  const f = files(context);

  // A real init fails at its first read, which is not repository detection.
  const initRun = offline();
  assert.equal(await init(reviewArgs(f), initRun.io), 2);
  assert.equal(initRun.stderr(), `mordecai init: ${signedOut(REPO).replace(/\n$/, "")}\n`);
  assert.doesNotMatch(initRun.stderr(), /Usage:/);
  assert.deepEqual(world.called("secret"), [], "nothing was changed");

  const tryRun = offline();
  assert.equal(await tryIt(["--repo", REPO, "--yes"], { ...tryIo(), ...tryRun.io }), 2);
  assert.equal(tryRun.stderr(), `mordecai try: ${signedOut(REPO).replace(/\n$/, "")}\n`);

  // Detection (no --repo, no github remote) says it too, with the way out.
  const detect = offline({ defaultRepo: () => detectRepository({ origin: () => "" }) });
  assert.equal(await init(["--dry-run", "--module", "pullRequestReview"], detect.io), 2);
  assert.match(detect.stderr(), /^mordecai init: gh is not signed in\. Run `gh auth login` as an administrator of the repository, then run this command again\.\nOr pass --repo OWNER\/REPO\.\ngh said: To get started/);
});

test("a dry run says when a real run could not start, and still exits 0", async (context) => {
  const out = createWorld({ signedOut: true });
  context.after(() => out.cleanup());
  const run = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "pullRequestReview"], run.io), 0, run.stderr());
  assert.match(run.stdout(), new RegExp(`nothing was changed\\.\ngh: not signed in\\. A real run needs \`gh auth login\` as an administrator of ${REPO}\\.\n\n`));
  assert.deepEqual(out.calls(), [["auth", "status"]]);
  out.cleanup();

  const ready = createWorld();
  context.after(() => ready.cleanup());
  const again = offline();
  assert.equal(await init(["--dry-run", "--repo", REPO, "--module", "pullRequestReview"], again.io), 0, again.stderr());
  assert.doesNotMatch(again.stdout(), /not signed in/);
  assert.deepEqual(ready.calls(), [["auth", "status"]]);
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
