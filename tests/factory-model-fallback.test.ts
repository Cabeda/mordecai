import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { pickForCatalog } from "../scripts/factory/model-chain.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const chain = [
  { providerID: "prov", id: "missing" },
  { providerID: "prov", id: "also-missing" },
  { providerID: "prov", id: "fallback" },
  { providerID: "other", id: "last" },
];

test("catalog fallback picks the first listed chain entry after the requested model", () => {
  assert.equal(pickForCatalog(chain, "prov/missing", ["prov/fallback", "other/last"]), "prov/fallback");
});

test("catalog fallback preserves the requested model when the catalog lists it", () => {
  assert.equal(pickForCatalog(chain, "prov/missing", ["prov/missing", "prov/fallback"]), "prov/missing");
});

test("catalog fallback preserves the requested model when availability cannot be established", () => {
  assert.equal(pickForCatalog(chain, "prov/missing", null), "prov/missing");
  assert.equal(pickForCatalog(chain, "prov/missing", []), "prov/missing");
});

test("catalog fallback never leaves the configured chain", () => {
  assert.equal(pickForCatalog(chain, "prov/missing", ["prov/unlisted"]), "prov/missing");
  assert.equal(pickForCatalog(chain, "outside/model", ["prov/fallback"]), "outside/model");
});

function runEntry(t: { after: (fn: () => void) => void }, catalog: string[] | null) {
  const dir = mkdtempSync(join(tmpdir(), "factory-model-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, "calls");
  writeFileSync(join(dir, process.platform === "win32" ? "npm.cmd" : "npm"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_NPM_CALLS, JSON.stringify(args) + "\\n");
if (args.includes("models")) {
  ${catalog === null ? "process.exit(3);" : `console.log(${JSON.stringify(catalog.join("\n"))});`}
} else if (args.includes("session")) {
  console.log("[]");
}
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, ["scripts/factory/opencode.mjs", "run", "--agent", "janitor", "--model", "prov/missing", "prompt"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_NPM_CALLS: calls,
      FACTORY_MODEL: "prov/missing", FACTORY_MODEL_CHAIN: "prov/missing,prov/fallback",
      OPENCODE_CONFIG_CONTENT: "", GITHUB_STEP_SUMMARY: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  return { stdout: result.stdout, calls: readFileSync(calls, "utf8") };
}

test("the CLI entry point runs the first listed fallback when the requested model left the catalog", t => {
  const run = runEntry(t, ["prov/fallback", "other/last"]);
  assert.match(run.calls, /"run"/);
  assert.match(run.calls, /"--model","prov\/fallback"/);
  assert.match(run.stdout, /prov\/missing not in model catalog; using prov\/fallback/);
});

test("the CLI entry point preserves the requested model when the catalog check fails", t => {
  const run = runEntry(t, null);
  assert.match(run.calls, /"--model","prov\/missing"/);
});

test("every model workflow binds FACTORY_MODEL_CHAIN from the repo variable", () => {
  const names = [
    "factory-daily.yml", "factory-fix.yml", "factory-fix-loop.yml", "factory-issue.yml",
    "factory-janitor.yml", "factory-reviewer.yml", "factory-sweep.yml",
  ];
  for (const name of names) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    assert.match(workflow, /FACTORY_MODEL_CHAIN: \$\{\{ vars\.FACTORY_MODEL_CHAIN \}\}/, `${name} must bind FACTORY_MODEL_CHAIN`);
  }
  for (const name of ["factory-issue.yml", "factory-reviewer.yml"]) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    assert.match(workflow, /-e FACTORY_MODEL_CHAIN/, `${name} must pass FACTORY_MODEL_CHAIN into Docker`);
  }
});
