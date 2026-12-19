import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  configuredOneWayPaths, decideFactoryMerge, isTwoWayDoor, ONE_WAY_PATHS, REQUIRED_CHECKS, type FactoryFacts,
} from "../scripts/factory/automerge-eligibility.ts";
import { applyFactoryEnvOverrides, legacyConfigFrom, legacyExtrasProblems, loadConfig } from "../scripts/factory/config.mjs";
import { canPromote } from "../scripts/factory/promotion.ts";
import { oneWayRules, pathGlobProblem, pathGlobToRegExp } from "../scripts/factory/path-globs.mjs";
import { ConfigV1Error, normalizeConfig, validateConfigV1 } from "../scripts/factory/modules.mjs";
import { parseSimpleYaml } from "../scripts/factory/factory-yaml.mjs";
import { convertLegacy, equivalenceReport } from "../scripts/factory/sync/convert.mjs";
import { signedMessage, signedVerifier } from "../scripts/factory/verdict-ledger.ts";
import { scrubProcessEnv } from "./fixtures/clean-env.ts";

// decideFactoryMerge reads the configured roles in-process; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

/** Paths that were generic rules only because the first consumer needed them. */
const FORMER_CONSUMER_PATHS = [
  "prisma/migrations/20260101_init/migration.sql",
  "prisma/schema.prisma",
  "src/lib/auth.server.ts",
  "src/pages/api/auth/login.ts",
  "src/pages/api/cron/tick.ts",
  "src/pages/api/push/send.ts",
  "src/lib/merge-players.server.ts",
  "src/lib/invite.server.ts",
  "scheduler/index.ts",
  "android-app/app/build.gradle.kts",
  "fly.toml",
  "Dockerfile",
  "deploy/web.yml",
  "scripts/backfill-users.ts",
  "scripts/route-coverage.ts",
  "docs/billing.md",
];

const GENERIC_PATHS = [
  "factory.yaml", "factory.json", ".github/workflows/ci.yml", "scripts/factory/decisions.ts", ".factory-runtime/x",
  ".gitmodules", "factory-kit/config.schema.json", ".opencode/agents/fixer.md", "AGENTS.md", "package.json",
  "pnpm-lock.yaml", "scripts/ci-gate.sh", "scripts/check-pr-closing-keyword.mjs", "vitest.config.ts",
];

test("a path that only made sense for one consumer is no longer a one-way door by default", () => {
  for (const file of FORMER_CONSUMER_PATHS) {
    assert.equal(isTwoWayDoor([file]).eligible, true, `${file} must not match the generic rules`);
  }
  for (const rule of ONE_WAY_PATHS) {
    for (const file of FORMER_CONSUMER_PATHS) assert.equal(rule.match.test(file), false, `${rule.match} matches ${file}`);
  }
});

test("the generic rules still hold", () => {
  for (const file of GENERIC_PATHS) {
    const verdict = isTwoWayDoor([file]);
    assert.equal(verdict.eligible, false, file);
    assert.match(verdict.reasons[0], new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is .* — a one-way door$`));
  }
  assert.equal(isTwoWayDoor(["README.md", "src/app.ts"]).eligible, true);
});

test("a configured glob makes its paths one-way, and only those", () => {
  const configured = ["prisma/migrations/", "src/lib/*auth*.server.ts", "**/*.sql", "scheduler/**"];
  for (const file of ["prisma/migrations/1/migration.sql", "src/lib/auth.server.ts", "db/seed.sql", "seed.sql", "scheduler/a/b.ts"]) {
    const verdict = isTwoWayDoor([file], configured);
    assert.equal(verdict.eligible, false, file);
    assert.match(verdict.reasons[0], /a one-way path declared in factory\.yaml — a one-way door$/);
  }
  for (const file of ["prisma/schema.prisma", "src/lib/nested/auth.server.ts", "src/lib/auth.ts", "docs/readme.md", "scheduler.md"]) {
    assert.equal(isTwoWayDoor([file], configured).eligible, true, file);
  }
  assert.equal(isTwoWayDoor(["prisma/migrations/1.sql"], []).eligible, true, "without the list the path is two-way");
});

test("configured paths can only add to the generic rules, never remove one", () => {
  const unrelated = ["docs/", "README.md"];
  for (const file of GENERIC_PATHS) {
    const without = isTwoWayDoor([file]);
    const withList = isTwoWayDoor([file], unrelated);
    assert.equal(withList.eligible, false, `${file} stays one-way`);
    assert.deepEqual(withList.reasons, without.reasons, "the generic reason is the one reported");
  }
  assert.deepEqual(oneWayRules(undefined), []);
  assert.deepEqual(oneWayRules([]), []);
});

test("glob syntax: * stays in a segment, ** crosses them, a trailing / is a directory, the rest is literal", () => {
  const match = (glob: string, file: string) => pathGlobToRegExp(glob).test(file);
  assert.equal(match("src/*.ts", "src/a.ts"), true);
  assert.equal(match("src/*.ts", "src/a/b.ts"), false);
  assert.equal(match("src/**/*.ts", "src/a/b.ts"), true);
  assert.equal(match("src/**/*.ts", "src/b.ts"), true, "** followed by / matches zero directories");
  assert.equal(match("**/migrations/", "a/b/migrations/1.sql"), true);
  assert.equal(match("**/migrations/", "migrations/1.sql"), true);
  assert.equal(match("db/", "db/x/y"), true);
  assert.equal(match("db/", "db"), false);
  assert.equal(match("a?c", "abc"), true);
  assert.equal(match("a?c", "a/c"), false);
  assert.equal(match("a.b", "axb"), false, "a dot is a dot");
  assert.equal(match("[id].ts", "[id].ts"), true, "brackets are literal");
  assert.equal(match("Fly.toml", "fly.toml"), false, "case-sensitive");
  assert.equal(match("src", "src/a"), false, "no trailing slash: the exact path");
});

test("a glob that is empty, absolute, traversing, long or has control characters is refused", () => {
  for (const bad of ["", "  ", "/etc/passwd", "~/x", "C:/x", "a/../b", "a\\b", "a\nb", "x".repeat(201), 3, null]) {
    assert.notEqual(pathGlobProblem(bad), null, JSON.stringify(bad));
    assert.throws(() => oneWayRules([bad as string]), /Invalid oneWayPaths entry/);
  }
  assert.equal(pathGlobProblem("a/b/**"), null);
  assert.throws(() => isTwoWayDoor(["a"], ["/abs"]), /Invalid oneWayPaths entry/);
});

// ---- the merge decision ----

const KEY = "test-key-not-used-by-a-live-factory";
const HEAD = "1".repeat(40);
function factory(overrides: Partial<FactoryFacts> = {}): FactoryFacts {
  const signature = createHmac("sha256", KEY).update(signedMessage(HEAD, "approve")).digest("hex");
  return {
    number: 33, author: "mordecai-factory[bot]", baseRefName: "main", headRefName: "factory/21-x", isDraft: false,
    mergeable: "MERGEABLE", commitsBehindBase: 0, labels: [], files: ["db/migrations/1.sql"],
    checks: [...REQUIRED_CHECKS, "Factory Review"].map((name) => ({ name, conclusion: "success" })),
    headRefOid: HEAD, verify: signedVerifier(KEY),
    reviews: [{ author: "mordecai-factory[bot]", createdAt: "2026-01-03T12:00:00Z", body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${HEAD}:${signature} -->` }],
    ...overrides,
  };
}

test("decideFactoryMerge holds a configured one-way path and lands it without the list", () => {
  const plain = decideFactoryMerge(factory());
  assert.equal(plain.eligible, true, plain.reasons.join("; "));
  const held = decideFactoryMerge(factory({ oneWayPaths: ["db/migrations/"] }));
  assert.equal(held.eligible, false);
  assert.deepEqual(held.reasons, ["db/migrations/1.sql is a one-way path declared in factory.yaml — a one-way door"]);
  // A generic rule holds whatever the list says.
  const workflow = decideFactoryMerge(factory({ files: [".github/workflows/x.yml"], oneWayPaths: ["db/"] }));
  assert.deepEqual(workflow.reasons, [".github/workflows/x.yml is the workflows that run the factory — a one-way door"]);
});

test("canPromote consults the configured one-way paths", () => {
  const finding = {
    confidence: "high", cost: "S", files: ["db/migrations/1.sql"], repro: ["run it"],
    autonomy: { door: "two-way", rollback: "revert", effects: "none", decisions: [] },
  };
  assert.equal(canPromote(finding), true);
  assert.equal(canPromote(finding, ["db/migrations/"]), false);
});

// ---- the configuration ----

function scratch(context: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-one-way-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("version 1: modules.delivery.oneWayPaths is validated, listed and defaults to none", () => {
  const v1 = (oneWayPaths?: unknown) => ({ version: 1, modules: { delivery: oneWayPaths === undefined ? {} : { oneWayPaths } } });
  assert.deepEqual(normalizeConfig(v1()).delivery.oneWayPaths, []);
  assert.deepEqual(normalizeConfig(v1()).modules.delivery.oneWayPaths, []);
  const config = normalizeConfig(v1(["db/migrations/", "deploy/**"]));
  assert.deepEqual(config.delivery.oneWayPaths, ["db/migrations/", "deploy/**"]);
  assert.deepEqual(config.modules.delivery.oneWayPaths, ["db/migrations/", "deploy/**"]);
  assert.equal(config.sources["modules.delivery.oneWayPaths"], "file");
  assert.deepEqual(configuredOneWayPaths(config), ["db/migrations/", "deploy/**"]);
  const issues = validateConfigV1(v1(["ok/", "/abs", "a/../b", "", 7, "ok/"]));
  assert.deepEqual(issues.map((issue) => issue.path), [
    "modules.delivery.oneWayPaths[1]", "modules.delivery.oneWayPaths[2]", "modules.delivery.oneWayPaths[3]",
    "modules.delivery.oneWayPaths[4]", "modules.delivery.oneWayPaths",
  ]);
  assert.match(issues[0].message, /must not be absolute/);
  assert.match(issues.at(-1)!.message, /duplicates/);
  assert.throws(() => normalizeConfig(v1("db/")), ConfigV1Error);
});

test("a legacy file's delivery.oneWayPaths is validated when it loads and reaches the modules view", (context) => {
  const dir = scratch(context);
  const legacy = (extra: string) => `identity: master\nidentities:\n  master:\n    login: factory[bot]\nroles: {}\n${extra}`;
  const write = (text: string) => {
    const file = join(dir, "factory.yaml");
    writeFileSync(file, text);
    return file;
  };
  const config = loadConfig(write(legacy("delivery:\n  oneWayPaths:\n    - db/migrations/\n    - deploy/**\n")), {});
  assert.deepEqual(config.modules.delivery.oneWayPaths, ["db/migrations/", "deploy/**"]);
  assert.deepEqual(configuredOneWayPaths(config), ["db/migrations/", "deploy/**"]);
  assert.deepEqual(loadConfig(write(legacy("")), {}).modules.delivery.oneWayPaths, []);
  assert.throws(() => loadConfig(write(legacy("delivery:\n  oneWayPaths:\n    - /etc\n")), {}), /delivery\.oneWayPaths\[0\]: must not be absolute/);
  assert.throws(() => loadConfig(write(legacy("delivery:\n  oneWayPaths: db/\n")), {}), /delivery\.oneWayPaths: expected a list of path globs/);
  assert.deepEqual(legacyExtrasProblems({ delivery: { oneWayPaths: ["ok/"] } }), []);
});

test("conversion carries oneWayPaths from the legacy shape to version 1 and the gate agrees", () => {
  const legacy = parseSimpleYaml(`${EXAMPLE_LEGACY}delivery:\n  oneWayPaths:\n    - db/migrations/\n    - deploy/**\n`);
  const { yaml } = convertLegacy(legacy);
  const converted = applyFactoryEnvOverrides(normalizeConfig(parseSimpleYaml(yaml)), SLUG_ENV);
  assert.deepEqual(converted.delivery.oneWayPaths, ["db/migrations/", "deploy/**"]);
  assert.deepEqual(equivalenceReport(legacyConfigFrom(legacy, SLUG_ENV), converted).differences, []);
  const dropped = { ...converted, delivery: { ...converted.delivery, oneWayPaths: [] } };
  assert.ok(equivalenceReport(legacyConfigFrom(legacy, SLUG_ENV), dropped).differences.some((line: string) => line.startsWith("delivery.oneWayPaths: ")));
});

const SLUG_ENV = { FACTORY_APP_SLUG: "example-app" };

const EXAMPLE_LEGACY = `identity: master
identities:
  master:
    login: example-app[bot]
roles:
  reviewer:
    permissions:
      contents: read
      pull_requests: write
      issues: read
      checks: write
  implementer:
    permissions:
      contents: write
      pull_requests: write
      issues: write
  merger:
    permissions:
      contents: write
      pull_requests: write
      issues: read
autonomy:
  mergeTwoWayDoors: true
`;
