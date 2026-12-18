import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  decideAutomerge, decideFactoryMerge, REQUIRED_CHECKS, requiredChecksFor,
  type FactoryFacts, type PullRequestFacts,
} from "../scripts/factory/automerge-eligibility.ts";
import { signedMessage, signedVerifier } from "../scripts/factory/verdict-ledger.ts";
import { loadConfig } from "../scripts/factory/config.mjs";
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

/**
 * What the fake gh serves for `prs`: one repository, a commit for each branch the runners name, `compare` for every
 * base...head pair (`behind[number]` commits behind, else 0) and the check runs of each head (`checkRuns`, a list).
 * The fake answers only for these, so a runner that swaps base and head, or asks about another number or repository, fails.
 */
function githubState(raw: Record<string, any>) {
  const { behind = {}, checkRuns, ...rest } = raw;
  const sha = (name: string) => createHash("sha1").update(name).digest("hex");
  const refs: Record<string, string> = {};
  const compare: Record<string, number> = {};
  const runs: Record<string, unknown> = {};
  for (const pr of raw.prs as Array<{ number: number; baseRefName: string; headRefName: string }>) {
    refs[pr.baseRefName] = sha(`base:${pr.baseRefName}`);
    refs[pr.headRefName] = sha(`head:${pr.headRefName}`);
    compare[`${refs[pr.baseRefName]}...${refs[pr.headRefName]}`] = behind[pr.number] ?? 0;
    if (checkRuns !== undefined) runs[refs[pr.headRefName]] = checkRuns;
  }
  return { ...rest, repo: "o/r", refs, compare, checkRuns: runs };
}

function world(context: { after: (fn: () => void) => void }, yaml: string, rawState: Record<string, unknown>) {
  const state = githubState(rawState);
  const dir = mkdtempSync(join(tmpdir(), "mordecai-required-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(dir, "factory.yaml"), yaml);
  writeFileSync(join(dir, "state.json"), JSON.stringify(state));
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const run = (script: string, env: Record<string, string | undefined> = {}) => spawnSync(process.execPath, [join(ROOT, script)], {
    cwd: dir, encoding: "utf8",
    env: cleanEnv({
      PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_MERGE_GH: join(dir, "state.json"), FAKE_MERGE_GH_LOG: log,
      GITHUB_REPOSITORY: "o/r", DRY_RUN: "true", FACTORY_APP_SLUG: "acme-bot", FACTORY_APP_KEY: KEY,
      FACTORY_CONFIG: join(dir, "factory.yaml"), ...env,
    }),
  });
  /** Every gh call the run made, as argv. */
  return Object.assign(run, { calls: (): string[][] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) });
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

// ---- the merge gate always requires the Factory Review check ----

test("a factory Change without a passing Factory Review check is never eligible, with or without configured checks", () => {
  const base = factory();
  const without = (names: string[]) => base.checks.filter((check) => !names.includes(check.name));
  for (const requiredChecks of [undefined, [], [CONFIGURED]]) {
    const configured = requiredChecks?.includes(CONFIGURED) ? green([CONFIGURED]) : [];
    const absent = decideFactoryMerge({ ...base, requiredChecks, checks: [...without(["Factory Review"]), ...configured] });
    assert.equal(absent.eligible, false, JSON.stringify(requiredChecks));
    assert.deepEqual(absent.reasons, ['required check "Factory Review" never ran'], JSON.stringify(requiredChecks));
    const red = decideFactoryMerge({ ...base, requiredChecks, checks: [...without(["Factory Review"]), { name: "Factory Review", conclusion: "failure" }, ...configured] });
    assert.deepEqual(red.reasons, ['required check "Factory Review" concluded failure']);
    const ok = decideFactoryMerge({ ...base, requiredChecks, checks: [...base.checks, ...configured] });
    assert.equal(ok.eligible, true, ok.reasons.join("; "));
  }
});

// ---- a legacy file's delivery.requiredChecks reaches the gate ----

const CONVOCADOS_LEGACY = join(ROOT, "examples/convocados.factory.yaml");
const LEGACY_REQUIRED = "CI / legacy";
const legacyYaml = (checks: string[]) =>
  `${readFileSync(CONVOCADOS_LEGACY, "utf8")}\ndelivery:\n  requiredChecks: [${checks.map((name) => `"${name}"`).join(", ")}]\n`;

test("a legacy file's delivery.requiredChecks becomes modules.delivery.requiredChecks", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-legacy-checks-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "factory.yaml"), legacyYaml([LEGACY_REQUIRED, "lint"]));
  const config = loadConfig(join(dir, "factory.yaml"), {});
  assert.equal(config.version, 0, "still the legacy shape");
  assert.deepEqual(config.modules.delivery.requiredChecks, [LEGACY_REQUIRED, "lint"]);
  writeFileSync(join(dir, "none.yaml"), readFileSync(CONVOCADOS_LEGACY, "utf8"));
  assert.deepEqual(loadConfig(join(dir, "none.yaml"), {}).modules.delivery.requiredChecks, []);
});

test("factory-merge-run refuses a Change that lacks the check a legacy file requires", (context) => {
  const signature = createHmac("sha256", KEY).update(signedMessage(HEAD, "approve")).digest("hex");
  const prs = [{ number: 33, author: { login: "app/acme-bot" }, baseRefName: "main", headRefName: "factory/21-x", headRefOid: HEAD, isDraft: false, mergeable: "MERGEABLE", labels: [] }];
  const detail = {
    files: [{ path: "README.md" }], reviews: [],
    comments: [{ author: { login: "app/acme-bot" }, createdAt: "2026-01-03T12:00:00Z", body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${HEAD}:${signature} -->` }],
  };
  const outcome = (extra: unknown[]) =>
    world(context, legacyYaml([LEGACY_REQUIRED]), { prs, detail, rollup: [...green([...REQUIRED_CHECKS, "Factory Review"]), ...extra] })("scripts/factory/factory-merge-run.ts");

  const missing = outcome([]);
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stdout, new RegExp(`not eligible: .*required check "${LEGACY_REQUIRED}" never ran`));
  assert.doesNotMatch(missing.stdout, /would merge/);
  const passing = outcome([{ name: LEGACY_REQUIRED, conclusion: "SUCCESS" }]);
  assert.match(passing.stdout, /would merge #33/);
});

// ---- an unreadable factory.yaml holds every bump instead of crashing the run ----

test("automerge-run holds every bump, prints why and exits non-zero when factory.yaml cannot be read", (context) => {
  const prs = [5, 6].map((number) => ({ number, author: { login: "app/dependabot", is_bot: true }, baseRefName: "main", headRefName: `dependabot/npm/x${number}`, isDraft: false, mergeable: "MERGEABLE", labels: [] }));
  const state = { prs, checkRuns: green(REQUIRED_CHECKS) };
  // A legacy-shaped file with a modules: key: the loader refuses it.
  const unreadable = "owner: acme\nmodules:\n  delivery: {}\n";
  const result = world(context, unreadable, state)("scripts/factory/automerge-run.ts");
  const reason = "factory.yaml could not be read: modules: requires a version: 1 line in factory.yaml; run `mordecai sync --migrate --sha <commit> --runtime PATH` to convert this file.";
  assert.equal(result.status, 1);
  assert.equal(result.stderr, `${reason}\n`, "one line, no stack trace");
  assert.equal(result.stdout, [5, 6].map((number) => `#${number} (dependabot/npm/x${number}) — not eligible: ${reason} (held)\n`).join(""));

  // A readable file still reports eligible bumps and exits 0.
  const fine = world(context, yamlWith([]), state)("scripts/factory/automerge-run.ts");
  assert.equal(fine.status, 0, fine.stderr);
  assert.match(fine.stdout, /#5 \(dependabot\/npm\/x5\) — eligible/);
});

test("automerge-run with an unreadable configuration and a real (not dry) run: one open PR is held, exit 1, nothing merged or commented", (context) => {
  const prs = [{ number: 5, author: { login: "app/dependabot", is_bot: true }, baseRefName: "main", headRefName: "dependabot/npm/x5", isDraft: false, mergeable: "MERGEABLE", labels: [] }];
  const run = world(context, "owner: acme\nmodules:\n  delivery: {}\n", { prs, checkRuns: green(REQUIRED_CHECKS) });
  // DRY_RUN is unset: a run that wrongly went on would arm the merge and comment.
  const result = run("scripts/factory/automerge-run.ts", { DRY_RUN: undefined });
  assert.equal(result.status, 1, "a red run is the signal that the configuration is broken");
  assert.match(result.stdout, /^#5 \(dependabot\/npm\/x5\) — not eligible: factory\.yaml could not be read: .* \(held\)$/m);
  assert.deepEqual(run.calls().filter((call) => call[0] === "pr" && (call[1] === "merge" || call[1] === "comment")), []);
  assert.deepEqual(run.calls().map((call) => call.slice(0, 2).join(" ")), ["pr list"], "it listed the pull requests and asked for nothing else");
});

// ---- the fake gh is as strict as gh about `pr list` ----

test("the fake gh projects pr list onto --json, filters by --state and rejects unknown fields", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-fake-gh-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const prs = [
    { number: 1, headRefName: "factory/1", headRefOid: HEAD, labels: [], mergeable: "MERGEABLE" },
    { number: 2, headRefName: "factory/2", headRefOid: HEAD, labels: [], mergeable: "MERGEABLE", state: "CLOSED" },
    { number: 3, headRefName: "factory/3", headRefOid: HEAD, labels: [], mergeable: "MERGEABLE", state: "MERGED" },
  ];
  writeFileSync(join(dir, "state.json"), JSON.stringify({ repo: "o/r", prs }));
  const list = (...args: string[]) => spawnSync(process.execPath, [STUB, "pr", "list", "--repo", "o/r", ...args], { encoding: "utf8", env: cleanEnv({ FAKE_MERGE_GH: join(dir, "state.json") }) });

  const open = list("--json", "number,headRefOid");
  assert.equal(open.status, 0, open.stderr);
  assert.deepEqual(JSON.parse(open.stdout), [{ number: 1, headRefOid: HEAD }], "projected, and the closed and merged ones are ignored");
  assert.deepEqual(JSON.parse(list("--state", "closed", "--json", "number").stdout), [{ number: 2 }]);
  assert.deepEqual(JSON.parse(list("--state", "all", "--json", "number,state").stdout), [{ number: 1, state: "OPEN" }, { number: 2, state: "CLOSED" }, { number: 3, state: "MERGED" }]);
  for (const args of [["--json", "number,bogus"], ["--state", "open"], ["--state", "nope", "--json", "number"], ["--json", "number,author"]]) {
    const refused = list(...args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.equal(refused.stdout, "", args.join(" "));
  }
});

test("the fake gh honours pr list --limit, --head and --base, and refuses a flag it does not model", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-fake-gh-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const pr = (number: number, headRefName: string, baseRefName = "main") => ({ number, headRefName, baseRefName, headRefOid: HEAD, labels: [], mergeable: "MERGEABLE" });
  writeFileSync(join(dir, "state.json"), JSON.stringify({ repo: "o/r", prs: [pr(1, "a"), pr(2, "b"), pr(3, "a", "develop"), pr(4, "c")] }));
  const list = (...args: string[]) => spawnSync(process.execPath, [STUB, "pr", "list", "--repo", "o/r", "--json", "number", ...args], { encoding: "utf8", env: cleanEnv({ FAKE_MERGE_GH: join(dir, "state.json") }) });
  const numbers = (...args: string[]) => {
    const result = list(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).map((row: { number: number }) => row.number);
  };
  assert.deepEqual(numbers("--limit", "2"), [1, 2], "the limit cuts the list");
  assert.deepEqual(numbers("--head", "a"), [1, 3]);
  assert.deepEqual(numbers("--base", "develop"), [3]);
  assert.deepEqual(numbers("--head", "a", "--limit", "1"), [1], "filters first, then the limit");
  assert.deepEqual(numbers(), [1, 2, 3, 4]);
  const elsewhere = spawnSync(process.execPath, [STUB, "pr", "list", "--repo", "other/repo", "--json", "number"], { encoding: "utf8", env: cleanEnv({ FAKE_MERGE_GH: join(dir, "state.json") }) });
  assert.equal(elsewhere.status, 1, "a list of another repository is refused");
  assert.equal(elsewhere.stdout, "");
  for (const args of [["--author", "x"], ["--label", "y"], ["--search", "z"], ["--limit", "0"], ["--limit", "many"], ["--head"]]) {
    const refused = list(...args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.equal(refused.stdout, "", args.join(" "));
  }
});

test("a closed pull request in the fixture is ignored by the runners; the runners ask for the fields they use", (context) => {
  const signature = createHmac("sha256", KEY).update(signedMessage(HEAD, "approve")).digest("hex");
  const pr = (number: number, state?: string) => ({
    number, author: { login: "app/acme-bot" }, baseRefName: "main", headRefName: `factory/${number}-x`, headRefOid: HEAD, isDraft: false,
    mergeable: "MERGEABLE", labels: [], ...(state ? { state } : {}),
  });
  const detail = {
    files: [{ path: "README.md" }], reviews: [],
    comments: [{ author: { login: "app/acme-bot" }, createdAt: "2026-01-03T12:00:00Z", body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${HEAD}:${signature} -->` }],
  };
  const rollup = green([...REQUIRED_CHECKS, "Factory Review"]);
  const run = world(context, yamlWith([]), { prs: [pr(40, "CLOSED"), pr(41)], detail, rollup })("scripts/factory/factory-merge-run.ts");
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /would merge #41/);
  assert.doesNotMatch(run.stdout, /#40/, "the closed pull request is never looked at");

  // The fake sends only the fields asked for. Each fact below changes the verdict, so a runner that stops
  // asking for its field stops seeing the fact and one of these reasons disappears.
  const variants = [
    { number: 50, isDraft: true }, { number: 51, mergeable: "CONFLICTING" }, { number: 52, labels: [{ name: "needs-human" }] },
    { number: 53, baseRefName: "develop" }, { number: 54, author: { login: "someone-else" } },
  ].map((change) => ({ ...pr(change.number), ...change, headRefName: `factory/${change.number}-x` }));
  const reasons = world(context, yamlWith([]), { prs: variants, detail, rollup })("scripts/factory/factory-merge-run.ts").stdout;
  for (const [number, why] of [[50, "is a draft"], [51, "has conflicts"], [52, "is labelled needs-human"], [53, "base is develop, not main"], [54, "author is someone-else"]]) {
    assert.match(reasons, new RegExp(`#${number} \\(factory/${number}-x\\) — not eligible: .*${why}`), `#${number}: ${why}\n${reasons}`);
  }
  assert.doesNotMatch(reasons, /would merge/);

  const bump = (number: number, change: Record<string, unknown>) => ({
    number, author: { login: "app/dependabot", is_bot: true }, baseRefName: "main", headRefName: `dependabot/npm/x${number}`, isDraft: false,
    mergeable: "MERGEABLE", labels: [], ...change,
  });
  const bumps = [bump(60, { isDraft: true }), bump(61, { mergeable: "CONFLICTING" }), bump(62, { labels: [{ name: "needs-human" }] }),
    bump(63, { baseRefName: "develop" }), bump(64, { author: { login: "someone-else" } })];
  const held = world(context, yamlWith([]), { prs: bumps, checkRuns: green(REQUIRED_CHECKS) })("scripts/factory/automerge-run.ts").stdout;
  for (const [number, why] of [[60, "is a draft"], [61, "has conflicts"], [62, "is labelled needs-human"], [63, "base is develop, not main"], [64, "author is someone-else"]]) {
    assert.match(held, new RegExp(`#${number} \\(dependabot/npm/x${number}\\) — not eligible: .*${why}`), `#${number}: ${why}\n${held}`);
  }
});

// ---- the fake gh answers for the pairs, numbers and commits it was given, nothing else ----

test("factory-merge-run does not merge a Change whose base is two commits ahead, and asks base...head", (context) => {
  const signature = createHmac("sha256", KEY).update(signedMessage(HEAD, "approve")).digest("hex");
  const prs = [{ number: 33, author: { login: "app/acme-bot" }, baseRefName: "main", headRefName: "factory/21-x", headRefOid: HEAD, isDraft: false, mergeable: "MERGEABLE", labels: [] }];
  const detail = {
    files: [{ path: "README.md" }], reviews: [],
    comments: [{ author: { login: "app/acme-bot" }, createdAt: "2026-01-03T12:00:00Z", body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${HEAD}:${signature} -->` }],
  };
  const rollup = green([...REQUIRED_CHECKS, "Factory Review"]);
  const current = world(context, yamlWith([]), { prs, detail, rollup })("scripts/factory/factory-merge-run.ts");
  assert.match(current.stdout, /would merge #33/, current.stderr);

  const run = world(context, yamlWith([]), { prs, detail, rollup, behind: { 33: 2 } });
  const behind = run("scripts/factory/factory-merge-run.ts");
  assert.equal(behind.status, 0, behind.stderr);
  assert.doesNotMatch(behind.stdout, /would merge/);
  assert.match(behind.stdout, /not eligible: is 2 commit\(s\) behind base/, behind.stdout);
  assert.match(behind.stdout, /would update #33 onto main/);
  assert.ok(run.calls().some((call) => call[0] === "api" && call[1] === "repos/o/r/compare/main...factory/21-x"), "the base is the left side");
});

test("the fake gh refuses a compare pair, a pull request number, a repository or a commit it was not given", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-fake-gh-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const [base, head] = ["a".repeat(40), "b".repeat(40)];
  writeFileSync(join(dir, "state.json"), JSON.stringify({
    repo: "o/r", prs: [{ number: 7 }], refs: { main: base, "factory/x": head }, compare: { [`${base}...${head}`]: 2 },
    checkRuns: { [head]: [{ name: "CI", conclusion: "success" }] }, rollup: [], detail: { files: [], comments: [], reviews: [] },
  }));
  const gh = (...args: string[]) => spawnSync(process.execPath, [STUB, ...args], { encoding: "utf8", env: cleanEnv({ FAKE_MERGE_GH: join(dir, "state.json") }) });
  const compare = (pair: string, repo = "o/r") => gh("api", `repos/${repo}/compare/${pair}`, "--jq", ".behind_by");
  assert.equal(compare("main...factory/x").stdout, "2\n");
  assert.equal(compare(`${base}...${head}`).stdout, "2\n", "a SHA names itself");
  for (const refused of [compare("factory/x...main"), compare("main...nope"), compare("main...factory/x", "other/repo")]) {
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, "");
  }
  const checks = (ref: string) => gh("api", `repos/o/r/commits/${ref}/check-runs?per_page=100`);
  assert.equal(JSON.parse(checks("factory/x").stdout).check_runs[0].name, "CI");
  assert.equal(checks("main").status, 1, "another commit has no check runs in the fixture");
  const view = (number: string, repo = "o/r", fields = "statusCheckRollup") => gh("pr", "view", number, "--repo", repo, "--json", fields);
  assert.equal(view("7").status, 0);
  assert.equal(view("8").status, 1, "a number that is not a pull request");
  assert.equal(view("7", "other/repo").status, 1);
  assert.equal(view("7", "o/r", "files,comments,reviews").status, 0);
  assert.equal(view("8", "o/r", "files,comments,reviews").status, 1);
});
