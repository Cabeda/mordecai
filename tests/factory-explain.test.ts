import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { customExpertWarnings, loadConfig } from "../scripts/factory/config.mjs";
import { normalizeConfig } from "../scripts/factory/modules.mjs";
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
const LEGACY = join(ROOT, "examples/web-app.factory.yaml");
const LEGACY_WITHOUT_OPERATIONS = join(ROOT, "examples/dotfiles.factory.yaml");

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
  it("legacy factory.yaml", () => {
    const text = render(LEGACY);
    assert.match(text, /^Mordecai v1\.6\.0 · legacy factory\.yaml \(no version key\)\n/);
    golden("legacy-web-app.txt", text);
  });
  it("names the app when known", () => {
    const text = render(REVIEW_ONLY, { appSlug: "acme-mordecai", appId: "123456" });
    assert.match(text, /Identity {5}acme-mordecai\[bot\] \(GitHub App 123456\)/);
  });
  it("uses the slug from FACTORY_APP_SLUG", () => {
    assert.match(render(REVIEW_ONLY, {}, { FACTORY_APP_SLUG: "acme-mordecai" }), /Identity {5}acme-mordecai\[bot\]/);
  });
  it("shows where each daily review value came from", () => {
    golden("module-dailyReview-full.txt", render(FULL, { module: "dailyReview" }));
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
  it("never prints a tool URL path or a secret value", () => {
    const text = render(FULL).replace(/\s+/g, " ");
    assert.match(text, /host catalog\.internal\.example, token from secret SERVICE_CATALOG_TOKEN/);
    assert.doesNotMatch(text, /\/mcp/);
  });
  it("explains two-way-door merging with the built-in checks", () => {
    const text = render(WEB_APP).replace(/\s+/g, " ");
    assert.match(text, /Merges two-way-door Changes that pass review and required checks: CI, /);
    assert.match(text, /one-way doors wait for the owner/);
  });
  it("emits the same data as JSON with stable keys", () => {
    const json = JSON.parse(render(FULL, { json: true }));
    assert.deepEqual(Object.keys(json), ["release", "configVersion", "legacy", "header", "modules"]);
    assert.deepEqual(Object.keys(json.modules), ["pullRequestReview", "dailyReview", "delivery", "operations"]);
    assert.equal(json.configVersion, 1);
    assert.equal(json.modules.dailyReview.runsOn, "Monday to Friday at 08:00 (Europe/Lisbon), or on demand");
    assert.deepEqual(json.modules.dailyReview.tools, [
      { name: "serviceCatalog", type: "mcp", host: "catalog.internal.example", secret: "SERVICE_CATALOG_TOKEN" },
    ]);
    golden("full.json", render(FULL, { json: true }));
  });
  it("marks disabled modules in JSON", () => {
    const json = JSON.parse(render(REVIEW_ONLY, { json: true }));
    assert.equal(json.modules.pullRequestReview.enabled, true);
    assert.deepEqual(json.modules.dailyReview, { enabled: false, howToEnable: "add `dailyReview: {}` under modules" });
  });
  it("adds resolved values to JSON for --module", () => {
    const json = JSON.parse(render(FULL, { json: true, module: "dailyReview" }));
    assert.deepEqual(json.resolved.dailyReview.find((entry: { path: string }) => entry.path === "modules.dailyReview.timezone"), {
      path: "modules.dailyReview.timezone", value: "Europe/Lisbon", source: "factory.yaml",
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
    assert.match(text, /pullRequestReview enabled Runs on .*also every 30 minutes, to catch missed events/);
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
      writeFileSync(file, readFileSync(FULL, "utf8").replace("publish: issue ", "publish: digest "));
      const digest = explain(loadConfig(file, {}), { release: RELEASE, module: "dailyReview" }).replace(/\s+/g, " ");
      assert.ok(digest.includes(
        `one digest issue per day titled "Mordecai daily review YYYY-MM-DD", labelled ${DIGEST_LABEL}, never queued for delivery`));
      const issue = explain(loadConfig(FULL, {}), { release: RELEASE, module: "dailyReview" }).replace(/\s+/g, " ");
      assert.ok(issue.includes(`one issue per finding labelled ${EXPLORED_LABEL}, at most 5 per run, never queued for delivery`));
      assert.ok(issue.includes(`digest issue labelled ${DIGEST_LABEL}`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(publisher.DIGEST_LABEL, DIGEST_LABEL);
    assert.equal(publisher.EXPLORED_LABEL, EXPLORED_LABEL);
  });
  it("marks custom experts and tools as validated but not executed", () => {
    const text = render(FULL).replace(/\s+/g, " ");
    // The tool row. The expert in the example is named like a built-in, so it is an override, not a custom row.
    assert.equal(text.match(/\(validated, not executed yet\)/g)?.length, 1);
    assert.equal(text.match(/Custom experts and tools are validated but not run in this release\./g)?.length, 1);
    assert.doesNotMatch(render(REVIEW_ONLY), /validated/);
  });
  it("says a custom expert named like a built-in overrides it, and that the built-in still runs", () => {
    const text = render(FULL).replace(/\s+/g, " ");
    assert.ok(text.includes("architecture: custom override of the built-in (not executed yet; the built-in runs)"), text);
    assert.doesNotMatch(text, /architecture: custom, instructions/);
    const json = JSON.parse(render(FULL, { json: true }));
    assert.deepEqual(json.modules.dailyReview.experts.map((expert: any) => [expert.name, expert.source, expert.overridesBuiltin]), [
      ["architecture", "custom", true], ["security", "builtin", undefined], ["qa", "builtin", undefined],
    ]);
  });
});

describe("mordecai explain custom experts", () => {
  const config = (experts: string[]) => normalizeConfig({
    version: 1,
    modules: { dailyReview: { experts } },
    experts: {
      "api-compat": { instructions: "docs/experts/api.md", tools: ["catalog"] },
      billing: { instructions: "docs/experts/billing.md", tools: ["ledger", "catalog"] },
    },
    tools: {
      catalog: { type: "mcp", url: "https://catalog.internal.example/mcp", tokenFrom: "CATALOG_TOKEN" },
      ledger: { type: "mcp", url: "https://ledger.internal.example/mcp", tokenFrom: "LEDGER_TOKEN" },
    },
  });
  const flat = (text: string) => text.replace(/\s+/g, " ");

  it("lists every declared custom expert and its tools, also when dailyReview.experts does not name it", () => {
    const text = flat(explain(config(["security", "api-compat"]), { release: RELEASE }));
    assert.ok(text.includes("api-compat: custom, instructions docs/experts/api.md; tools: catalog (validated, not executed yet)"), text);
    // billing is declared but not in the list: listed, its tools too, marked as not in the list.
    assert.ok(text.includes("billing: custom, instructions docs/experts/billing.md; tools: ledger, catalog; not in dailyReview.experts (validated, not executed yet)"), text);
    assert.ok(text.includes("Tool catalog: mcp, host catalog.internal.example, token from secret CATALOG_TOKEN (validated, not executed yet)"), text);
    assert.ok(text.includes("Tool ledger: mcp, host ledger.internal.example, token from secret LEDGER_TOKEN (validated, not executed yet)"), text);
    assert.equal(text.match(/Tool catalog:/g)?.length, 1, "a tool two experts use is listed once");
    // It does not run, and the list still says what does.
    assert.match(explain(config(["security", "api-compat"]), { release: RELEASE }), /^ {2}Experts {6}security$/m);
    const json = JSON.parse(explain(config(["security", "api-compat"]), { release: RELEASE, json: true })).modules.dailyReview;
    assert.deepEqual(json.experts.map((expert: any) => [expert.name, expert.listed]), [["security", true], ["api-compat", true], ["billing", false]]);
    assert.deepEqual(json.tools.map((tool: any) => tool.name), ["catalog", "ledger"]);
  });

  it("lists a custom expert even when the list names only built-in ones", () => {
    const text = flat(explain(config(["security"]), { release: RELEASE }));
    assert.ok(text.includes("api-compat: custom, instructions docs/experts/api.md; tools: catalog; not in dailyReview.experts (validated, not executed yet)"), text);
    assert.ok(text.includes("Tool catalog:"), text);
    assert.ok(text.includes("Custom experts and tools are validated but not run in this release."), text);
  });

  it("does not list in the Experts row a custom expert named like a built-in that dailyReview.experts leaves out", () => {
    const unlisted = normalizeConfig({
      version: 1,
      modules: { dailyReview: { experts: ["security"] } },
      experts: { qa: { instructions: "docs/experts/qa.md" } },
    });
    const text = explain(unlisted, { release: RELEASE });
    assert.match(text, /^ {2}Experts {6}security$/m);
    assert.match(flat(text), /qa: custom, instructions docs\/experts\/qa\.md; not in dailyReview\.experts \(validated, not executed yet\)/);
    // Listed, the same expert runs as the built-in.
    assert.match(explain(normalizeConfig({ version: 1, modules: { dailyReview: { experts: ["security", "qa"] } }, experts: { qa: { instructions: "docs/experts/qa.md" } } }), { release: RELEASE }), /^ {2}Experts {6}security, qa$/m);
  });

  it("says the daily review has nothing to run when every listed expert is custom, in explain and in the warnings", () => {
    const only = config(["api-compat", "billing"]);
    const text = flat(explain(only, { release: RELEASE }));
    assert.ok(text.includes("or on demand; no built-in expert is listed, so the daily review has nothing to run"), text);
    assert.ok(JSON.parse(explain(only, { release: RELEASE, json: true })).modules.dailyReview.runsOn.endsWith("no built-in expert is listed, so the daily review has nothing to run"));
    assert.ok(customExpertWarnings(only).includes("dailyReview.experts: no built-in expert is listed, so the daily review has nothing to run"));
    // A built-in left in the list: neither says it. A custom expert named like a built-in keeps that built-in running.
    for (const built of [config(["security", "api-compat"]), normalizeConfig({ version: 1, modules: { dailyReview: { experts: ["qa"] } }, experts: { qa: { instructions: "docs/experts/qa.md" } } })]) {
      assert.doesNotMatch(explain(built, { release: RELEASE }), /nothing to run/);
      assert.ok(!customExpertWarnings(built).some((message) => /nothing to run/.test(message)), customExpertWarnings(built).join("\n"));
    }
    // A disabled daily review has no warning.
    assert.deepEqual(customExpertWarnings(normalizeConfig({ version: 1, modules: { pullRequestReview: {} }, experts: { "xx": { instructions: "docs/x.md" } } })), []);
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
  it("tells a legacy file to switch to version 1 before enabling a module", () => {
    const legacy = render(LEGACY_WITHOUT_OPERATIONS).replace(/\s+/g, " ");
    assert.match(legacy, /operations disabled \(switch to version: 1 first \(mordecai sync --migrate\), then add `operations: \{ url: https:\/\/example\.com\/health \}` under modules\)/);
    const v1 = render(REVIEW_ONLY).replace(/\s+/g, " ");
    assert.match(v1, /operations disabled \(add `operations: \{ url: https:\/\/example\.com\/health \}` under modules\)/);
    assert.doesNotMatch(v1, /switch to version/);
  });
  it("gives a fixed workflow cron no time zone, and a module's own schedule its zone", () => {
    const view = { schedule: "0 8 * * 1-5", timezone: "Europe/Lisbon" };
    // pullRequestReview's cron is fixed: the module's time zone is not its zone.
    assert.deepEqual(schedulesOf("pullRequestReview", view), [
      { cron: "*/30 * * * *", timezone: undefined, text: "every 30 minutes" },
    ]);
    // dailyReview's schedule is the module's own.
    assert.deepEqual(schedulesOf("dailyReview", view), [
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
      assert.equal(result.stderr, `No factory.yaml in ${realpathSync(dir)}. Run \`mordecai init --module pullRequestReview --sha <commit> --runtime PATH\` (PATH is a local clone of ${SLUG}; see docs/tutorials/review-your-first-pull-request.md#pin-a-commit) to start, or set FACTORY_CONFIG.\n`);
      assert.equal(result.stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("prints the resolved config path, relative to the working directory, and refuses a missing instructions file", (context) => {
    const dir = mkdtempSync(join(tmpdir(), "explain-here-"));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "factory.yaml"), readFileSync(FULL, "utf8"));
    const explainHere = () => spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], {
      encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: undefined }),
    });
    const missing = explainHere();
    assert.equal(missing.status, 2);
    assert.equal(missing.stdout, "");
    assert.equal(missing.stderr, "experts.architecture.instructions: .github/mordecai/architecture.md does not exist; create it or correct the path\n");

    mkdirSync(join(dir, ".github/mordecai"), { recursive: true });
    writeFileSync(join(dir, ".github/mordecai/architecture.md"), "# architecture\n");
    const again = explainHere();
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^Mordecai CLI \S+(?: \(\w+\))? · factory\.yaml v1\nConfig: factory\.yaml\n/);
    // architecture is defined by the file with a built-in's name: an override, and the built-in still runs.
    assert.equal(again.stderr, "warning: experts.architecture overrides the built-in architecture expert; in this release the built-in still runs and .github/mordecai/architecture.md is not read\n");
  });
  it("exits 2 and lists the modules for an unknown module", () => {
    const result = run(["--module", "nope"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /pullRequestReview, dailyReview, delivery, operations/);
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
    assert.match(options[0], /pullRequestReview, dailyReview, delivery, operations/);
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
