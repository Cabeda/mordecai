/**
 * E0 contract: every forge adapter answers the same scenarios the same way.
 * The scenarios are tests/forge-contract.ts, registered per adapter by
 * tests/factory-forge-contract.test.ts. This tier runs that file in a child
 * `node --test` and reports one result per forge, so the GitLab column of the
 * eval matrix is the adapter's real contract run, not a copy of it.
 */
import { join } from "node:path";
import { ROOT, cleanEnv, fail, failedResult, pass, run, settle } from "../lib.mjs";

const TEST_FILE = "tests/factory-forge-contract.test.ts";
/** Test-name prefix -> forge column. */
const PREFIX = { "memory forge": "memory", "github adapter": "github", "gitlab adapter": "gitlab", "gitlab runner": "gitlab" };

/** @returns {Array<{ name: string, ok: boolean, skipped: boolean }>} the top-level tests of a TAP stream */
export function parseTap(text) {
  const tests = [];
  for (const line of text.split("\n")) {
    const match = /^(not )?ok \d+ - (.*?)(?: # (SKIP|TODO).*)?$/.exec(line);
    if (match) tests.push({ name: match[2].trim(), ok: !match[1], skipped: match[3] !== undefined });
  }
  return tests;
}

export function forgeOf(name) {
  for (const [prefix, forge] of Object.entries(PREFIX)) if (name.startsWith(prefix)) return forge;
  return null;
}

/** One child run, shared by every scenario and forge of the tier. */
export function runContractSuite({ root = ROOT, timeoutMs = 180_000 } = {}) {
  const child = run(process.execPath, ["--disable-warning=ExperimentalWarning", "--test", "--test-reporter=tap", join(root, TEST_FILE)], {
    cwd: root,
    env: cleanEnv(),
    timeout: timeoutMs,
  });
  return { ...child, tests: parseTap(child.stdout) };
}

export function runContract({ scenarios, forges, suite }) {
  const results = [];
  for (const scenario of scenarios) {
    for (const forge of scenario.forges.filter((name) => forges.includes(name))) {
      const startedAt = Date.now();
      const base = { scenario: scenario.id, forge, tier: "contract" };
      if (suite.tests.length === 0) {
        results.push(failedResult({ ...base, error: `${TEST_FILE} produced no results (exit ${suite.status}): ${(suite.stderr || suite.stdout).slice(0, 500)}` }));
        continue;
      }
      const mine = suite.tests.filter((test) => forgeOf(test.name) === forge && !test.skipped);
      const failing = mine.filter((test) => !test.ok);
      const checks = [];
      if (mine.length === 0) checks.push(fail("contract", `no ${forge} tests in ${TEST_FILE}`));
      else if (failing.length === 0) checks.push(pass("contract", `${mine.length} adapter scenarios`));
      else for (const test of failing) checks.push(fail("contract", test.name));
      results.push(settle({ ...base, checks, startedAt }));
    }
  }
  return results;
}
