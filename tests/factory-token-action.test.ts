import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MODULE_NAMES, modulePermissions } from "../scripts/factory/modules.mjs";
import { ROLE_MODULE, mintPermissions, roleEnabled } from "../scripts/factory/role-permissions.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const REVIEWER = { contents: "read", pull_requests: "write", issues: "read", checks: "write" };

test("an empty permission set is never requested", () => {
  assert.throws(() => mintPermissions("merger", undefined, {}), /Role merger has no permissions.*modules\.delivery \(with merge: twoWayDoors\)/);
  assert.throws(() => mintPermissions("implementer", { contents: "read" }, {}), /Role implementer .*Enable modules\.delivery/);
  assert.throws(() => mintPermissions("reviewer", {}, REVIEWER), /no permissions: an empty request means every installation permission/);
  assert.throws(() => mintPermissions("reviewer", [], REVIEWER), /no permissions/);
  assert.throws(() => mintPermissions("reviewer", null, REVIEWER), /no permissions/);
  assert.throws(() => mintPermissions("reviewer", undefined, undefined), /Role reviewer has no permissions/);
});

test("a request is the role profile or a subset of it", () => {
  assert.deepEqual(mintPermissions("reviewer", undefined, REVIEWER), REVIEWER);
  assert.deepEqual(mintPermissions("reviewer", { checks: "write" }, REVIEWER), { checks: "write" });
  assert.throws(() => mintPermissions("reviewer", { contents: "write" }, REVIEWER), /contents:write exceeds role profile/);
  assert.throws(() => mintPermissions("reviewer", { actions: "read" }, REVIEWER), /actions:read exceeds role profile/);
  assert.throws(() => mintPermissions("reviewer", { contents: "admin" }, REVIEWER), /exceeds/);
  assert.throws(() => mintPermissions("reviewer", { constructor: "read" }, REVIEWER), /exceeds/);
});

test("the module named for each role is the one that grants it permissions", () => {
  const none = Object.fromEntries(MODULE_NAMES.map((name: string) => [name, { enabled: false }]));
  const enable = (module: string) => {
    const [name, merge] = module === "delivery (with merge: twoWayDoors)" ? ["delivery", "twoWayDoors"] : [module, "manual"];
    return { ...none, [name]: { enabled: true, merge, publish: "digest" } };
  };
  const roles = Object.keys(modulePermissions(none));
  assert.deepEqual(Object.keys(ROLE_MODULE).sort(), [...roles].sort());
  const moduleOf: Record<string, string> = ROLE_MODULE;
  for (const role of roles) {
    assert.deepEqual(modulePermissions(none)[role], {}, `${role} is off with every module off`);
    assert.ok(Object.keys(modulePermissions(enable(moduleOf[role]))[role]).length > 0, `${moduleOf[role]} enables ${role}`);
  }
  assert.equal(roleEnabled({ roles: { merger: { permissions: {} } } }, "merger"), false);
  assert.equal(roleEnabled({ roles: { reviewer: { permissions: REVIEWER } } }, "reviewer"), true);
  assert.equal(roleEnabled({ roles: {} }, "reviewer"), false);
});

// ---------------------------------------------------------------- the action script itself

const action = readFileSync(join(root, ".github/actions/factory-token/action.yml"), "utf8");
const script = (() => {
  const lines = action.split("\n");
  const start = lines.findIndex((line) => line.trim() === "script: |");
  assert.ok(start >= 0);
  const indent = lines[start].length - lines[start].trimStart().length;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && line.length - line.trimStart().length <= indent) break;
    body.push(line.slice(indent + 2));
  }
  return body.join("\n");
})();

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/**
 * Runs the composite's github-script body as actions/github-script would. The
 * Octokit stub fails loudly, so a test that reaches it proves the script went
 * past every local check toward the network.
 */
async function mint(workspace: string, config: string, env: Record<string, string>) {
  const saved = { ...process.env };
  Object.assign(process.env, {
    GITHUB_WORKSPACE: workspace, FACTORY_CONFIG: config, FACTORY_APP_SLUG: "acme-bot",
    FACTORY_IDENTITIES: "", FACTORY_LEGACY_ID: "123", FACTORY_LEGACY_KEY: KEY, FACTORY_PERMISSIONS: "", ...env,
  });
  const github = { constructor: function Octokit() { throw new Error("NETWORK REACHED"); } };
  const core = { setSecret() {}, setOutput() {}, info() {} };
  try {
    await new AsyncFunction("require", "github", "context", "core", script)(createRequire(import.meta.url), github, { repo: { owner: "acme", repo: "app" } }, core);
    return "minted";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function reviewOnly() {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-token-"));
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  pullRequestReview: {}\n");
  return dir;
}

test("the token action refuses a role its modules leave disabled, before any credential is used", async () => {
  const dir = reviewOnly();
  try {
    const config = join(dir, "factory.yaml");
    assert.match(await mint(root, config, { FACTORY_ROLE: "implementer" }), /^Role implementer has no permissions: it is disabled by factory\.yaml modules\. Enable modules\.delivery to use it\.$/);
    assert.match(await mint(root, config, { FACTORY_ROLE: "merger", FACTORY_PERMISSIONS: '{"pull_requests":"write"}' }), /Role merger has no permissions/);
    assert.match(await mint(root, config, { FACTORY_ROLE: "reviewer", FACTORY_PERMISSIONS: "{}" }), /an empty request means every installation permission/);
    assert.match(await mint(root, config, { FACTORY_ROLE: "reviewer", FACTORY_PERMISSIONS: '{"contents":"write"}' }), /exceeds role profile/);
    // An enabled role with a subset request goes on to authenticate.
    assert.equal(await mint(root, config, { FACTORY_ROLE: "reviewer", FACTORY_PERMISSIONS: '{"checks":"write"}' }), "NETWORK REACHED");
    assert.equal(await mint(root, config, { FACTORY_ROLE: "reviewer" }), "NETWORK REACHED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a runtime pin older than the helper still cannot mint an empty token", async () => {
  const dir = reviewOnly();
  const workspace = mkdtempSync(join(tmpdir(), "mordecai-old-pin-"));
  try {
    cpSync(join(root, "scripts/factory"), join(workspace, "scripts/factory"), { recursive: true });
    rmSync(join(workspace, "scripts/factory/role-permissions.mjs"));
    const config = join(dir, "factory.yaml");
    // The inline fallback's wording: proves the helper was not loaded.
    assert.equal(await mint(workspace, config, { FACTORY_ROLE: "implementer" }),
      "Role implementer has no permissions: it is disabled by factory.yaml modules. Enable the module that uses it.");
    assert.match(await mint(workspace, config, { FACTORY_ROLE: "reviewer", FACTORY_PERMISSIONS: "{}" }), /an empty request/);
    assert.match(await mint(workspace, config, { FACTORY_ROLE: "reviewer", FACTORY_PERMISSIONS: '{"contents":"admin"}' }), /exceeds role profile/);
    assert.equal(await mint(workspace, config, { FACTORY_ROLE: "reviewer" }), "NETWORK REACHED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  }
});
