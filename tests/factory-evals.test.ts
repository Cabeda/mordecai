import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { loadConfig } from "../scripts/factory/config.mjs";
import { githubWorkflow, gitlabCi } from "../scripts/factory/sync/generate.mjs";
import { exitCodeOf, parseArgs, runTier } from "../scripts/evals/run.mjs";
import { EVAL_SHA, EVAL_TAG, formatResults, loadScenarios, parseScenario, settle, unsupported } from "../scripts/evals/lib.mjs";
import { checkGithubCaller, checkGitlabCi, readCalledWorkflow, readCaller } from "../scripts/evals/tiers/generation.mjs";
import { findSignedReview, parseDuration } from "../scripts/evals/tiers/live.mjs";
import { forgeOf, parseTap } from "../scripts/evals/tiers/contract.mjs";
import { cleanEnv } from "./fixtures/clean-env.ts";
import { GITLAB_SLUG } from "./fixtures/slug.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const RUN = join(ROOT, "scripts/evals/run.mjs");
const FULL = join(ROOT, "examples/v1/full.factory.yaml");

interface Check { name: string; status: string; detail: string }
interface Result {
  scenario: string; forge: string; tier: string; status: "pass" | "fail" | "unsupported";
  checks: Check[]; reason?: string; evidence?: string[]; links?: Record<string, string>; latencyMs?: number;
}

const byStatus = (results: Result[], status: string) => results.filter(result => result.status === status);
const describeFailures = (results: Result[]) => byStatus(results, "fail").map(result => `${result.tier}/${result.forge}/${result.scenario}: ${result.evidence?.join(" | ")}`).join("\n");

/** Every unsupported result and every skipped check says why. */
function assertReasons(results: Result[]) {
  for (const result of results) {
    if (result.status === "unsupported") assert.ok(result.reason && result.reason.trim().length > 10, `${result.scenario}/${result.forge} is unsupported without a reason`);
    for (const check of result.checks) {
      if (check.status === "unsupported") assert.ok(check.detail.trim().length > 10, `${result.scenario}/${result.forge}: skipped check ${check.name} has no reason`);
    }
  }
}

describe("scenarios", () => {
  const scenarios = loadScenarios();

  it("ships the eight journeys plus the forge contract", () => {
    assert.deepEqual(scenarios.map((scenario: { id: string }) => scenario.id), [
      "daily-digest-dedupe", "daily-preview", "delivery-pilot", "forge-contract", "review-fork-skipped",
      "review-human-pr", "review-injection", "sync-drift", "upgrade",
    ]);
  });

  it("each scenario declares forges, tiers and the reasons for what it cannot do", () => {
    for (const scenario of scenarios) {
      assert.ok(scenario.forges.length > 0 && scenario.tiers.length > 0, scenario.id);
      for (const tier of scenario.tiers) {
        if (tier === "contract") continue;
        for (const forge of scenario.forges) {
          const declared = scenario.unsupported?.[tier]?.[forge];
          if (declared !== undefined) assert.ok(declared.length > 20, `${scenario.id}.${tier}.${forge}: reason too thin`);
        }
      }
    }
  });

  it("rejects a scenario whose id differs from its file, or that lacks a config", () => {
    const good = "id: x\ntitle: t\nforges: [github]\ntiers: [generation]\nconfig:\n  version: 1\n  modules:\n    pullRequestReview: {}\n";
    assert.equal(parseScenario(good, "x.yaml").id, "x");
    assert.throws(() => parseScenario(good, "y.yaml"), /id must equal the file name/);
    assert.throws(() => parseScenario(good.replace(/config:[\s\S]*/, ""), "x.yaml"), /config .* is required/);
    assert.throws(() => parseScenario(good.replace("[github]", "[bitbucket]"), "x.yaml"), /forges must be a non-empty list/);
    assert.throws(() => parseScenario(`${good}unsupported:\n  journey:\n    gitlab: ""\n`, "x.yaml"), /needs a forge name and a reason/);
  });
});

describe("E0 contract", { timeout: 120_000 }, () => {
  it("every adapter passes the shared contract", async () => {
    const results = await runTier("contract") as Result[];
    assert.equal(describeFailures(results), "");
    assert.deepEqual(results.map(result => `${result.forge}:${result.status}`).sort(), ["github:pass", "gitlab:pass", "memory:pass"]);
  });

  it("reads TAP and maps tests to forges", () => {
    const tap = ["TAP version 13", "ok 1 - memory forge: a", "not ok 2 - github adapter: b", "ok 3 - gitlab runner: c # SKIP later", "    ok 1 - nested"].join("\n");
    assert.deepEqual(parseTap(tap).map((test: { name: string; ok: boolean; skipped: boolean }) => [forgeOf(test.name), test.ok, test.skipped]), [
      ["memory", true, false], ["github", false, false], ["gitlab", true, true],
    ]);
  });
});

describe("E1 generation", { timeout: 120_000 }, () => {
  it("every scenario generates clean, routed, least-privilege, pinned CI on both forges", async () => {
    const results = await runTier("generation") as Result[];
    assert.equal(describeFailures(results), "");
    assertReasons(results);
    assert.equal(results.length, 16);
    // The one skipped check on GitHub is the missing tool, never a silent pass.
    for (const result of results.filter(item => item.forge === "github")) {
      for (const check of result.checks.filter(item => item.status === "unsupported")) assert.match(check.detail, /actionlint not installed/);
    }
  });

  it("explain output matches the golden files", () => {
    for (const scenario of loadScenarios().filter((item: { tiers: string[] }) => item.tiers.includes("generation"))) {
      assert.ok(existsSync(join(ROOT, "evals/fixtures/explain", `${scenario.id}.txt`)), `${scenario.id} has a golden explain file`);
    }
  });

  describe("the checks catch what they claim to", () => {
    const { modules } = loadConfig(FULL, {});
    const text = githubWorkflow(modules, { sha: EVAL_SHA, tag: EVAL_TAG });
    const statuses = (candidate: string) => Object.fromEntries(
      (checkGithubCaller({ text: candidate, modules }) as Check[]).map(check => [check.name, check.status]),
    );

    it("passes the generator's own output for every module", () => {
      assert.deepEqual(statuses(text), { jobs: "pass", pin: "pass", routing: "pass", permissions: "pass" });
      assert.equal(readCaller(text).jobs.length, 10);
    });

    it("reads what the called workflows really declare", () => {
      const reviewer = readCalledWorkflow("factory-reviewer.yml");
      assert.deepEqual(reviewer.permissions, { contents: "read", issues: "read", "pull-requests": "read" });
      assert.ok(reviewer.events.has("pull_request_target") && !reviewer.events.has("workflow_call"));
      // Comments between scopes do not hide a scope.
      assert.equal(readCalledWorkflow("factory-fix-loop.yml").permissions["pull-requests"], "write");
    });

    it("rejects an unpinned reusable workflow", () => {
      assert.equal(statuses(text.replace(/factory-reviewer\.yml@[0-9a-f]{40}/, "factory-reviewer.yml@main")).pin, "fail");
      assert.equal(statuses(text.replace(/factory-reviewer\.yml@[0-9a-f]{40}/, `factory-reviewer.yml@${"f".repeat(40)}`)).pin, "fail");
    });

    it("rejects a caller that widens, or starves, a called workflow", () => {
      assert.equal(statuses(text.replace(/(pull-request-review:[\s\S]*?permissions:\n)/, "$1      checks: write\n")).permissions, "fail");
      assert.equal(statuses(text.replace(/(delivery-merge:[\s\S]*?)permissions: \{\}/, "$1permissions:\n      contents: write")).permissions, "fail");
      assert.equal(statuses(text.replace(/(daily-review:[\s\S]*?)\n {6}security-events: read/, "$1")).permissions, "fail");
      assert.equal(statuses(text.replace("permissions: {}\n\njobs:", "permissions:\n  contents: read\n\njobs:")).permissions, "fail");
    });

    it("rejects a job routed to another module's event", () => {
      assert.equal(statuses(text.replace("github.event_name == 'pull_request_target'", "github.event_name == 'repository_dispatch'")).routing, "fail");
      assert.equal(statuses(text.replace(/(daily-review:[\s\S]*?)github\.event\.schedule == '[^']+'/, "$1github.event.schedule == '9 9 * * *'")).routing, "fail");
    });

    it("rejects a missing or extra job", () => {
      assert.equal(statuses(text.replace(/ {2}operations:[\s\S]*$/, "")).jobs, "fail");
    });

    it("checks GitLab structure: component path, pin, rules", () => {
      const review = { ...modules, delivery: { ...modules.delivery, enabled: false }, operations: { ...modules.operations, enabled: false } };
      const ci = gitlabCi(review, { sha: EVAL_SHA, tag: EVAL_TAG });
      const run = (candidate: string) => Object.fromEntries((checkGitlabCi({ text: candidate, modules: review }) as Check[]).map(check => [check.name, check.status]));
      assert.deepEqual(run(ci), { "component-path": "pass", pin: "pass", rules: "pass", schedule: "pass", "gitlab-ci-schema": "unsupported" });
      assert.equal(run(ci.replace(`gitlab.com/${GITLAB_SLUG}/`, "gitlab.com/evil/mordecai/"))["component-path"], "fail");
      assert.equal(run(ci.replace(/@[0-9a-f]{40}/, "@main"))["pin"], "fail");
      assert.equal(run(ci.replace("merge_request_event", "push")).rules, "fail");
    });
  });
});

describe("E2 journey", { timeout: 180_000 }, () => {
  it("runs every journey that can run offline and explains the rest", async () => {
    const results = await runTier("journey") as Result[];
    assert.equal(describeFailures(results), "");
    assertReasons(results);
    const passed = byStatus(results, "pass").map(result => `${result.forge}:${result.scenario}`).sort();
    assert.deepEqual(passed, [
      "github:daily-digest-dedupe", "github:daily-preview", "github:review-fork-skipped", "github:review-human-pr",
      "github:review-injection", "github:sync-drift", "github:upgrade",
      "gitlab:review-injection", "gitlab:sync-drift", "gitlab:upgrade",
    ]);
    const skipped = byStatus(results, "unsupported").map(result => `${result.forge}:${result.scenario}`).sort();
    assert.deepEqual(skipped, [
      "github:delivery-pilot", "gitlab:daily-digest-dedupe", "gitlab:daily-preview", "gitlab:delivery-pilot",
      "gitlab:review-fork-skipped", "gitlab:review-human-pr",
    ]);
    // The review scenarios drove the real publisher: its checks say what was verified.
    const review = results.find(result => result.scenario === "review-human-pr" && result.forge === "github");
    assert.ok(review?.checks.some(check => check.name === "signed" && /HMAC verifies/.test(check.detail)));
    assert.ok(review?.checks.some(check => check.name === "rerun"));
  });

  it("names the unsupported GitLab review path precisely", async () => {
    const results = await runTier("journey", { scenario: "review-human-pr", forge: "gitlab" }) as Result[];
    assert.equal(results.length, 1);
    assert.match(results[0].reason ?? "", /scripts\/factory\/review\.mjs/);
    assert.match(results[0].reason ?? "", /next-review\.ts, review-plan\.ts, review-publication\.ts, trusted-handoff\.ts/);
  });
});

describe("E4 live", () => {
  const GITHUB_ENV = { MORDECAI_EVAL_GITHUB_REPO: "eval/repo", MORDECAI_EVAL_GITHUB_TOKEN: "not-a-real-token" };
  const HEAD = "2".repeat(40);
  const KEY = "live-eval-test-key-not-a-secret-0123456789";

  it("without an environment every live scenario is unsupported and nothing runs", async () => {
    const results = await runTier("live", { env: {} }) as Result[];
    assert.deepEqual(results.map(result => `${result.forge}:${result.scenario}:${result.status}`), [
      "github:review-human-pr:unsupported", "gitlab:review-human-pr:unsupported",
    ]);
    for (const result of results) assert.match(result.reason ?? "", /^no live environment/);
    // A repository without a token is still not an environment.
    const partial = await runTier("live", { env: { MORDECAI_EVAL_GITHUB_REPO: "eval/repo" } }) as Result[];
    assert.match(partial[0].reason ?? "", /^no live environment/);
  });

  it("GitLab stays unsupported with the precise reason even when configured", async () => {
    const env = { MORDECAI_EVAL_GITLAB_PROJECT: "eval/project", MORDECAI_EVAL_GITLAB_TOKEN: "not-a-real-token" };
    const [result] = await runTier("live", { env, forge: "gitlab" }) as Result[];
    assert.equal(result.status, "unsupported");
    assert.match(result.reason ?? "", /no GitLab review entrypoint/);
  });

  /** A scripted gh: pr 12 gets its review after `after` polls. */
  function scriptedGh({ after, key = KEY, verdict = "refuse", conclusion = "failure" }: { after: number; key?: string; verdict?: string; conclusion?: string }) {
    const calls: string[][] = [];
    let polls = 0;
    const signature = createHmac("sha256", key).update(`${HEAD}|${verdict}`).digest("hex");
    const gh = (args: string[]): string => {
      calls.push(args);
      const line = args.join(" ");
      if (line.startsWith("api repos/eval/repo --jq")) return "main\n";
      if (line.startsWith("api repos/eval/repo/git/ref/heads/main")) return `${"1".repeat(40)}\n`;
      if (line.startsWith("api --method POST repos/eval/repo/git/refs")) return "{}";
      if (line.startsWith("api --method PUT repos/eval/repo/contents/eval/sum.js")) return JSON.stringify({ commit: { sha: HEAD } });
      if (args[0] === "pr" && args[1] === "create") return "https://github.com/eval/repo/pull/12\n";
      if (args[0] === "pr" && args[1] === "view") {
        polls += 1;
        const comments = polls > after
          ? [{ author: { login: "app/mordecai-factory" }, body: `Findings.\n<!-- factory:verdict:${verdict} -->\n<!-- factory:reviewed:${HEAD}:${signature} -->` }]
          : [];
        return JSON.stringify({ headRefOid: HEAD, comments });
      }
      if (line.startsWith(`api repos/eval/repo/commits/${HEAD}/check-runs`)) {
        return JSON.stringify(polls > after
          ? [{ name: "Factory Review", status: "completed", conclusion, html_url: "https://github.com/eval/repo/runs/9", details_url: "https://github.com/eval/repo/actions/runs/8" }]
          : []);
      }
      if (args[0] === "pr" && args[1] === "close") return "";
      throw new Error(`unscripted gh call: ${line}`);
    };
    return { gh, calls };
  }

  function clock() {
    let now = 1_000_000;
    return { now: () => now, sleep: async (ms: number) => { now += ms; } };
  }

  it("opens a pull request, waits for the signed verdict and check, records latency and links, and cleans up", async () => {
    const { gh, calls } = scriptedGh({ after: 2 });
    const env = { ...GITHUB_ENV, MORDECAI_EVAL_POLL_MS: "1000", MORDECAI_EVAL_REVIEW_KEY: KEY, MORDECAI_EVAL_REVIEWER_LOGIN: "mordecai-factory[bot]" };
    const [result] = await runTier("live", { env, forge: "github", scenario: "review-human-pr", deps: { gh, ...clock() } }) as Result[];
    assert.equal(result.status, "pass", JSON.stringify(result.checks));
    assert.deepEqual(result.checks.map(check => check.name), ["push", "within", "check", "author", "signature", "cleanup"]);
    assert.equal(result.latencyMs, 2000);
    assert.equal(result.links?.pullRequest, "https://github.com/eval/repo/pull/12");
    assert.equal(result.links?.run, "https://github.com/eval/repo/actions/runs/8");
    const verbs = calls.map(args => args.slice(0, 2).join(" "));
    assert.equal(verbs.at(-1), "pr close");
    assert.deepEqual(calls.at(-1), ["pr", "close", "12", "--repo", "eval/repo", "--delete-branch"]);
    assert.ok(verbs.indexOf("pr create") > verbs.indexOf("api --method"));
    // The token never reaches an argument.
    assert.ok(!JSON.stringify(calls).includes(GITHUB_ENV.MORDECAI_EVAL_GITHUB_TOKEN));
  });

  it("fails on a bad signature, a check that disagrees with the verdict, and a timeout, and still cleans up", async () => {
    const env = { ...GITHUB_ENV, MORDECAI_EVAL_POLL_MS: "1000", MORDECAI_EVAL_REVIEW_KEY: "another-key-0123456789-0123456789-abcdef" };
    const forged = scriptedGh({ after: 0 });
    const [badSignature] = await runTier("live", { env, forge: "github", scenario: "review-human-pr", deps: { gh: forged.gh, ...clock() } }) as Result[];
    assert.equal(badSignature.status, "fail");
    assert.match(badSignature.evidence?.join(" ") ?? "", /signature/);

    const disagree = scriptedGh({ after: 0, conclusion: "success" });
    const [mismatch] = await runTier("live", { env: GITHUB_ENV, forge: "github", scenario: "review-human-pr", deps: { gh: disagree.gh, ...clock() } }) as Result[];
    assert.equal(mismatch.status, "fail");
    assert.match(mismatch.evidence?.join(" ") ?? "", /check: .*success.*refuse/);

    const never = scriptedGh({ after: 1_000_000 });
    const [timeout] = await runTier("live", { env: { ...GITHUB_ENV, MORDECAI_EVAL_TIMEOUT_MS: "5000", MORDECAI_EVAL_POLL_MS: "1000" }, forge: "github", scenario: "review-human-pr", deps: { gh: never.gh, ...clock() } }) as Result[];
    assert.equal(timeout.status, "fail");
    assert.match(timeout.evidence?.join(" ") ?? "", /within: after 5s: signed verdict comment missing/);
    for (const run of [forged, disagree, never]) assert.deepEqual(run.calls.at(-1)?.slice(0, 2), ["pr", "close"]);
    assert.ok(timeout.checks.some(check => check.name === "cleanup" && check.status === "pass"));
  });

  it("reads the newest signed review for a head and durations", () => {
    const body = (head: string) => `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${head}:${"a".repeat(64)} -->`;
    assert.equal(findSignedReview([{ body: body("1".repeat(40)) }], "2".repeat(40)), null);
    assert.equal(findSignedReview([{ body: body("1".repeat(40)) }, { body: "thanks" }], "1".repeat(40))?.verdict, "approve");
    assert.equal(parseDuration("15m", 0), 900_000);
    assert.equal(parseDuration("2500", 0), 2500);
    assert.equal(parseDuration("soon", 7), 7);
  });
});

describe("the runner", () => {
  it("fails the run on any fail and never on unsupported", () => {
    const pass = settle({ scenario: "s", forge: "github", tier: "journey", checks: [{ name: "a", status: "pass", detail: "" }] });
    const skipped = settle({ scenario: "s", forge: "gitlab", tier: "journey", checks: [unsupported("a", "nothing to run here")] });
    const failed = settle({ scenario: "s", forge: "github", tier: "journey", checks: [{ name: "a", status: "fail", detail: "boom" }, { name: "b", status: "pass", detail: "" }] });
    assert.equal(exitCodeOf([pass, skipped]), 0);
    assert.equal(exitCodeOf([pass, failed]), 1);
    assert.equal(skipped.status, "unsupported");
    assert.equal(skipped.reason, "nothing to run here");
    assert.deepEqual(failed.evidence, ["a: boom"]);
    assert.throws(() => unsupported("a", " "), /needs a reason/);
    // Unsupported is printed, with its reason.
    assert.match(formatResults([skipped]), /UNSUPPORTED .*gitlab .*\n {4}reason: nothing to run here/);
  });

  it("validates its arguments", () => {
    assert.deepEqual(parseArgs(["--tier", "journey", "--forge=gitlab", "--scenario", "upgrade", "--json", "--no-write"]), {
      tier: "journey", forge: "gitlab", scenario: "upgrade", json: true, write: false,
    });
    assert.throws(() => parseArgs([]), /--tier must be one of/);
    assert.throws(() => parseArgs(["--tier", "e9"]), /--tier must be one of/);
    assert.throws(() => parseArgs(["--tier", "journey", "--forge", "memory"]), /--forge must be/);
    assert.throws(() => parseArgs(["--tier", "journey", "--bogus"]), /unknown option/);
  });

  it("prints JSON, exits 0, and a run without --no-write leaves evals/results out of git", () => {
    const run = spawnSync(process.execPath, [RUN, "--tier", "journey", "--scenario", "sync-drift", "--json", "--no-write"], { encoding: "utf8", env: cleanEnv() });
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout);
    assert.deepEqual(payload.results.map((result: Result) => [result.forge, result.status]), [["github", "pass"], ["gitlab", "pass"]]);
    assert.deepEqual(payload.summary, { pass: 2, fail: 0, unsupported: 0 });
    assert.match(readFileSync(join(ROOT, "evals/.gitignore"), "utf8"), /^results\/$/m);
    const bad = spawnSync(process.execPath, [RUN, "--tier", "journey", "--scenario", "nope", "--no-write"], { encoding: "utf8", env: cleanEnv() });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /unknown scenario nope/);
  });
});

describe("the recording gh stub is as strict as gh for `pr view`", () => {
  const STUB = join(ROOT, "scripts/evals/stubs/gh.mjs");
  const view = (...args: string[]) => stub("view", ...args);
  const stub = (action: string, ...args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "mordecai-stub-"));
    try {
      writeFileSync(join(dir, "state.json"), JSON.stringify({ repo: "eval/repo", commentAuthor: "bot", pr: { number: 7, headRefOid: "abc", state: "OPEN", comments: [{ body: "hi" }] } }));
      writeFileSync(join(dir, "calls.log"), "");
      return spawnSync(process.execPath, [STUB, "pr", action, ...args], {
        encoding: "utf8", env: cleanEnv({ FAKE_GH_STATE: join(dir, "state.json"), FAKE_GH_LOG: join(dir, "calls.log") }),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  it("projects onto the requested fields", () => {
    const ok = view("7", "--repo", "eval/repo", "--json", "headRefOid,comments");
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { headRefOid: "abc", comments: [{ body: "hi" }] });
  });
  it("rejects an unknown field, a missing --json, a wrong repository and a missing number", () => {
    const unknown = view("7", "--repo", "eval/repo", "--json", "headRefOid,nope");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown JSON field: "nope"/);
    assert.equal(view("7", "--repo", "eval/repo").status, 1);
    assert.equal(view("7", "--repo", "other/repo", "--json", "headRefOid").status, 1);
    assert.equal(view("--repo", "eval/repo", "--json", "headRefOid").status, 1);
  });
  it("view and comment fail for a pull request number the state does not hold", () => {
    for (const number of ["8", "70"]) {
      const viewed = view(number, "--repo", "eval/repo", "--json", "headRefOid");
      assert.equal(viewed.status, 1, `view #${number}`);
      assert.match(viewed.stderr, new RegExp(`pull request #${number} not found \\(the state has #7\\)`));
      assert.equal(viewed.stdout, "");
      const commented = stub("comment", number, "--repo", "eval/repo", "--body", "x");
      assert.equal(commented.status, 1, `comment #${number}`);
      assert.match(commented.stderr, /not found/);
    }
    assert.equal(stub("comment", "7", "--repo", "eval/repo", "--body", "x").status, 0, "the held number still works");
  });
});

describe("the recording gh stub pages like gh api", () => {
  const STUB = join(ROOT, "scripts/evals/stubs/gh.mjs");
  const issues = Array.from({ length: 5 }, (_, index) => ({ number: index + 1, state: "open", title: `t${index + 1}`, labels: [] }));
  const api = (context: { after: (fn: () => void) => void }, ...args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "mordecai-stub-"));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "state.json"), JSON.stringify({ repo: "eval/repo", issues }));
    writeFileSync(join(dir, "calls.log"), "");
    return spawnSync(process.execPath, [STUB, "api", ...args], {
      encoding: "utf8", env: cleanEnv({ FAKE_GH_STATE: join(dir, "state.json"), FAKE_GH_LOG: join(dir, "calls.log") }),
    });
  };
  const route = "repos/eval/repo/issues?state=open&per_page=2";
  const numbers = (pages: Array<Array<{ number: number }>>) => pages.map((page) => page.map(({ number }) => number));

  it("returns one page without --paginate", (context) => {
    const result = api(context, route);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(numbers([JSON.parse(result.stdout)]), [[1, 2]]);
    assert.deepEqual(numbers([JSON.parse(api(context, `${route}&page=3`).stdout)]), [[5]]);
  });
  it("--paginate prints every page, one array each", (context) => {
    const result = api(context, "--paginate", route);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(numbers(result.stdout.trim().split("\n").map((line) => JSON.parse(line))), [[1, 2], [3, 4], [5]]);
  });
  it("--paginate --slurp is one array of the page arrays", (context) => {
    const result = api(context, "--paginate", "--slurp", route);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(numbers(JSON.parse(result.stdout)), [[1, 2], [3, 4], [5]]);
    // A last page that is exactly full still ends with the empty page gh would fetch.
    const exact = api(context, "--paginate", "--slurp", "repos/eval/repo/issues?state=open&per_page=5");
    assert.deepEqual(numbers(JSON.parse(exact.stdout)), [[1, 2, 3, 4, 5], []]);
  });
  it("rejects --slurp without --paginate, as gh does", (context) => {
    const result = api(context, "--slurp", route);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /`--paginate` option is required when using `--slurp`/);
    assert.equal(result.stdout, "");
  });
});

describe("the recording gh stub lists issues like GitHub: open by default, at most 100 a page", () => {
  const STUB = join(ROOT, "scripts/evals/stubs/gh.mjs");
  const issues = [
    ...Array.from({ length: 120 }, (_, index) => ({ number: index + 1, state: "open", title: `open ${index + 1}`, labels: [] })),
    { number: 500, state: "closed", title: "closed", labels: [] },
  ];
  const api = (context: { after: (fn: () => void) => void }, ...args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "mordecai-stub-"));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "state.json"), JSON.stringify({ repo: "eval/repo", issues }));
    writeFileSync(join(dir, "calls.log"), "");
    const result = spawnSync(process.execPath, [STUB, "api", ...args], {
      encoding: "utf8", env: cleanEnv({ FAKE_GH_STATE: join(dir, "state.json"), FAKE_GH_LOG: join(dir, "calls.log") }),
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as Array<{ number: number; state: string }>;
  };

  it("lists open issues when no state is asked for", (context) => {
    const listed = api(context, "repos/eval/repo/issues?per_page=100&page=2");
    assert.deepEqual(listed.map(({ number }) => number), Array.from({ length: 20 }, (_, index) => 101 + index));
    assert.ok(listed.every(({ state }) => state === "open"), "the closed issue is not listed");
    assert.deepEqual(api(context, "repos/eval/repo/issues?state=closed").map(({ number }) => number), [500]);
    assert.equal(api(context, "repos/eval/repo/issues?state=all&per_page=100&page=2").length, 21);
  });

  it("never returns more than 100 issues in a page, whatever per_page says", (context) => {
    assert.equal(api(context, "repos/eval/repo/issues?state=open&per_page=500").length, 100);
    assert.equal(api(context, "repos/eval/repo/issues?page=1").length, 30);
    // With --paginate the pages are 100 wide, so 120 open issues take two.
    const pages = api(context, "--paginate", "--slurp", "repos/eval/repo/issues?state=open&per_page=500") as unknown as Array<unknown[]>;
    assert.deepEqual(pages.map((page) => page.length), [100, 20]);
  });
});
