import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  decideAutomerge, decideFactoryMerge, REQUIRED_CHECKS, requiredChecksFor,
  type FactoryFacts, type PullRequestFacts,
} from "../scripts/factory/automerge-eligibility.ts";
import { signedMessage, signedVerifier } from "../scripts/factory/verdict-ledger.ts";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

// decideFactoryMerge reads the configured roles in-process; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const STUB = fileURLToPath(new URL("./fixtures/factory-merge-gh.mjs", import.meta.url));
const KEY = "test-key-not-used-by-a-live-factory";
const HEAD = "1".repeat(40);
const CONFIGURED = "CI / test";
const green = (names: readonly string[]) => names.map((name) => ({ name, conclusion: "success" }));

// ---- the predicates ----

const dependabot: PullRequestFacts = {
  number: 5, author: "app/dependabot", authorIsBot: true, baseRefName: "main", headRefName: "dependabot/npm/x",
  isDraft: false, mergeable: "MERGEABLE", commitsBehindBase: 0, labels: [], checks: green(REQUIRED_CHECKS),
};

test("configured required checks are added to the built-in ones for dependency bumps", () => {
  assert.equal(decideAutomerge(dependabot).eligible, true, "without the config nothing changes");
  assert.equal(decideAutomerge({ ...dependabot, requiredChecks: [] }).eligible, true);

  const missing = decideAutomerge({ ...dependabot, requiredChecks: [CONFIGURED] });
  assert.equal(missing.eligible, false);
  assert.deepEqual(missing.reasons, [`required check "${CONFIGURED}" never ran`]);

  const failing = decideAutomerge({ ...dependabot, requiredChecks: [CONFIGURED], checks: [...dependabot.checks, { name: CONFIGURED, conclusion: "failure" }] });
  assert.deepEqual(failing.reasons, [`required check "${CONFIGURED}" concluded failure`]);

  const pending = decideAutomerge({ ...dependabot, requiredChecks: [CONFIGURED], checks: [...dependabot.checks, { name: CONFIGURED, conclusion: null }] });
  assert.deepEqual(pending.reasons, [`required check "${CONFIGURED}" has not completed`]);

  const passing = decideAutomerge({ ...dependabot, requiredChecks: [CONFIGURED], checks: [...dependabot.checks, { name: CONFIGURED, conclusion: "success" }] });
  assert.equal(passing.eligible, true);
});

test("a configured list can never remove a built-in required check", () => {
  assert.deepEqual(requiredChecksFor(undefined), [...REQUIRED_CHECKS]);
  assert.deepEqual(requiredChecksFor([]), [...REQUIRED_CHECKS]);
  assert.deepEqual(requiredChecksFor(["CI", CONFIGURED, CONFIGURED]), [...REQUIRED_CHECKS, CONFIGURED]);
  // The configured list names only a subset; the built-in "Build" still decides.
  const noBuild = { ...dependabot, requiredChecks: ["CI"], checks: dependabot.checks.filter((check) => check.name !== "Build") };
  assert.deepEqual(decideAutomerge(noBuild).reasons, ['required check "Build" never ran']);
});

function factory(overrides: Partial<FactoryFacts> = {}): FactoryFacts {
  const signature = createHmac("sha256", KEY).update(signedMessage(HEAD, "approve")).digest("hex");
  return {
    number: 33, author: "mordecai-factory[bot]", baseRefName: "main", headRefName: "factory/21-x", isDraft: false,
    mergeable: "MERGEABLE", commitsBehindBase: 0, labels: [], files: ["README.md"],
    checks: green([...REQUIRED_CHECKS, "Factory Review"]), headRefOid: HEAD, verify: signedVerifier(KEY),
    reviews: [{ author: "mordecai-factory[bot]", createdAt: "2026-01-03T12:00:00Z", body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${HEAD}:${signature} -->` }],
    ...overrides,
  };
}

test("a factory Change needs the configured checks too, and without them behaves as before", () => {
  // The author comparison reads the configured implementer; the shipped config's is mordecai-factory.
  const base = factory();
  const plain = decideFactoryMerge(base);
  assert.equal(plain.eligible, true, plain.reasons.join("; "));
  assert.deepEqual(decideFactoryMerge({ ...base, requiredChecks: [] }), plain);

  const missing = decideFactoryMerge({ ...base, requiredChecks: [CONFIGURED] });
  assert.equal(missing.eligible, false);
  assert.ok(missing.reasons.includes(`required check "${CONFIGURED}" never ran`), missing.reasons.join("; "));
  assert.equal(missing.reasons.length, plain.reasons.length + 1);

  const failing = decideFactoryMerge({ ...base, requiredChecks: [CONFIGURED], checks: [...base.checks, { name: CONFIGURED, conclusion: "failure" }] });
  assert.ok(failing.reasons.includes(`required check "${CONFIGURED}" concluded failure`));

  const passing = decideFactoryMerge({ ...base, requiredChecks: [CONFIGURED], checks: [...base.checks, { name: CONFIGURED, conclusion: "success" }] });
  assert.deepEqual(passing.reasons, plain.reasons);
});

// ---- the runners: the configured list reaches the predicate ----

function world(context: { after: (fn: () => void) => void }, yaml: string, state: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-required-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(dir, "factory.yaml"), yaml);
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  return (script: string) => spawnSync(process.execPath, [join(ROOT, script)], {
    cwd: dir, encoding: "utf8",
    env: cleanEnv({
      PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_MERGE_GH: join(dir, "state.json"),
      GITHUB_REPOSITORY: "o/r", DRY_RUN: "true", FACTORY_APP_SLUG: "acme-bot", FACTORY_APP_KEY: KEY,
      FACTORY_CONFIG: join(dir, "factory.yaml"),
    }),
  });
}

const yamlWith = (required: string[]) =>
  `version: 1\nmodules:\n  delivery:\n    merge: twoWayDoors\n${required.length ? `    checks:\n      required: [${required.map((name) => `"${name}"`).join(", ")}]\n` : ""}`;

test("automerge-run holds a bump back until the configured checks pass", (context) => {
  const prs = [{ number: 5, author: { login: "app/dependabot", is_bot: true }, baseRefName: "main", headRefName: "dependabot/npm/x", isDraft: false, mergeable: "MERGEABLE", labels: [] }];
  const checkRuns = (extra: unknown[]) => [...green(REQUIRED_CHECKS), ...extra];
  const outcome = (required: string[], extra: unknown[]) =>
    world(context, yamlWith(required), { prs, checkRuns: checkRuns(extra) })("scripts/factory/automerge-run.ts");

  const unconfigured = outcome([], []);
  assert.equal(unconfigured.status, 0, unconfigured.stderr);
  assert.match(unconfigured.stdout, /#5 \(dependabot\/npm\/x\) — eligible/);

  const missing = outcome([CONFIGURED], []);
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stdout, new RegExp(`not eligible: required check "${CONFIGURED}" never ran`));

  const failing = outcome([CONFIGURED], [{ name: CONFIGURED, conclusion: "failure" }]);
  assert.match(failing.stdout, new RegExp(`not eligible: required check "${CONFIGURED}" concluded failure`));

  const passing = outcome([CONFIGURED], [{ name: CONFIGURED, conclusion: "success" }]);
  assert.match(passing.stdout, /#5 \(dependabot\/npm\/x\) — eligible/);
});

test("factory-merge-run will not merge a Change whose configured checks are missing or red", (context) => {
  const signature = createHmac("sha256", KEY).update(signedMessage(HEAD, "approve")).digest("hex");
  const prs = [{ number: 33, author: { login: "app/acme-bot" }, baseRefName: "main", headRefName: "factory/21-x", headRefOid: HEAD, isDraft: false, mergeable: "MERGEABLE", labels: [] }];
  const detail = {
    files: [{ path: "README.md" }], reviews: [],
    comments: [{ author: { login: "app/acme-bot" }, createdAt: "2026-01-03T12:00:00Z", body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${HEAD}:${signature} -->` }],
  };
  const rollup = (extra: unknown[]) => [...green([...REQUIRED_CHECKS, "Factory Review"]), ...extra];
  const outcome = (required: string[], extra: unknown[]) =>
    world(context, yamlWith(required), { prs, detail, rollup: rollup(extra) })("scripts/factory/factory-merge-run.ts");

  const unconfigured = outcome([], []);
  assert.equal(unconfigured.status, 0, unconfigured.stderr);
  assert.match(unconfigured.stdout, /would merge #33/);

  const missing = outcome([CONFIGURED], []);
  assert.match(missing.stdout, new RegExp(`not eligible: .*required check "${CONFIGURED}" never ran`));
  assert.doesNotMatch(missing.stdout, /would merge/);

  const failing = outcome([CONFIGURED], [{ name: CONFIGURED, conclusion: "FAILURE" }]);
  assert.match(failing.stdout, new RegExp(`required check "${CONFIGURED}" concluded failure`));
  assert.doesNotMatch(failing.stdout, /would merge/);

  const passing = outcome([CONFIGURED], [{ name: CONFIGURED, conclusion: "SUCCESS" }]);
  assert.match(passing.stdout, /would merge #33/);
});
