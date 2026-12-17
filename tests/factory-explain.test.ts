import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { loadConfig } from "../scripts/factory/config.mjs";
import { describeCron, explain, schedulesOf } from "../scripts/factory/cli/explain.mjs";
import { githubWorkflow, MODULE_WORKFLOWS } from "../scripts/factory/sync/generate.mjs";
import { DIGEST_LABEL, EXPLORED_LABEL } from "../scripts/daily-review/labels.mjs";
import * as publisher from "../scripts/daily-review/lib.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

// loadConfig runs in-process here; a shell's FACTORY_* must not steer it.
after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const GOLDEN = join(ROOT, "tests/fixtures/explain");
const RELEASE = "v1.6.0";
const REVIEW_ONLY = join(ROOT, "examples/v1/review-only.factory.yaml");
const FULL = join(ROOT, "examples/v1/full.factory.yaml");
const CONVOCADOS = join(ROOT, "examples/v1/convocados.factory.yaml");
const LEGACY = join(ROOT, "examples/convocados.factory.yaml");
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
  it("convocados v1", () => golden("convocados-v1.txt", render(CONVOCADOS)));
  it("legacy factory.yaml", () => {
    const text = render(LEGACY);
    assert.match(text, /^Mordecai v1\.6\.0 · legacy factory\.yaml \(no version key\)\n/);
    golden("legacy-convocados.txt", text);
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
    const text = render(CONVOCADOS).replace(/\s+/g, " ");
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
          assert.ok(text.includes(describeCron(cron)), `${name}: explain does not mention ${cron} (${describeCron(cron)})`);
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 8, "the table must have schedules to check");
    assert.match(text, /pullRequestReview enabled Runs on .*also every 30 minutes, to catch missed events/);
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
    assert.equal(text.match(/\(validated, not executed yet\)/g)?.length, 2);
    assert.equal(text.match(/Custom experts and tools are validated but not run in this release\./g)?.length, 1);
    assert.doesNotMatch(render(REVIEW_ONLY), /validated/);
  });
});

describe("mordecai explain wording", () => {
  it("never names the variable when the identity is not set yet", () => {
    for (const text of [render(REVIEW_ONLY), explain(loadConfig(REVIEW_ONLY, {}), { release: RELEASE, json: true })]) {
      assert.match(text, /not set yet \(mordecai init configures it\)/);
      assert.doesNotMatch(text, /FACTORY_APP_SLUG/);
    }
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
    assert.match(result.stdout, /^Mordecai v\d+\.\d+\.\d+ · factory\.yaml v1\n/);
  });
  it("fails with exit 2 when there is no factory.yaml here, never describing Mordecai's own", () => {
    const dir = mkdtempSync(join(tmpdir(), "explain-empty-"));
    try {
      const result = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], {
        encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: undefined }),
      });
      assert.equal(result.status, 2);
      assert.equal(result.stderr, `No factory.yaml in ${realpathSync(dir)}. Run \`mordecai init --module pullRequestReview\` to start, or set FACTORY_CONFIG.\n`);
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
    assert.match(again.stdout, /^Mordecai v[\d.]+ · factory\.yaml v1\nConfig: factory\.yaml\n/);
    // architecture is selected and defined by the file: it is a custom expert, validated but not run.
    assert.equal(again.stderr, "warning: dailyReview.experts: architecture is a custom expert; custom experts are validated but not run in this release\n");
  });
  it("exits 64 and lists the modules for an unknown module", () => {
    const result = run(["--module", "nope"]);
    assert.equal(result.status, 64);
    assert.match(result.stderr, /pullRequestReview, dailyReview, delivery, operations/);
  });
  it("exits 64 for an unknown flag", () => {
    assert.equal(run(["--bogus"]).status, 64);
  });
  it("exits 1 and names the file it could not read, as the user wrote it", (context) => {
    const dir = mkdtempSync(join(tmpdir(), "explain-bad-"));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "bad1.yaml"), "version: 9\n");
    const result = spawnSync(process.execPath, [join(ROOT, "scripts/factory/cli/explain.mjs")], {
      encoding: "utf8", cwd: dir, env: cleanEnv({ FACTORY_CONFIG: "./bad1.yaml" }),
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Cannot read \.\/bad1\.yaml: Unsupported factory config version: 9/);
    const missing = run([], join(ROOT, "tests/fixtures/explain/missing.yaml"));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /^Cannot read .*tests\/fixtures\/explain\/missing\.yaml: ENOENT/);
    assert.doesNotMatch(missing.stderr, /factory\.yaml/);
  });
});
