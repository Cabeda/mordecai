import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { customExpertWarnings, loadConfig } from "../scripts/factory/config.mjs";
import { MODULE_NAMES, normalizeConfig } from "../scripts/factory/modules.mjs";
import { JOB_PURPOSES, backgroundPasses, describeCron, explain, pinnedRelease, releaseLabel, schedulesOf } from "../scripts/factory/cli/explain.mjs";
import { githubWorkflow, MODULE_WORKFLOWS } from "../scripts/factory/sync/generate.mjs";
import { DIGEST_LABEL, EXPLORED_LABEL } from "../scripts/daily-review/labels.mjs";
import * as publisher from "../scripts/daily-review/lib.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";
import { SLUG } from "./fixtures/slug.ts";

// loadConfig runs in-process here; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const GOLDEN = join(ROOT, "tests/fixtures/explain");
const RELEASE = "v1.6.0";
const REVIEW_ONLY = join(ROOT, "examples/v1/review-only.factory.yaml");
const FULL = join(ROOT, "examples/v1/full.factory.yaml");
const WEB_APP = join(ROOT, "examples/v1/web-app.factory.yaml");
const OWN = join(ROOT, "factory.yaml");

type Options = { module?: string; json?: boolean; appSlug?: string; appId?: string; forge?: string };

function render(file: string, options: Options = {}, env: Record<string, string> = {}): string {
  const config = loadConfig(file, env);
  return explain(config, { release: RELEASE, ...options });
}

/** Compare with a golden file; UPDATE_GOLDEN=1 rewrites it. */
function golden(name: string, actual: string): void {
  const path = join(GOLDEN, name);
  if (process.env.UPDATE_GOLDEN === "1" || !existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, actual);
  }
  assert.equal(actual, readFileSync(path, "utf8"), `${name} differs; rerun with UPDATE_GOLDEN=1 to accept`);
}

describe("mordecai explain", () => {
  it("review-only", () => golden("review-only.txt", render(REVIEW_ONLY)));
  it("full", () => golden("full.txt", render(FULL)));
  it("web-app v1", () => golden("web-app-v1.txt", render(WEB_APP)));
  it("the repository's own factory.yaml", () => {
    const text = render(OWN);
    assert.match(text, /^Mordecai v1\.6\.0 · factory\.yaml v1\n/);
    // The merger and the operator are kept by overrides: no module derives them, but the workflows gate on both.
    assert.match(text, /^ {2}merger {7}enabled by overrides/m);
    assert.match(text, /^ {2}operator {5}enabled by overrides/m);
    assert.match(text, /^ {2}Experts {6}security, qa, tester, devops$/m);
    assert.match(text, /^triage {13}disabled/m);
    assert.match(text, /^merge {14}disabled/m);
  });
  it("names the app when known", () => {
    const text = render(REVIEW_ONLY, { appSlug: "acme-mordecai", appId: "123456" });
    assert.match(text, /Identity {5}acme-mordecai\[bot\] \(GitHub App 123456\)/);
  });
  it("uses the slug from FACTORY_APP_SLUG", () => {
    assert.match(render(REVIEW_ONLY, {}, { FACTORY_APP_SLUG: "acme-mordecai" }), /Identity {5}acme-mordecai\[bot\]/);
  });
  it("shows where each daily review value came from", () => {
    golden("module-scheduledReview-full.txt", render(FULL, { module: "scheduledReview" }));
  });
  it("marks env overrides in resolved values", () => {
    const env = { FACTORY_ISSUES_PER_DAY: "5", FACTORY_RISK_LABELS: "billing" };
    const text = render(FULL, { module: "delivery" }, env);
    assert.match(text, /limits\.issuesPerDay {7}5 {10,}env FACTORY_ISSUES_PER_DAY/);
    assert.match(text, /limits\.riskLabels .*env FACTORY_RISK_LABELS/);
    golden("module-delivery-env.txt", text);
  });
  it("reports an env model override", () => {
    const text = render(REVIEW_ONLY, {}, { FACTORY_MODEL_CHAIN: "opencode-go/deepseek-v4.1-flash" });
    assert.match(text, /Model {8}opencode-go\/deepseek-v4\.1-flash \(env FACTORY_MODEL_CHAIN\)/);
  });
  it("never prints a model endpoint path or a token", () => {
    const text = render(FULL).replace(/\s+/g, " ");
    assert.match(text, /model calls go to llm-gateway\.example\.com instead of the default provider/);
    assert.match(text, /the model token is read from the secret LLM_TOKEN/);
    // The webhook sink prints its host only.
    const dir = mkdtempSync(join(tmpdir(), "explain-webhook-"));
    try {
      const file = join(dir, "factory.yaml");
      writeFileSync(file, 'version: 1\nmodules:\n  scheduledReview:\n    publish: webhook\n    sink: { webhook: https://bridge.example.com/hooks/secret-path }\n');
      const hooked = explain(loadConfig(file, {}), { release: RELEASE }).replace(/\s+/g, " ");
      assert.match(hooked, /findings are posted to bridge\.example\.com/);
      assert.doesNotMatch(hooked, /secret-path/, "a webhook's path is its credential");
      assert.match(hooked, /sink\.webhook = https:\/\/bridge\.example\.com\/…:/);
      assert.doesNotMatch(explain(loadConfig(file, {}), { release: RELEASE, json: true }), /secret-path/);
      assert.doesNotMatch(explain(loadConfig(file, {}), { release: RELEASE, module: "scheduledReview" }), /secret-path/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("explains two-way-door merging with the built-in checks", () => {
    const text = render(WEB_APP).replace(/\s+/g, " ");
    assert.match(text, /Merges two-way-door Changes that pass review and required checks: CI, /);
    assert.match(text, /one-way doors wait for the owner/);
  });
  it("emits the same data as JSON with stable keys", () => {
    const json = JSON.parse(render(FULL, { json: true }));
    assert.deepEqual(Object.keys(json), ["release", "configVersion", "header", "settings", "modules", "notYetActive", "notAvailable"]);
    assert.deepEqual(Object.keys(json.modules), [...MODULE_NAMES]);
    assert.equal(json.configVersion, 1);
    assert.equal(json.modules.scheduledReview.runsOn, "Monday at 08:00 (Europe/Lisbon), or on demand");
    assert.deepEqual(json.modules.scheduledReview.experts, [
      { name: "security", source: "builtin", runs: true }, { name: "architecture", source: "builtin", runs: true },
    ]);
    golden("full.json", render(FULL, { json: true }));
  });
  it("marks disabled modules in JSON", () => {
    const json = JSON.parse(render(REVIEW_ONLY, { json: true }));
    assert.equal(json.modules.review.enabled, true);
    assert.deepEqual(json.modules.scheduledReview, { enabled: false, howToEnable: "add `scheduledReview: {}` under modules" });
    assert.equal(json.notYetActive, undefined, "a file that sets nothing pending lists nothing");
  });
  it("adds resolved values to JSON for --module", () => {
    const json = JSON.parse(render(FULL, { json: true, module: "scheduledReview" }));
    assert.deepEqual(json.resolved.scheduledReview.find((entry: { path: string }) => entry.path === "modules.scheduledReview.timezone"), {
      path: "modules.scheduledReview.timezone", value: "Europe/Lisbon", source: "factory.yaml",
    });
    // A key whose runtime is not built carries the issue that builds it.
    assert.deepEqual(json.resolved.scheduledReview.find((entry: { path: string }) => entry.path === "modules.scheduledReview.pauseWhenNoiseAbove"), {
      path: "modules.scheduledReview.pauseWhenNoiseAbove", value: 0.5, source: "factory.yaml", status: "accepted, not yet active (#150)", notYetActive: 150,
    });
  });
  it("throws on an unknown module", () => {
    assert.throws(() => render(FULL, { module: "nope" }), /Unknown module "nope"/);
  });
  it("renders crons in words", () => {
    assert.equal(describeCron("17 7 * * *"), "every day at 07:17");
    assert.equal(describeCron("0 8 * * 1-5"), "Monday to Friday at 08:00");
    assert.equal(describeCron("0 8 * * 1,3"), "Monday, Wednesday at 08:00");
    assert.equal(describeCron("*/5 * * * *"), "every 5 minutes");
    assert.equal(describeCron("7,37 * * * *"), "at minutes 7 and 37 of every hour");
    assert.equal(describeCron("0 8 1 * *"), "cron `0 8 1 * *`");
  });
  it("mentions every schedule the generated workflow listens to", () => {
    const config = loadConfig(FULL, {});
    const text = explain(config, { release: RELEASE }).replace(/\s+/g, " ");
    const generated = githubWorkflow(config.modules, { sha: "a".repeat(40), tag: RELEASE });
    let checked = 0;
    for (const [name, definitions] of Object.entries(MODULE_WORKFLOWS) as [string, any[]][]) {
      assert.equal(config.modules[name].enabled, true, `${name} must be enabled in the fixture`);
      for (const definition of definitions) {
        for (const item of definition.on.schedule ?? []) {
          const cron = item.cron ?? config.modules[name].schedule;
          assert.ok(generated.includes(`cron: "${cron}"`), `${name}: ${cron} is not in the generated workflow`);
          // Delivery lists its fixed-cron passes one per line, as `<cron>  <job id> (<purpose>)`; the others say it in words.
          if (name === "delivery" && item.cron) {
            assert.ok(text.includes(`${cron} ${definition.job} (${(JOB_PURPOSES as Record<string, string>)[definition.job]})`), `delivery: explain does not list ${cron} for ${definition.job}`);
          } else {
            assert.ok(text.includes(describeCron(cron)), `${name}: explain does not mention ${cron} (${describeCron(cron)})`);
          }
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 8, "the table must have schedules to check");
    assert.match(text, /review enabled Runs on .*also every 30 minutes, to catch missed events/);
  });
  it("lists delivery's background passes one per line, `<cron>  <job id> (<purpose>)`, with a purpose for every delivery job", () => {
    const lines = render(FULL).split("\n");
    const delivery = lines.findIndex((line) => line.startsWith("delivery "));
    const start = delivery + lines.slice(delivery).findIndex((line) => line.startsWith("  Background   "));
    const passes = (MODULE_WORKFLOWS.delivery as any[]).flatMap((definition) =>
      (definition.on.schedule ?? []).map((item: { cron: string }) => `${item.cron}  ${definition.job} (${(JOB_PURPOSES as Record<string, string>)[definition.job]})`));
    assert.equal(passes.length, 6);
    assert.deepEqual(lines.slice(start, start + passes.length).map((line) => line.slice("  Background   ".length)), passes);
    assert.match(lines[start + passes.length], /^  Identity /, "the passes end where the next row starts");
    assert.doesNotMatch(lines.slice(0, start).join("\n"), /background passes/, "no run-on sentence");
    for (const definition of MODULE_WORKFLOWS.delivery as any[]) {
      assert.equal(typeof (JOB_PURPOSES as Record<string, string>)[definition.job], "string", `${definition.job} has a purpose`);
    }
    assert.deepEqual(Object.values(JOB_PURPOSES), ["issue intake", "repair loop", "janitor", "decisions", "merge", "auto-merge", "sweep"]);
    // The JSON carries the same list.
    const json = JSON.parse(explain(loadConfig(FULL, {}), { release: RELEASE, json: true }));
    assert.deepEqual(json.modules.delivery.backgroundPasses.map((pass: any) => `${pass.cron}  ${pass.job} (${pass.purpose})`), passes);
    // GitLab has no fixed-cron jobs: nothing is listed there.
    assert.deepEqual(backgroundPasses("delivery", "gitlab"), []);
  });
  it("names the digest and finding labels from the publisher's constants", () => {
    const dir = mkdtempSync(join(tmpdir(), "explain-labels-"));
    try {
      const file = join(dir, "factory.yaml");
      writeFileSync(file, readFileSync(FULL, "utf8").replace("publish: digest ", "publish: issues "));
      const issue = explain(loadConfig(file, {}), { release: RELEASE, module: "scheduledReview" }).replace(/\s+/g, " ");
      assert.ok(issue.includes(`one issue per finding labelled ${EXPLORED_LABEL}, at most 5 per run, never queued for delivery`));
      assert.ok(issue.includes(`digest issue labelled ${DIGEST_LABEL}`));
      const digest = explain(loadConfig(FULL, {}), { release: RELEASE, module: "scheduledReview" }).replace(/\s+/g, " ");
      assert.ok(digest.includes(
        `one digest issue per day titled "Mordecai daily review YYYY-MM-DD", labelled ${DIGEST_LABEL}, never queued for delivery`));
      writeFileSync(file, readFileSync(FULL, "utf8").replace("publish: digest ", "publish: summary "));
      assert.match(explain(loadConfig(file, {}), { release: RELEASE }).replace(/\s+/g, " "), /Publishes a job summary only; nothing is posted/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(publisher.DIGEST_LABEL, DIGEST_LABEL);
    assert.equal(publisher.EXPLORED_LABEL, EXPLORED_LABEL);
  });
  it("prints each setting you write with its effect, and marks the ones whose runtime is not built with their issue", () => {
    const text = render(FULL).replace(/\s+/g, " ");
    for (const expected of [
      "model.endpoint = https://llm-gateway.example.com/v1: model calls go to llm-gateway.example.com instead of the default provider (accepted, not yet active (#146))",
      "budget.monthlyUsd = 20: spending is capped at $20 for the budget period (accepted, not yet active (#146))",
      "budget.until = monthly: the budget period is a calendar month (accepted, not yet active (#146))",
      "budget.onExceed = pause: at the cap a run is skipped, and the reason is recorded; nothing else is stopped (accepted, not yet active (#146))",
      "labels.finding = type::bug: issues for findings carry the label type::bug (accepted, not yet active (#151))",
      "forge.gitlab.componentPath = platform/mordecai: GitLab components are included from the project platform/mordecai (accepted, not yet active (#153))",
      "inbox.mention = [your-github-login]: @your-github-login are mentioned in what Mordecai posts (accepted, not yet active (#158))",
      "trust.autoPromote = false: Mordecai never moves itself to a higher trust level; the owner does (accepted, not yet active (#156))",
      "modules.review.publish = summary: writes only the job summary: no comment, no check, no label (accepted, not yet active (#144))",
      "modules.review.catchUp = off: runs no catch-up pass for missed events (accepted, not yet active (#143))",
      "modules.review.experts = [security]: reviews with security (accepted, not yet active (#159))",
      "modules.botPullRequests.action = review: reviews them in a lane of their own (accepted, not yet active (#152))",
      "modules.scheduledReview.limits.maxFindings = 5: at most 5 findings per run (accepted, not yet active (#150))",
      "modules.triage.mode = advise:",
      "(accepted, not yet active (#155))",
      "modules.merge.scope = twoWayDoors: merges changes that are green, approved on the exact head and touch no one-way path operations enabled",
    ]) assert.ok(text.includes(expected), `missing: ${expected}`);
    // runtime.repository is active (sync writes it): no mark.
    assert.match(text, /runtime\.repository = example-org\/mordecai-mirror: the runtime and the called workflows come from example-org\/mordecai-mirror, a mirror, instead of \S+\/mordecai\n?/.source ? /runtime\.repository = example-org\/mordecai-mirror: the runtime and the called workflows come from example-org\/mordecai-mirror, a mirror, instead of \S+/ : /x/);
    assert.doesNotMatch(text, /runtime\.repository[^.]*\(accepted/);
    // A key that runs today is not marked, and a file that sets none of the pending keys has no mark at all.
    assert.doesNotMatch(render(REVIEW_ONLY), /accepted, not yet active/);
    assert.doesNotMatch(text, /modules\.scheduledReview\.schedule[^(]*\(accepted/);
    // The footer names the commands that are not available yet.
    assert.match(render(REVIEW_ONLY), /\nNot available yet: `mordecai report`, `mordecai remove` \(#147\)\.\n$/);
    const json = JSON.parse(render(FULL, { json: true }));
    assert.deepEqual(json.notAvailable, [{ command: "mordecai report", issue: 147 }, { command: "mordecai remove", issue: 147 }]);
    assert.ok(json.notYetActive.some((entry: any) => entry.path === "model.endpoint" && entry.issue === 146));
    assert.ok(json.notYetActive.some((entry: any) => entry.path === "modules.delivery.pilot" && entry.issue === null));
    assert.ok(!json.notYetActive.some((entry: any) => entry.path === "modules.scheduledReview.schedule"));
    assert.ok(!json.notYetActive.some((entry: any) => entry.path === "runtime.repository"));
  });
  it("marks the modules with no runtime of their own, with the issue that builds each", () => {
    const text = render(WEB_APP).replace(/\s+/g, " ");
    assert.match(text, /triage enabled Runs on issues labelled ready-for-agent; Mordecai assesses new issues and offers them itself.*Its own workflow and its issues-write-only token are accepted, not yet active \(#155\); until then the delivery jobs act on this mode/);
    const bare = explain(normalizeConfig({ version: 1, modules: { review: {}, botPullRequests: {}, merge: {} } }), { release: RELEASE }).replace(/\s+/g, " ");
    assert.match(bare, /botPullRequests enabled Runs on nothing yet \(accepted, not yet active \(#152\)\)/);
    assert.match(bare, /merge enabled Runs on nothing yet \(accepted, not yet active \(#152\)\)/);
    const json = JSON.parse(explain(normalizeConfig({ version: 1, modules: { review: {}, botPullRequests: {}, triage: {} } }), { release: RELEASE, json: true }));
    assert.deepEqual(json.notYetActive, [{ path: "modules.botPullRequests", issue: 152 }, { path: "modules.triage", issue: 155 }]);
    const alone = explain(normalizeConfig({ version: 1, modules: { triage: {} } }), { release: RELEASE }).replace(/\s+/g, " ");
    assert.match(alone, /Nothing runs until delivery is enabled or its own workflow lands/);
  });
});

describe("mordecai explain custom experts", () => {
  const config = (experts: string[]) => normalizeConfig({ version: 1, modules: { scheduledReview: { experts } } });
  const flat = (text: string) => text.replace(/\s+/g, " ");

  it("lists a custom name with its file, as accepted and not run, and keeps built-in names running", () => {
    const text = explain(config(["security", "api-compat"]), { release: RELEASE });
    assert.match(text, /^ {2}Experts {6}security$/m);
    assert.ok(flat(text).includes("api-compat: custom, .mordecai/experts/api-compat.md; accepted, not yet active (#159)"), text);
    const json = JSON.parse(explain(config(["security", "api-compat"]), { release: RELEASE, json: true })).modules.scheduledReview;
    assert.deepEqual(json.experts.map((expert: any) => [expert.name, expert.source, expert.runs]), [["security", "builtin", true], ["api-compat", "custom", false]]);
    assert.doesNotMatch(explain(config(["security", "qa"]), { release: RELEASE }), /custom/);
  });

  it("says the scheduled review has nothing to run when every listed expert is custom, in explain and in the warnings", () => {
    const only = config(["api-compat", "billing"]);
    const text = flat(explain(only, { release: RELEASE }));
    assert.ok(text.includes("or on demand; no built-in expert is listed, so the scheduled review has nothing to run"), text);
    assert.ok(JSON.parse(explain(only, { release: RELEASE, json: true })).modules.scheduledReview.runsOn.endsWith("no built-in expert is listed, so the scheduled review has nothing to run"));
    assert.ok(customExpertWarnings(only).includes("scheduledReview.experts: no built-in expert is listed, so the scheduled review has nothing to run"));
    // A built-in left in the list: neither says it.
    const built = config(["security", "api-compat"]);
    assert.doesNotMatch(explain(built, { release: RELEASE }), /nothing to run/);
    assert.ok(!customExpertWarnings(built).some((message) => /nothing to run/.test(message)), customExpertWarnings(built).join("\n"));
    // A disabled scheduled review has no warning.
    assert.deepEqual(customExpertWarnings(normalizeConfig({ version: 1, modules: { review: {} } })), []);
  });
});

describe("mordecai explain wording", () => {
  it("tells a version 1 file with no FACTORY_APP_SLUG where the login comes from, and what it is until then", () => {
    for (const text of [render(REVIEW_ONLY), explain(loadConfig(REVIEW_ONLY, {}), { release: RELEASE, json: true })]) {
      assert.ok(text.replace(/\s+/g, " ").includes("not set (set FACTORY_APP_SLUG: gh variable set FACTORY_APP_SLUG --body <slug>; mordecai init sets it on a new install; until then mordecai-factory[bot])"), text);
      assert.doesNotMatch(text, /not set yet/);
    }
    // A slug that is set is the login.
    assert.doesNotMatch(explain(loadConfig(REVIEW_ONLY, { FACTORY_APP_SLUG: "acme-bot" }), { release: RELEASE }), /not set/);
  });
  it("tells a file how to enable a module that is off", () => {
    const v1 = render(REVIEW_ONLY).replace(/\s+/g, " ");
    assert.match(v1, /operations disabled \(add `operations: \{ url: https:\/\/example\.com\/health \}` under modules\)/);
    assert.match(v1, /triage disabled \(add `triage: \{\}` under modules\)/);
    assert.doesNotMatch(v1, /switch to version|migrate/);
  });
  it("gives a fixed workflow cron no time zone, and a module's own schedule its zone", () => {
    const view = { schedule: "0 8 * * 1-5", timezone: "Europe/Lisbon" };
    // review's cron is fixed: the module's time zone is not its zone.
    assert.deepEqual(schedulesOf("review", view), [
      { cron: "*/30 * * * *", timezone: undefined, text: "every 30 minutes" },
    ]);
    // scheduledReview's schedule is the module's own.
    assert.deepEqual(schedulesOf("scheduledReview", view), [
      { cron: "0 8 * * 1-5", timezone: "Europe/Lisbon", text: "Monday to Friday at 08:00 (Europe/Lisbon)" },
    ]);
    assert.deepEqual(schedulesOf("delivery", view).filter((entry) => entry.timezone !== undefined), []);
  });
});

describe("mordecai explain CLI", () => {
  const run = (args: string[], config = REVIEW_ONLY) =>
    spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs"), ...args], {
      encoding: "utf8",
      env: cleanEnv({ FACTORY_CONFIG: config }),
    });

  it("reads FACTORY_CONFIG and exits 0", () => {
    const result = run([]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Mordecai CLI (?:v\d+\.\d+\.\d+|unreleased(?: \([0-9a-f]+\))?) · factory\.yaml v1\n/);
    assert.doesNotMatch(result.stdout, /Mordecai v1\.6\.0/, "package.json's version is not the release");
  });
  it("fails with exit 2 when there is no factory.yaml here, never describing Mordecai's own", () => {
    const dir = mkdtempSync(join(tmpdir(), "explain-empty-"));
    try {
      const result = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], {
        encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: undefined }),
      });
      assert.equal(result.status, 2);
      assert.equal(result.stderr, `No factory.yaml in ${realpathSync(dir)}. Run \`mordecai init --module review --sha <commit> --runtime PATH\` (PATH is a local clone of ${SLUG}; see docs/tutorials/review-your-first-pull-request.md#pin-a-commit) to start, or set FACTORY_CONFIG.\n`);
      assert.equal(result.stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("prints the resolved config path, relative to the working directory, and warns about a custom expert", (context) => {
    const dir = mkdtempSync(join(tmpdir(), "explain-here-"));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  scheduledReview:\n    experts: [security, api-review]\n");
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], {
      encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: undefined }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Mordecai CLI \S+(?: \(\w+\))? · factory\.yaml v1\nConfig: factory\.yaml\n/);
    // The name is checked by shape only: the file is not looked for, so no error, only the note that it is not run yet.
    assert.equal(result.stderr, "warning: scheduledReview.experts: api-review is not a built-in expert; custom experts (.mordecai/experts/api-review.md) are accepted but not yet active (#159)\n");
  });
  it("exits 2 and lists the modules for an unknown module", () => {
    const result = run(["--module", "nope"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, new RegExp(MODULE_NAMES.join(", ")));
  });
  it("exits 2 for every usage error: an unknown flag, forge or module, and a flag without its value", () => {
    for (const args of [["--bogus"], ["--forge", "bitbucket"], ["--module", "nope"], ["--repo"], ["--module"], ["--forge", "--json"], ["--repo", "--json"]]) {
      const result = run(args);
      assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
      assert.equal(result.stdout, "");
    }
    assert.match(run(["--repo"]).stderr, /^--repo needs a value\nUsage: mordecai explain/);
  });
  it("accepts --repo OWNER/REPO and ignores it: the output is the same, and it reads the current directory", () => {
    const plain = run([]);
    for (const args of [["--repo", "acme/widgets"], ["--repo=acme/widgets"]]) {
      const named = run(args);
      assert.equal(named.status, 0, named.stderr);
      assert.equal(named.stdout, plain.stdout);
      assert.equal(named.stderr, plain.stderr);
    }
  });
  it("--help has the layout of init, sync and try: a Usage line, then one line per option with its description", () => {
    const help = run(["--help"]);
    assert.equal(help.status, 0, help.stderr);
    const lines = help.stdout.trimEnd().split("\n");
    assert.equal(lines[0], "Usage: mordecai explain [options]");
    assert.equal(lines[1], "");
    const options = lines.slice(2);
    assert.deepEqual(options.map((line) => /^ {2}(--[a-z-]+)(?: [A-Za-z|/]+)? {2,}\S/.exec(line)?.[1]), ["--module", "--json", "--forge", "--app-id", "--app-slug", "--repo", "--help"],
      `every option has a description on its own line:\n${help.stdout}`);
    assert.match(options[0], new RegExp(MODULE_NAMES.join(", ")));
    assert.ok(options.some((line) => /^ {2}--repo OWNER\/REPO {2}accepted and ignored: explain reads factory\.yaml in the current directory$/.test(line)), help.stdout);
    // A wrong flag prints the same block after the error.
    const wrong = run(["--bogus"]);
    assert.equal(wrong.stderr, `Unknown argument: --bogus\n${help.stdout}`);
  });
  it("exits 2 and names the file it could not read, as the user wrote it", (context) => {
    const dir = mkdtempSync(join(tmpdir(), "explain-bad-"));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "bad1.yaml"), "version: 9\n");
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], {
      encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: "./bad1.yaml" }),
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^\.\/bad1\.yaml: Unsupported factory config version: 9/);
    const missing = run([], join(ROOT, "tests/fixtures/explain/missing.yaml"));
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /^Cannot read .*tests\/fixtures\/explain\/missing\.yaml: ENOENT/);
    assert.doesNotMatch(missing.stderr, /factory\.yaml/);
  });
});

describe("mordecai explain names the release by tag, never by package.json", () => {
  const SHA = "ab".repeat(20);
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", env: cleanEnv() });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const scratch = (context: { after: (fn: () => void) => void }) => {
    const dir = mkdtempSync(join(tmpdir(), "explain-release-"));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  /** A Mordecai checkout whose package.json says 9.9.9, which no output may mention. */
  const runtime = (context: { after: (fn: () => void) => void }, tag?: string) => {
    const dir = scratch(context);
    git(dir, "init", "--quiet");
    writeFileSync(join(dir, "package.json"), '{"version":"9.9.9"}\n');
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "c");
    if (tag) git(dir, "tag", tag);
    return dir;
  };
  const consumer = (context: { after: (fn: () => void) => void }, comment: string) => {
    const dir = scratch(context);
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    const text = githubWorkflow(loadConfig(REVIEW_ONLY, {}).modules, { sha: SHA });
    writeFileSync(join(dir, ".github/workflows/mordecai.yml"), text.replace(`@${SHA}`, `@${SHA}${comment}`));
    writeFileSync(join(dir, "factory.yaml"), readFileSync(REVIEW_ONLY, "utf8"));
    return dir;
  };

  it("pinnedRelease is the commit the generated workflow pins and the release tag it names, else untagged", (context) => {
    assert.deepEqual(pinnedRelease(consumer(context, " # v1.22.0")), { sha: SHA, tag: "v1.22.0" });
    // A comment that is not a release tag names no release.
    assert.deepEqual(pinnedRelease(consumer(context, " # main")), { sha: SHA, tag: undefined });
    assert.deepEqual(pinnedRelease(consumer(context, "")), { sha: SHA, tag: undefined });
    assert.equal(pinnedRelease(scratch(context)), undefined, "no generated workflow, no pin");
  });

  it("releaseLabel is the exact tag of the running checkout, else unreleased (<short sha>), whatever the workflow pins", (context) => {
    assert.equal(releaseLabel(runtime(context, "v2.0.0")), "v2.0.0");
    const untagged = runtime(context);
    assert.equal(releaseLabel(untagged), `unreleased (${git(untagged, "rev-parse", "--short", "HEAD")})`);
    // A tag on an older commit is not an exact match for HEAD.
    const behind = runtime(context, "v1.0.0");
    writeFileSync(join(behind, "f"), "x");
    git(behind, "add", ".");
    git(behind, "commit", "--quiet", "-m", "later");
    assert.match(releaseLabel(behind), /^unreleased \([0-9a-f]+\)$/);
    // Not a git checkout at all (an installed copy).
    assert.equal(releaseLabel(scratch(context)), "unreleased");
  });

  it("prints the CLI's own release in the header and the pin of the repository on its own line", (context) => {
    const dir = consumer(context, " # v1.22.0");
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], { encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: undefined }) });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^Mordecai CLI (?:v\\d+\\.\\d+\\.\\d+|unreleased(?: \\([0-9a-f]+\\))?) · factory\\.yaml v1\\nConfig: factory\\.yaml\\nPinned: ${SHA} \\(v1\\.22\\.0\\)\\n\\n`));
    assert.doesNotMatch(result.stdout.split("\n")[0], /v1\.22\.0/, "the header is the CLI, not the pin");
    const untagged = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], { encoding: "utf8", cwd: consumer(context, ""), env: cleanEnv({ FACTORY_CONFIG: undefined }) });
    assert.match(untagged.stdout, new RegExp(`\\nPinned: ${SHA} \\(untagged\\)\\n`));
    const json = JSON.parse(spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs"), "--json"], { encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: undefined }) }).stdout);
    assert.deepEqual(json.pinned, { sha: SHA, tag: "v1.22.0" });

    // No generated workflow: no Pinned line.
    const bare = scratch(context);
    writeFileSync(join(bare, "factory.yaml"), readFileSync(REVIEW_ONLY, "utf8"));
    const unpinned = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], { encoding: "utf8", cwd: bare, env: cleanEnv({ FACTORY_CONFIG: undefined }) });
    assert.doesNotMatch(unpinned.stdout, /v1\.6\.0|Pinned:/);
    assert.match(unpinned.stdout, /^Mordecai CLI (?:v\d+\.\d+\.\d+|unreleased(?: \([0-9a-f]+\))?) · /);
  });
});
