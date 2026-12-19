import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { claAllowlist, legacyLogins, loadConfig } from "../scripts/factory/config.mjs";
import { ConfigV1Error, normalizeConfig, validateConfigV1 } from "../scripts/factory/modules.mjs";
import { isBot } from "../scripts/factory/blocked-nudge.ts";
import { ledgerWriters } from "../scripts/factory/decisions.ts";
import { scrubProcessEnv } from "./fixtures/clean-env.ts";

// loadConfig runs in-process here; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const OLD = "old-factory[bot]";
const FILE = `version: 1
owner: owner
modules:
  delivery: {}
overrides:
  legacyLogins:
    - ${OLD}
`;

function scratch(context: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-legacy-logins-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("no legacy login is trusted unless the configuration lists one", () => {
  const shipped = loadConfig(undefined, { FACTORY_OWNER: "owner" });
  assert.deepEqual(legacyLogins(shipped), []);
  const allowlist = claAllowlist(shipped).split(",");
  assert.ok(allowlist.includes("owner"));
  assert.ok(allowlist.includes("mordecai-factory[bot]"));
  assert.equal(allowlist.length, new Set(allowlist).size);
  assert.equal(allowlist.some((entry) => entry === OLD), false);
});

test("overrides.legacyLogins feeds the readers", (context) => {
  const dir = scratch(context);
  const file = join(dir, "factory.yaml");
  writeFileSync(file, FILE);
  const config = loadConfig(file, {});
  assert.deepEqual(legacyLogins(config), [OLD]);
  assert.ok(claAllowlist(config).split(",").includes(OLD));
  assert.equal(claAllowlist(config).split(",").filter((entry) => entry === "mordecai-factory[bot]").length, 1);
});

test("version 1: overrides.legacyLogins is validated and lands on the one identity", () => {
  const v1 = (legacyLoginsValue?: unknown) => ({ version: 1, modules: {}, ...(legacyLoginsValue === undefined ? {} : { overrides: { legacyLogins: legacyLoginsValue } }) });
  assert.deepEqual(legacyLogins(normalizeConfig(v1())), []);
  const config = normalizeConfig(v1([OLD, "older-factory[bot]"]));
  assert.deepEqual(legacyLogins(config), [OLD, "older-factory[bot]"]);
  assert.deepEqual(config.identities.master.legacyLogins, [OLD, "older-factory[bot]"]);
  assert.equal(config.sources["overrides.legacyLogins"], "file");
  const issues = validateConfigV1(v1([OLD, "plain", OLD]));
  assert.deepEqual(issues.map((issue) => issue.path), ["overrides.legacyLogins[1]", "overrides.legacyLogins"]);
  assert.throws(() => normalizeConfig(v1("old-factory[bot]")), ConfigV1Error);
  // The identity itself is unchanged: the legacy list is extra, not a replacement.
  assert.equal(config.identities.master.login, "mordecai-factory[bot]");
});

test("a configured legacy login is a machine to the blocked-nudge, an unconfigured one is not recognised as the factory", (context) => {
  const dir = scratch(context);
  const file = join(dir, "factory.yaml");
  writeFileSync(file, FILE);
  const before = process.env.FACTORY_CONFIG;
  context.after(() => {
    if (before === undefined) delete process.env.FACTORY_CONFIG;
    else process.env.FACTORY_CONFIG = before;
  });
  process.env.FACTORY_CONFIG = file;
  assert.equal(isBot("old-factory"), true, "the bare slug of a configured legacy login");
  assert.equal(isBot(OLD), true);
  delete process.env.FACTORY_CONFIG;
  assert.equal(isBot("old-factory"), false, "no configuration, no special login");
});

test("the ledger writers include the configured legacy logins and nothing else extra", (context) => {
  const dir = scratch(context);
  const file = join(dir, "factory.yaml");
  writeFileSync(file, FILE);
  const before = process.env.FACTORY_CONFIG;
  context.after(() => {
    if (before === undefined) delete process.env.FACTORY_CONFIG;
    else process.env.FACTORY_CONFIG = before;
  });
  delete process.env.FACTORY_CONFIG;
  const plain = ledgerWriters("owner");
  assert.equal(plain.has(OLD), false);
  assert.equal(plain.has("owner"), true);
  process.env.FACTORY_CONFIG = file;
  const configured = ledgerWriters("owner");
  assert.equal(configured.has(OLD), true);
  assert.deepEqual([...configured].filter((login) => !plain.has(login)), [OLD]);
});
