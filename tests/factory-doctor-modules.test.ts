import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadConfig } from "../scripts/factory/config.mjs";
import {
  DELIVERY_LABELS, bootstrapInstall, bootstrapMigrationSteps, moduleProblems, setupProblems, workflowProblems,
} from "../scripts/factory/doctor.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { appPermissions, normalizeConfig } from "../scripts/factory/modules.mjs";
import { activate, doctor, ensureLabels, gh as runGh, paged, secrets } from "../scripts/factory/onboarding/enrollment.mjs";
import { main as sync } from "../scripts/factory/sync/cli.mjs";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";
import { callableFetch } from "./fixtures/callable.ts";
import { REPO, SHA, createWorld } from "./fixtures/factory-init-world.ts";
import { SLUG } from "./fixtures/slug.ts";

// These tests run the loader and sync in-process; a shell's FACTORY_*/GITHUB_* must not steer them.
after(scrubProcessEnv());

const yamlFor = (...modules: string[]) => `version: 1\nmodules:\n${modules.map((name) => `  ${name}: {}`).join("\n")}\n`;
const configFor = (...modules: string[]) => normalizeConfig(parseSimpleYaml(yamlFor(...modules)));

/** A directory holding factory.yaml and the workflow `mordecai sync` generates from it. */
async function adoptedDirectory(context: { after: (fn: () => void) => void }, yaml: string) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-doctor-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "factory.yaml"), yaml);
  const code = await sync(["--forge", "github", "--sha", SHA], {
    cwd: dir, stdout: () => {}, stderr: () => {}, git: () => ({ status: 1, stdout: "", stderr: "" }), fetch: callableFetch().fetch,
  });
  assert.equal(code, 0);
  return dir;
}

const BRANCH_RULES = [
  { type: "deletion" }, { type: "non_fast_forward" },
  { type: "pull_request", parameters: { required_approving_review_count: 0, require_last_push_approval: false } },
  { type: "required_status_checks", parameters: { required_status_checks: [
    { context: "CI", integration_id: 15368 }, { context: "Factory Review", integration_id: 42 },
  ] } },
];

/** What a healthy review-only repository looks like. */
function healthy(config: any, extra: Record<string, unknown> = {}) {
  return {
    installationPermissions: appPermissions(config.modules),
    environments: { "factory-publish": { exists: true, mainOnly: true }, "factory-model": { exists: true, mainOnly: true } },
    secrets: { "factory-publish": ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"], "factory-model": ["OPENCODE_API_KEY"] },
    modelSecret: "OPENCODE_API_KEY",
    variables: { FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "opencode-go/x", FACTORY_RUNTIME_SHA: SHA },
    workflowProblems: [],
    ...extra,
  };
}

// ---- setupProblems ----

test("a review-only module config needs no ruleset, labels, change cap or gate script", () => {
  const config = configFor("pullRequestReview");
  assert.equal(config.version, 1);
  assert.deepEqual(setupProblems(config, [], 42), []);
  assert.deepEqual(setupProblems(configFor("dailyReview"), [], 42), []);
});

test("a delivery module keeps today's checks, and accepts the owner's twoWayDoors choice", () => {
  const config = normalizeConfig(parseSimpleYaml("version: 1\nmodules:\n  delivery:\n    merge: twoWayDoors\n"));
  assert.equal(config.autonomy.mergeTwoWayDoors, true);
  assert.ok(setupProblems(config, [], 42).some((problem) => problem.includes("restrict default branch updates")));
  assert.ok(setupProblems(config, [], 42).some((problem) => problem.includes("Require CI")));
  assert.deepEqual(setupProblems(config, BRANCH_RULES, 42), []);
  assert.deepEqual(setupProblems(configFor("delivery"), BRANCH_RULES, 42), []);
});

test("a legacy config gets exactly the checks it always had", () => {
  const legacy = loadConfig();
  assert.equal(legacy.version, 0);
  assert.deepEqual(setupProblems(legacy, [], 42), [
    "Require pull requests and restrict default branch updates to the owner or repository administrators",
    "Require CI from GitHub Actions on the default branch",
    "Require Factory Review from the configured Reviewer App on the default branch",
  ]);
});

test("autonomy.mergeTwoWayDoors on a legacy config is judged exactly as on origin/main: the flag changes none of the checks", () => {
  const legacy = loadConfig(undefined, {});
  assert.equal(legacy.version, 0);
  const deficient = [{ type: "pull_request", parameters: { required_approving_review_count: 0 } }];
  for (const rules of [[], deficient, BRANCH_RULES]) {
    const plain = setupProblems({ ...legacy, autonomy: { ...legacy.autonomy, mergeTwoWayDoors: false }, limits: { concurrentChanges: 1 } }, rules, 42);
    const twoWay = setupProblems({ ...legacy, autonomy: { ...legacy.autonomy, mergeTwoWayDoors: true }, limits: { concurrentChanges: 1 } }, rules, 42);
    assert.deepEqual(twoWay, plain, "a legacy config keeps every check, whatever mergeTwoWayDoors says");
  }
  // A module config with delivery off skips the delivery checks; with delivery on (merge manual or twoWayDoors) it keeps them all.
  for (const merge of ["manual", "twoWayDoors"]) {
    const config = normalizeConfig(parseSimpleYaml(`version: 1\nmodules:\n  delivery:\n    merge: ${merge}\n`));
    assert.ok(setupProblems(config, [], 42).length >= 3, merge);
    assert.deepEqual(setupProblems(config, BRANCH_RULES, 42), [], merge);
  }
  assert.deepEqual(setupProblems(configFor("pullRequestReview"), [], 42), []);
});

// ---- moduleProblems ----

test("review-only passes with environments, keys, variables and a current workflow, and nothing else", () => {
  const config = configFor("pullRequestReview");
  assert.deepEqual(moduleProblems(config, healthy(config)), { problems: [], warnings: [] });
});

test("each missing piece of a review install is reported by name", () => {
  const config = configFor("pullRequestReview");
  const problems = (change: Record<string, unknown>) => moduleProblems(config, healthy(config, change)).problems;
  assert.ok(problems({ environments: { "factory-publish": { exists: true, mainOnly: true } } }).includes("Create the factory-model environment"));
  assert.ok(problems({ environments: { "factory-publish": { exists: true, mainOnly: false }, "factory-model": { exists: true, mainOnly: true } } })
    .includes("factory-publish must allow only the default branch"));
  assert.ok(problems({ secrets: { "factory-publish": ["FACTORY_APP_KEY"], "factory-model": ["OPENCODE_API_KEY"] } })
    .includes("Set the FACTORY_REVIEW_KEY secret in the factory-publish environment"));
  assert.ok(problems({ secrets: { "factory-publish": ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"], "factory-model": [] } })
    .includes("Set the OPENCODE_API_KEY secret in the factory-model environment"));
  assert.ok(problems({ variables: { FACTORY_APP_ID: "42" } }).includes("Set the FACTORY_RUNTIME_SHA variable"));
  assert.ok(problems({ variables: { ...healthy(config).variables, FACTORY_RUNTIME_SHA: "v1.6.0" } }).includes("FACTORY_RUNTIME_SHA must be a full commit SHA"));
  assert.ok(problems({ workflowProblems: [".github/workflows/mordecai.yml is out of date: run `mordecai sync` and commit the result"] })
    .some((problem) => problem.includes("out of date")));
  assert.ok(problems({ modelSecret: null }).includes("FACTORY_MODEL names no supported provider/model"));
});

test("App permissions: a shortfall fails, extras only warn, an unverified install warns", () => {
  const config = configFor("pullRequestReview");
  const shortfall = moduleProblems(config, healthy(config, { installationPermissions: { contents: "read", pull_requests: "read", issues: "read", checks: "write" } }));
  assert.deepEqual(shortfall.problems, ["The App installation requires pull_requests:write"]);
  const extra = moduleProblems(config, healthy(config, { installationPermissions: { ...appPermissions(config.modules), contents: "write", actions: "read", metadata: "read" } }));
  assert.deepEqual(extra.problems, []);
  assert.match(extra.warnings[0], /contents:write, actions:read/);
  assert.doesNotMatch(extra.warnings[0], /metadata/);
  const unverified = moduleProblems(config, healthy(config, { installationPermissions: undefined }));
  assert.deepEqual(unverified.problems, []);
  assert.match(unverified.warnings[0], /not verified/);
  assert.ok(moduleProblems(config, healthy(config, { installationPermissions: null })).problems[0].includes("Could not read"));
});

test("daily review with a publishing mode needs issues:write; preview does not", () => {
  const preview = normalizeConfig(parseSimpleYaml("version: 1\nmodules:\n  dailyReview:\n    publish: preview\n"));
  const publish = normalizeConfig(parseSimpleYaml("version: 1\nmodules:\n  dailyReview:\n    publish: issue\n"));
  assert.equal(appPermissions(preview.modules).issues, "read");
  assert.equal(appPermissions(publish.modules).issues, "write");
  const readOnly = { contents: "read", pull_requests: "write", issues: "read", checks: "write" };
  assert.deepEqual(moduleProblems(preview, healthy(preview, { installationPermissions: appPermissions(preview.modules) })).problems, []);
  assert.deepEqual(moduleProblems(publish, healthy(publish, { installationPermissions: readOnly })).problems.filter((p: string) => p.includes("issues")),
    ["The App installation requires issues:write"]);
});

test("delivery adds labels, Gate 1 and the branch rules to what a review install needs", () => {
  const config = configFor("delivery");
  const base = healthy(config, { labels: DELIVERY_LABELS, gateScript: true, rules: BRANCH_RULES });
  assert.deepEqual(moduleProblems(config, base).problems, []);
  const missing = moduleProblems(config, healthy(config, { labels: ["needs-human"], gateScript: false, rules: [] })).problems;
  assert.ok(missing.includes("Create the ready-for-agent label"));
  assert.ok(missing.some((problem) => problem.includes("Gate 1")));
  assert.ok(missing.some((problem) => problem.includes("Require CI")));
  // checks.required stands in for the gate script.
  const withChecks = normalizeConfig(parseSimpleYaml("version: 1\nmodules:\n  delivery:\n    checks:\n      required: [\"CI / test\"]\n"));
  assert.deepEqual(moduleProblems(withChecks, healthy(withChecks, { labels: DELIVERY_LABELS, gateScript: false, rules: BRANCH_RULES })).problems, []);
  // Review-only never asks for any of it.
  const review = configFor("pullRequestReview");
  assert.deepEqual(moduleProblems(review, healthy(review, { labels: [], gateScript: false, rules: [] })).problems, []);
});

// ---- generated workflow ----

test("workflowProblems runs sync --check in-process against the repository files, and never fetches the pin", async (context) => {
  const dir = await adoptedDirectory(context, yamlFor("pullRequestReview"));
  // Doctor reports drift; it does not go to raw.githubusercontent.com to see whether the pin accepts workflow_call.
  const real = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (url: string) => { fetched.push(String(url)); throw new Error("the network is closed in tests"); }) as typeof fetch;
  context.after(() => { globalThis.fetch = real; });
  assert.deepEqual(await workflowProblems(dir), []);
  assert.deepEqual(fetched, []);

  writeFileSync(join(dir, "factory.yaml"), yamlFor("pullRequestReview", "dailyReview"));
  const stale = await workflowProblems(dir);
  assert.equal(stale.length, 1);
  assert.match(stale[0], /out of date: run `mordecai sync`/);

  const path = join(dir, ".github/workflows/mordecai.yml");
  writeFileSync(path, readFileSync(path, "utf8").replace("uses:", "uses: #"));
  // A file whose pin cannot be read: the error is reported as it is, never a note or warning sync printed on the way.
  assert.deepEqual(await workflowProblems(dir), [
    `Cannot check .github/workflows/mordecai.yml: Pin a commit: mordecai sync --sha <a commit of ${SLUG} that includes modular adoption> --runtime PATH ` +
      `(could not look up the newest Mordecai release: git ls-remote https://github.com/${SLUG} failed: offline)`,
  ]);

  rmSync(path);
  assert.match((await workflowProblems(dir))[0], /mordecai\.yml is missing/);
});

test("workflowProblems reports the removed module, not the warning sync printed first", async (context) => {
  const dir = await adoptedDirectory(context, yamlFor("pullRequestReview", "dailyReview"));
  writeFileSync(join(dir, "factory.yaml"), yamlFor("pullRequestReview"));
  assert.deepEqual(await workflowProblems(dir), [
    ".github/workflows/mordecai.yml still runs dailyReview, which factory.yaml no longer enables; re-enable it in factory.yaml, or remove it from the workflow with `mordecai sync --yes`",
  ]);
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  operations:\n    url: https://example.com/health\n");
  const [both] = await workflowProblems(dir);
  assert.match(both, /still runs pullRequestReview, dailyReview, which factory\.yaml no longer enables; re-enable them in factory\.yaml, or remove them from the workflow with `mordecai sync --yes`/);
});

test("workflowProblems names the error, skipping the notes and warnings that come first", async (context) => {
  const dir = await adoptedDirectory(context, yamlFor("pullRequestReview"));
  // An unreadable configuration: the one line that matters is the error.
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\nexperts:\n  architecture:\n    instructions: .github/missing.md\n");
  assert.deepEqual(await workflowProblems(dir), [
    "Cannot check .github/workflows/mordecai.yml: experts.architecture.instructions: .github/missing.md does not exist; create it or correct the path",
  ]);
});

test("workflowProblems skips a warning that precedes the error", async (context) => {
  const dir = await adoptedDirectory(context, yamlFor("dailyReview"));
  mkdirSync(join(dir, ".github/mordecai"), { recursive: true });
  writeFileSync(join(dir, ".github/mordecai/architecture.md"), "# architecture\n");
  writeFileSync(join(dir, "factory.yaml"), `${yamlFor("dailyReview")}experts:\n  architecture:\n    instructions: .github/mordecai/architecture.md\n`);
  const path = join(dir, ".github/workflows/mordecai.yml");
  writeFileSync(path, readFileSync(path, "utf8").replaceAll("uses:", "uses: #"));
  const [problem] = await workflowProblems(dir);
  assert.match(problem, /^Cannot check \.github\/workflows\/mordecai\.yml: Pin a commit: mordecai sync --sha .* --runtime PATH \(could not look up the newest Mordecai release/);
  assert.doesNotMatch(problem, /overrides the built-in/);
});

// ---- bootstrap.sh installs ----

test("bootstrap.sh installs are recognised by repository secrets or a Factory ruleset", () => {
  assert.equal(bootstrapInstall({ repoSecrets: [], rulesets: ["Mordecai owner updates", "Mordecai required checks"] }), null);
  assert.equal(bootstrapInstall({ repoSecrets: ["UNRELATED"], rulesets: [] }), null);
  const found = bootstrapInstall({ repoSecrets: ["FACTORY_APP_KEY", "OPENCODE_API_KEY"], rulesets: ["Factory"] });
  assert.deepEqual(found, { secrets: ["FACTORY_APP_KEY", "OPENCODE_API_KEY"], ruleset: true });
  const steps = bootstrapMigrationSteps(found!, REPO).join("\n");
  assert.match(steps, /bootstrap\.sh install/);
  assert.match(steps, /mordecai init --repo acme\/widgets/);
  assert.match(steps, /gh secret delete FACTORY_APP_KEY --repo acme\/widgets/);
  assert.match(steps, /Remove the 'Factory' ruleset/);
  assert.equal(bootstrapInstall({ rulesets: ["Factory"] })?.secrets.length, 0);
});

// ---- the whole check against a fake repository ----

async function moduleWorld(context: { after: (fn: () => void) => void }, overrides: Record<string, unknown> = {}) {
  const dir = await adoptedDirectory(context, yamlFor("pullRequestReview"));
  const world = createWorld({
    files: {
      "factory.yaml": readFileSync(join(dir, "factory.yaml"), "utf8"),
      ".github/workflows/mordecai.yml": readFileSync(join(dir, ".github/workflows/mordecai.yml"), "utf8"),
    },
    environments: { "factory-publish": { custom: true, policies: [{ name: "main", type: "branch" }] }, "factory-model": { custom: true, policies: [{ name: "main", type: "branch" }] } },
    secrets: { "factory-publish": ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"], "factory-model": ["OPENCODE_API_KEY"] },
    variables: { FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "opencode-go/muse-ember-1.1-free", FACTORY_RUNTIME_SHA: SHA, FACTORY_PAUSED: "true" },
    ...overrides,
  });
  context.after(() => world.cleanup());
  return world;
}

test("doctor passes a review-only repository with no labels, rulesets or gate script", async (context) => {
  const world = await moduleWorld(context);
  const vars = doctor(REPO, { installationPermissions: appPermissions(configFor("pullRequestReview").modules) });
  assert.equal(vars.FACTORY_APP_ID, "42");
  // It read nothing delivery-specific.
  assert.deepEqual(world.calls().filter((call) => call.some((arg) => /labels|rules\/branches|gate\.sh/.test(arg))), []);
});

test("doctor names what is missing from a review-only repository", async (context) => {
  const world = await moduleWorld(context);
  world.update((state) => {
    state.secrets["factory-publish"] = ["FACTORY_APP_KEY"];
    delete state.files[".github/workflows/mordecai.yml"];
    delete state.variables.FACTORY_MODEL;
  });
  assert.throws(() => doctor(REPO, { installationPermissions: { contents: "read" } }), (error: Error) => {
    assert.match(error.message, /requires pull_requests:write/);
    assert.match(error.message, /Set the FACTORY_REVIEW_KEY secret in the factory-publish environment/);
    assert.match(error.message, /Set the FACTORY_MODEL variable/);
    assert.match(error.message, /mordecai\.yml is missing/);
    return true;
  });
});

test("doctor turns a bootstrap.sh install into migration steps instead of a bare failure", async (context) => {
  const world = await moduleWorld(context, { files: { "factory.yaml": "identity: master\n" }, secrets: { repo: ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"] }, rulesets: [{ name: "Factory" }] });
  assert.throws(() => doctor(REPO), (error: Error) => {
    assert.match(error.message, /bootstrap\.sh install \(repository secrets FACTORY_APP_KEY, FACTORY_REVIEW_KEY; a 'Factory' ruleset\)/);
    assert.match(error.message, /mordecai init --repo acme\/widgets/);
    assert.match(error.message, /gh secret delete FACTORY_REVIEW_KEY/);
    return true;
  });
  assert.equal(world.called("variable", "set").length, 0);
});

test("doctor reads every file it needs from the default branch, creating nothing", async (context) => {
  const world = await moduleWorld(context);
  doctor(REPO, { installationPermissions: appPermissions(configFor("pullRequestReview").modules) });
  const writes = world.calls().filter((call) => ["secret set", "variable set", "pr create", "workflow run"].includes(`${call[0]} ${call[1]}`)
    || call.includes("--method") && call[call.indexOf("--method") + 1] !== "GET");
  assert.deepEqual(writes, []);
});

// ---- secrets belong to an app: only Actions secrets count ----

test("a dependabot-only secret with a required name is not the Actions secret: it neither satisfies doctor nor reads as a bootstrap install", async (context) => {
  const world = await moduleWorld(context, { secrets: {
    "factory-publish": ["FACTORY_APP_KEY", { name: "FACTORY_REVIEW_KEY", app: "dependabot" }], "factory-model": ["OPENCODE_API_KEY"],
    repo: [{ name: "FACTORY_APP_KEY", app: "dependabot" }],
  } });
  assert.deepEqual([...secrets(REPO, "factory-publish")], ["FACTORY_APP_KEY"]);
  assert.deepEqual([...secrets(REPO)], [], "no Actions secret at repository level");
  // The review key exists only for dependabot, so it is missing; the repository-level dependabot copy is not a bootstrap install.
  assert.throws(() => doctor(REPO), (error: Error) => {
    assert.match(error.message, /Set the FACTORY_REVIEW_KEY secret in the factory-publish environment/);
    assert.doesNotMatch(error.message, /bootstrap\.sh install/);
    return true;
  });
  world.update((state) => { state.secrets["factory-publish"] = ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"]; });
  assert.doesNotThrow(() => doctor(REPO));
  // The same name as an Actions secret at repository level is the bootstrap install.
  world.update((state) => { state.secrets.repo = ["FACTORY_APP_KEY"]; });
  assert.throws(() => doctor(REPO), /bootstrap\.sh install \(repository secrets FACTORY_APP_KEY\)/);
  // Every listing asked for Actions secrets explicitly.
  const lists = world.called("secret", "list");
  assert.ok(lists.length > 0);
  for (const call of lists) assert.equal(call[call.indexOf("--app") + 1], "actions", JSON.stringify(call));
});

// ---- activate: a setting changed after the setup run started is not what the run checked ----

const SETUP_RUN = "5";
/** A paused review-only repository with a successful setup run on the current main, started 2026-02-01, and an open pilot issue. */
async function activationWorld(context: { after: (fn: () => void) => void }) {
  return moduleWorld(context, {
    actionRuns: { [SETUP_RUN]: {
      run_started_at: "2026-02-01T00:00:00Z", path: ".github/workflows/factory-setup.yml", head_branch: "main",
      head_sha: "c".repeat(40), event: "workflow_dispatch", conclusion: "success",
    } },
    runJobs: { [SETUP_RUN]: [
      { name: "model", conclusion: "success" },
      ...Array.from({ length: 9 }, (_, index) => ({ name: `doctor (role-${index})`, conclusion: "success" })),
    ] },
    issueDetails: { 12: { state: "open", labels: [] } },
  });
}

test("activate refuses when a setting was updated after the setup run started, and writes no FACTORY_PAUSED", async (context) => {
  const world = await activationWorld(context);
  // The fake's clock stamps what is set: the model variable is changed (to the same value) well after the run began.
  world.update((state) => { state.clock = "2026-03-01T00:00:00Z"; });
  runGh(["variable", "set", "FACTORY_MODEL", "--repo", REPO, "--body", world.state().variables.FACTORY_MODEL]);
  assert.throws(() => activate(REPO, "12", SETUP_RUN), /Run setup again after changing the runtime or credentials/);
  assert.deepEqual(world.called("variable", "set").filter((call) => call.includes("FACTORY_PAUSED")), [], "FACTORY_PAUSED was not written");
  assert.deepEqual(world.called("variable", "set").filter((call) => call.includes("FACTORY_PILOT_ISSUE")), []);
  assert.equal(world.state().variables.FACTORY_PAUSED, "true");

  // A credential counts as much as a variable: the model key was rotated after the run.
  const credential = await activationWorld(context);
  credential.update((state) => { state.stamps = { "secret/factory-model/OPENCODE_API_KEY": "2026-03-01T00:00:00Z" }; });
  assert.throws(() => activate(REPO, "12", SETUP_RUN), /Run setup again/);
  assert.equal(credential.state().variables.FACTORY_PAUSED, "true");
});

test("activate passes when every setting is older than the setup run, and pauses nothing else", async (context) => {
  const world = await activationWorld(context);
  assert.deepEqual(activate(REPO, "12", SETUP_RUN), { repo: REPO, issue: "12", active: true });
  assert.equal(world.state().variables.FACTORY_PAUSED, "false");
  assert.equal(world.state().variables.FACTORY_PILOT_ISSUE, "12");
  // Each setting is read with its timestamp, so the comparison is real.
  assert.ok(world.called("variable", "list").some((call) => call.includes("name,value,updatedAt")));
  assert.ok(world.called("secret", "list").every((call) => call[call.indexOf("--app") + 1] === "actions"));
});

// ---- paginated reads: the fake serves per_page/page like gh does ----

/** 101 labels, so the last one only exists on page 2 at per_page=100. */
const manyLabels = (last: string) => [
  ...DELIVERY_LABELS.filter((name) => name !== last),
  ...Array.from({ length: 101 - DELIVERY_LABELS.length }, (_, i) => `filler-${i}`),
  last,
];

test("paged reads every page of a 101-entry list", async (context) => {
  const labels = manyLabels("needs-human");
  assert.equal(labels.length, 101);
  await moduleWorld(context, { labels });
  const seen = paged(`repos/${REPO}/labels?per_page=100`).map(({ name }: { name: string }) => name);
  assert.deepEqual(seen, labels);
});

test("ensureLabels sees all 101 labels, so it creates nothing that exists on page 2", async (context) => {
  const world = await moduleWorld(context, { labels: manyLabels("needs-human") });
  ensureLabels(REPO);
  assert.equal(world.state().labels.length, 101);
  assert.deepEqual(world.calls().filter((call) => call.includes("POST")), []);
});

test("doctor for a delivery repository sees a label that only exists on page 2", async (context) => {
  const dir = await adoptedDirectory(context, yamlFor("pullRequestReview", "delivery"));
  const labels = manyLabels("needs-human");
  const world = createWorld({
    files: {
      "factory.yaml": readFileSync(join(dir, "factory.yaml"), "utf8"),
      ".github/workflows/mordecai.yml": readFileSync(join(dir, ".github/workflows/mordecai.yml"), "utf8"),
      "scripts/factory/gate.sh": "#!/bin/sh\n",
    },
    environments: { "factory-publish": { custom: true, policies: [{ name: "main", type: "branch" }] }, "factory-model": { custom: true, policies: [{ name: "main", type: "branch" }] } },
    secrets: { "factory-publish": ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"], "factory-model": ["OPENCODE_API_KEY"] },
    variables: { FACTORY_APP_ID: "42", FACTORY_APP_SLUG: "acme-bot", FACTORY_MODEL: "opencode-go/muse-ember-1.1-free", FACTORY_RUNTIME_SHA: SHA, FACTORY_PAUSED: "true" },
    labels, branchRules: BRANCH_RULES,
  });
  context.after(() => world.cleanup());
  const run = () => doctor(REPO, { installationPermissions: appPermissions(configFor("pullRequestReview", "delivery").modules) });
  try { run(); } catch (error) { assert.doesNotMatch(String(error), /needs-human|label/i, "every label is seen"); }
  world.update((state) => { state.labels = state.labels.filter((name: string) => name !== "needs-human"); });
  assert.throws(run, /needs-human/);
});

test("doctor without --repo checks the repository gh reports, as init and try do, and its help says so", async (context) => {
  const world = await moduleWorld(context, { files: { "factory.yaml": "identity: master\n" }, secrets: { repo: ["FACTORY_APP_KEY", "FACTORY_REVIEW_KEY"] }, rulesets: [{ name: "Factory" }] });
  const cwd = mkdtempSync(join(tmpdir(), "mordecai-doctor-cwd-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = join(import.meta.dirname, "../bin/mordecai.mjs");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "doctor", ...args], { cwd, encoding: "utf8", env: cleanEnv() });
  const detected = run();
  assert.match(detected.stderr, /mordecai init --repo acme\/widgets/, detected.stderr);
  assert.doesNotMatch(detected.stderr, /Provide at least one --repo/);
  assert.equal(detected.status, 1);
  assert.equal(world.called("repo", "view").length, 1, "the repository came from gh repo view");
  const help = run("--help");
  assert.match(help.stdout, /^Usage: mordecai doctor \[--repo OWNER\/REPO\]\n/);
  assert.match(help.stdout, /Without --repo it checks the repository `gh repo view` reports \(else the github\.com origin remote\), as init and try do\./);
});
