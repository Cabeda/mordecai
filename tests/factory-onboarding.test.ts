import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APP_PERMISSIONS, appJwt, buildManifest, installationProblems, installationWarnings, installUrl, registrationUrl,
  verifyRegistration, verifySharedApp,
} from "../scripts/factory/onboarding/github-app.mjs";
import { appPermissions, normalizeConfig } from "../scripts/factory/modules.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { branchRules, environmentIsMainOnly, providerSecret, rulesMatch, safeDestination, setupIsFresh } from "../scripts/factory/onboarding/enrollment.mjs";
import { cleanEnv } from "./fixtures/clean-env.ts";
import { SLUG } from "./fixtures/slug.ts";

test("the manifest uses a local callback and grants only factory permissions", () => {
  const manifest = buildManifest("Mordecai Fixture", "http://127.0.0.1:43100/callback");
  assert.deepEqual(manifest.default_permissions, APP_PERMISSIONS);
  assert.equal(manifest.public, false);
  assert.equal(manifest.hook_attributes.active, false);
  assert.equal(manifest.hook_attributes.url, manifest.url);
  assert.equal(Object.hasOwn(manifest.default_permissions, "administration"), false);
  assert.equal(Object.hasOwn(manifest.default_permissions, "workflows"), false);
  assert.throws(() => buildManifest("Invalid", "https://example.invalid/callback"));
});

test("the URL-parameter template pre-fills exactly the factory permissions", () => {
  const url = new URL(registrationUrl("Mordecai Factory"));
  assert.equal(`${url.origin}${url.pathname}`, "https://github.com/settings/apps/new");
  assert.equal(url.searchParams.get("name"), "mordecai-factory");
  assert.equal(url.searchParams.get("url"), `https://github.com/${SLUG}`);
  assert.equal(url.searchParams.get("public"), "false");
  assert.equal(url.searchParams.get("webhook_active"), "false");
  for (const [permission, level] of Object.entries(APP_PERMISSIONS)) {
    assert.equal(url.searchParams.get(permission), level);
  }
  assert.equal(url.searchParams.has("administration"), false);
  assert.equal(url.searchParams.has("workflows"), false);
  assert.equal(url.searchParams.has("events[]"), false);
});

test("register dispatch is identical via the bin and onboard entry points", () => {
  const bin = fileURLToPath(new URL("../bin/mordecai.mjs", import.meta.url));
  const onboard = fileURLToPath(new URL("../scripts/factory/onboard.mjs", import.meta.url));
  const run = (script: string, args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const viaBin = run(bin, ["register", "--dry-run", "--no-open"]);
  const viaOnboard = run(onboard, ["register", "--dry-run", "--no-open"]);
  assert.equal(viaBin.status, 0);
  assert.equal(viaOnboard.status, 0);
  assert.equal(viaBin.stdout, viaOnboard.stdout);
  for (const script of [bin, onboard]) {
    const rejected = run(script, ["register", "--key-file", "/tmp/never-created.pem"]);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /--key-file/);
  }
});

test("the guide's hand-copied registration URL matches registrationUrl's parameters", () => {
  const guide = readFileSync(new URL("../docs/factory/self-delivery.md", import.meta.url), "utf8");
  const literal = guide.match(/https:\/\/github\.com\/settings\/apps\/new\?[^\s`]+/)?.[0];
  assert.ok(literal);
  // The guide names the repository as the placeholder OWNER/mordecai.
  assert.ok(literal.includes("OWNER%2Fmordecai"));
  assert.deepEqual(
    Object.fromEntries(new URL(literal.replace("OWNER%2Fmordecai", encodeURIComponent(SLUG))).searchParams),
    Object.fromEntries(new URL(registrationUrl("Mordecai Factory")).searchParams),
  );
});

test("manifest callback requires a single matching state and code", () => {
  const state = "a".repeat(64);
  const input = new URLSearchParams({ state, code: "fixture-code" });
  assert.equal(verifyRegistration(input, state), "fixture-code");
  assert.throws(() => verifyRegistration(input, "b".repeat(64)), /Invalid registration/);
  input.append("state", state);
  assert.throws(() => verifyRegistration(input, state), /Invalid registration/);
});

test("the existing-App flow validates install scope and never asks for admin permissions", () => {
  const app = { id: 42, permissions: APP_PERMISSIONS };
  const installation = { app_id: 42, repository_selection: "selected", account: { login: "owner" }, permissions: APP_PERMISSIONS };
  assert.deepEqual(installationProblems(app, installation, "owner/mordecai"), []);
  assert.ok(installationProblems(app, { ...installation, repository_selection: "all" }, "owner/mordecai").length);
  assert.ok(installationProblems({ ...app, permissions: { administration: "write" } }, installation, "owner/mordecai").length);
  assert.equal(installUrl("mordecai-fixture"), "https://github.com/apps/mordecai-fixture/installations/new");
  assert.throws(() => installUrl("https://example.invalid"));
});

test("an installation needs at least what the enabled modules need; extras warn instead of failing", () => {
  const modules = (...names: string[]) =>
    normalizeConfig(parseSimpleYaml(`version: 1\nmodules:\n${names.map((name) => `  ${name}: {}`).join("\n")}\n`)).modules;
  const review = appPermissions(modules("pullRequestReview"));
  const app = { id: 42, permissions: review };
  const installation = { app_id: 42, repository_selection: "selected", account: { login: "owner" }, permissions: { ...review, metadata: "read" } };

  // A review-only installation passes for review, in either form of the argument, and fails the legacy full set.
  assert.deepEqual(installationProblems(app, installation, "owner/mordecai", review), []);
  assert.deepEqual(installationProblems(app, installation, "owner/mordecai", modules("pullRequestReview")), []);
  assert.deepEqual(installationWarnings(app, installation, review), []);
  assert.ok(installationProblems(app, installation, "owner/mordecai").some((problem) => problem.includes("contents:write")));

  // Delivery needs more than review grants.
  const delivery = installationProblems(app, installation, "owner/mordecai", modules("delivery"));
  assert.ok(delivery.includes("The installation requires contents:write"));
  assert.ok(delivery.includes("The installation requires issues:write"));

  // The full legacy set is a superset of review: it passes, with a warning naming what is extra.
  const full = { ...installation, permissions: APP_PERMISSIONS };
  assert.deepEqual(installationProblems(app, full, "owner/mordecai", review), []);
  assert.deepEqual(installationProblems(app, full, "owner/mordecai"), []);
  assert.match(installationWarnings(app, full, review)[0], /contents:write/);
  assert.match(installationWarnings(app, full, review)[0], /actions:read/);
  assert.deepEqual(installationWarnings(app, full), []);

  // Admin permissions are still refused, however much the modules need.
  assert.ok(installationProblems(app, { ...installation, permissions: { ...review, administration: "write" } }, "owner/mordecai", review)
    .some((problem) => problem.includes("administration")));
  // A higher level satisfies a lower one.
  assert.deepEqual(installationProblems(app, { ...installation, permissions: { ...review, issues: "write" } }, "owner/mordecai", review), []);
});

test("the manifest and the registration URL request only the permission set they are given", () => {
  const review = { contents: "read", pull_requests: "write", issues: "read", checks: "write" };
  const manifest = buildManifest("Mordecai Fixture", "http://127.0.0.1:43100/callback", review);
  assert.deepEqual(manifest.default_permissions, review);
  assert.deepEqual(buildManifest("Mordecai Fixture", "http://127.0.0.1:43100/callback").default_permissions, APP_PERMISSIONS);
  const url = new URL(registrationUrl("Mordecai Factory", review));
  assert.equal(url.searchParams.get("contents"), "read");
  assert.equal(url.searchParams.get("pull_requests"), "write");
  assert.equal(url.searchParams.has("actions"), false);
  assert.equal(url.searchParams.has("administration"), false);
});

test("App auth uses the supplied RSA key and short expiration", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwt = appJwt("42", privateKey, 1000);
  const [header, payload, signature] = jwt.split(".");
  assert.ok(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url")));
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url").toString()), { iat: 940, exp: 1540, iss: "42" });
});

test("readback detects extra bypass actors, missing checks, or non-main environment access", () => {
  const [updates, checks] = branchRules(12, 42);
  assert.equal(rulesMatch(updates, structuredClone(updates)), true);
  assert.deepEqual(updates.rules, [{ type: "update" }]);
  assert.deepEqual(updates.bypass_actors, [
    { actor_type: "User", actor_id: 12, bypass_mode: "always" },
    { actor_type: "Integration", actor_id: 42, bypass_mode: "always" },
  ]);
  assert.equal(rulesMatch(updates, { ...updates, bypass_actors: [{ actor_type: "Integration", actor_id: 42, bypass_mode: "always" }] }), false);
  assert.equal(rulesMatch(checks, { ...checks, rules: checks.rules.slice(0, -1) }), false);
  assert.deepEqual(checks.bypass_actors, [
    { actor_type: "User", actor_id: 12, bypass_mode: "pull_request" },
  ]);
  const pullRequest = checks.rules.find((rule) => rule.type === "pull_request");
  assert.deepEqual(pullRequest?.parameters?.required_reviewers, []);
  assert.equal(pullRequest?.parameters?.require_extra_approval_for_unattributed_changes, true);
  const env = {
    settings: { deployment_branch_policy: { custom_branch_policies: true, protected_branches: false } },
    policies: [{ name: "main", type: "branch" }],
  };
  assert.equal(environmentIsMainOnly(env), true);
  assert.equal(environmentIsMainOnly({ ...env, policies: [...env.policies, { name: "main", type: "tag" }] }), false);
  assert.equal(providerSecret("opencode-go/muse-ember-1.1-free"), "OPENCODE_API_KEY");
});


test("shared App keys require explicit consent within one ownership boundary", () => {
  assert.doesNotThrow(() => verifySharedApp(["owner/mordecai"], false));
  assert.doesNotThrow(() => verifySharedApp(["owner/mordecai", "owner/second"], true));
  assert.throws(() => verifySharedApp(["owner/mordecai", "owner/second"], false));
  assert.throws(() => verifySharedApp(["owner/mordecai", "another/second"], true));
});

test("setup evidence must postdate the current credentials and runtime settings", () => {
  const created = "2026-01-03T12:00:00Z";
  assert.equal(setupIsFresh(created, [{ updatedAt: "2026-01-03T11:00:00Z" }]), true);
  assert.equal(setupIsFresh(created, [{ updatedAt: "2026-01-03T13:00:00Z" }]), false);
  assert.equal(setupIsFresh(created, [{ updatedAt: "" }]), false);
});


test("config PR staging refuses links and submodule paths in the target checkout", (context) => {
  const root = mkdtempSync(join(tmpdir(), "mordecai-enrollment-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, "consumer"));
  mkdirSync(join(root, "outside"));
  const consumer = join(root, "consumer");
  symlinkSync(join(root, "outside"), join(consumer, ".github"));
  symlinkSync(join(root, "outside", "ignore"), join(consumer, ".gitignore"));
  assert.throws(() => safeDestination(consumer, ".github/workflows/ci.yml"), /Unsafe enrollment path/);
  assert.throws(() => safeDestination(consumer, ".gitignore"), /Unsafe enrollment path/);
  assert.throws(() => safeDestination(consumer, "scripts/start.sh", new Set(["scripts"])), /Unsafe enrollment path/);
  assert.equal(safeDestination(consumer, "factory.yaml"), join(consumer, "factory.yaml"));
});

test("bootstrap accepts the owner-approved change cap and steady-state two-way-door merges", async () => {
  const { setupProblems } = await import("../scripts/factory/doctor.mjs");
  const { loadConfig } = await import("../scripts/factory/config.mjs");
  // Not the shell's FACTORY_CONFIG or FACTORY_* overrides: the checked-in policy, as committed.
  const base = loadConfig(undefined, cleanEnv());
  const rules = [
    { type: "pull_request", parameters: { required_approving_review_count: 0 } },
    { type: "update" },
    { type: "required_status_checks", parameters: { required_status_checks: [
      { context: "CI", integration_id: 15368 },
      { context: "Factory Review", integration_id: 123 },
    ] } },
  ];
  const withLimits = (limits: Record<string, number>, autonomy = { mergeTwoWayDoors: false }) => ({
    ...base, autonomy, limits,
  });

  // The cap is a policy number, not a constant: the owner raised it to two on
  // 2026-12-11 and the doctor must not fail activation for it.
  assert.deepEqual(setupProblems(withLimits({ concurrentChanges: 2 }), rules, 123), []);
  assert.deepEqual(setupProblems(withLimits({ concurrentChanges: 1 }), rules, 123), []);
  // Zero changes is not a bootstrap; two-way-door merges are steady state.
  assert.ok(setupProblems(withLimits({ concurrentChanges: 0 }), rules, 123)
    .some((problem) => problem.includes("at least one active change")));
  assert.deepEqual(setupProblems(withLimits({ concurrentChanges: 2 }, { mergeTwoWayDoors: true }), rules, 123), []);
});

test("doctor passes the checked-in steady-state policy against the live ruleset shard shape", async () => {
  const { setupProblems } = await import("../scripts/factory/doctor.mjs");
  const { loadConfig } = await import("../scripts/factory/config.mjs");
  // The live default-branch rulesets protect with deletion + non_fast_forward
  // + pull_request + required checks + code_scanning (no update rule), while
  // the owner enabled mergeTwoWayDoors. Neither should fail setup.
  const rules = [
    { type: "deletion" },
    { type: "non_fast_forward" },
    { type: "pull_request", parameters: { required_approving_review_count: 0, require_last_push_approval: false } },
    { type: "required_status_checks", parameters: { required_status_checks: [
      { context: "CI", integration_id: 15368 },
      { context: "Factory Review", integration_id: 123 },
    ] } },
    { type: "code_scanning" },
  ];
  const config = {
    ...loadConfig(undefined, cleanEnv()),
    autonomy: { mergeTwoWayDoors: true },
    limits: { concurrentChanges: 10 },
  };
  assert.deepEqual(setupProblems(config, rules, 123), []);
  // Dropping the update-restricting guards still fails.
  assert.ok(setupProblems(config, rules.filter((rule) => rule.type !== "non_fast_forward"), 123)
    .some((problem) => problem.includes("restrict default branch updates")));
});

test("doctor delivery labels resolve through the configured ready/blocked labels", () => {
  // DELIVERY_LABELS is evaluated at import time, so each env shape needs a
  // fresh process.
  const root = fileURLToPath(new URL("..", import.meta.url));
  const labels = (env: Record<string, string>) => {
    const result = spawnSync(process.execPath, [
      "--input-type=module", "-e",
      'import { DELIVERY_LABELS } from "./scripts/factory/doctor.mjs"; console.log(DELIVERY_LABELS.join(","));',
    ], { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(
    labels({ FACTORY_READY_LABEL: " custom-ready ", FACTORY_BLOCKED_LABEL: " custom:blocked " }),
    "custom-ready,factory:review,custom:blocked,needs-human",
  );
  assert.equal(
    labels({ FACTORY_READY_LABEL: "   ", FACTORY_BLOCKED_LABEL: "   " }),
    "ready-for-agent,factory:review,factory:blocked,needs-human",
  );
});

test("each lower-level command answers --help with its own usage, and only the bare command line shows the overview", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const help = (...args: string[]) => {
    const result = spawnSync(process.execPath, [join(root, "bin/mordecai.mjs"), ...args], { cwd: root, encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  for (const command of ["register-url", "register", "existing", "enroll", "doctor", "setup", "activate"]) {
    const text = help(command, "--help");
    assert.ok(text.startsWith(`Usage: mordecai ${command}`), `${command}: ${text.split("\n")[0]}`);
    assert.doesNotMatch(text, /Start here:|Lower-level commands/, command);
  }
  assert.match(help("doctor", "--help"), /--repo OWNER\/REPO/);
  for (const args of [["--help"], []]) {
    assert.match(help(...args), /^Mordecai\n\nStart here:/, JSON.stringify(args));
  }
  // A word that is no command is no reason to print the overview: it is named (exit 2), with --help or without.
  const unknown = spawnSync(process.execPath, [join(root, "bin/mordecai.mjs"), "nonsense", "--help"], { cwd: root, encoding: "utf8", env: cleanEnv() });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stderr, "Unknown command 'nonsense'. Run mordecai --help.\n");
  assert.equal(unknown.stdout, "");
});

test("the top-level help names the lower-level block, describes every command in one line, and shows --repo once", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  for (const args of [["--help"], []]) {
    const result = spawnSync(process.execPath, [join(root, "bin/mordecai.mjs"), ...args], { cwd: root, encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    const text = result.stdout;
    assert.match(text, /^Lower-level commands \(the init\/try journeys do not need these\):$/m);
    assert.doesNotMatch(text, /Lower-level onboarding/);
    const commands: [string, string][] = [
      ["init", "connect a GitHub App"], ["try", "run the enabled module once"], ["explain", "what runs"], ["sync", "regenerate"],
      ["register-url", "open GitHub's pre-filled"], ["register", "register a GitHub App"], ["existing", "print the installation URL"],
      ["enroll", "plan, or with --apply enroll"], ["doctor", "check a repository's enrollment"], ["setup", "run doctor"],
      ["activate", "activate delivery"], ["publish-bundle", "review a protected delivery candidate"],
    ];
    for (const [name, description] of commands) {
      const lines = text.split("\n").filter((line) => new RegExp(`^  ${name} {2,}\\S`).test(line));
      assert.equal(lines.length, 1, `${name}: exactly one line`);
      assert.ok(lines[0].includes(description), `${name}: ${lines[0]}`);
    }
    assert.equal(text.match(/--repo OWNER\/REPO \(repeatable\)/g)?.length, 1);
    assert.equal(text.match(/--repo OWNER\/REPO/g)?.length, 4, "enroll, doctor, setup and activate name it once each");
  }
});
