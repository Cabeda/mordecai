import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FILE_TO_JOB, dispatchTarget } from "../scripts/factory/dispatch.mjs";
import { cleanEnv } from "./fixtures/clean-env.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("native mode keeps the file name", () => {
  assert.deepEqual(dispatchTarget("factory-reviewer.yml", {}), { workflow: "factory-reviewer.yml", args: [], runName: null });
});

test("caller mode maps every file to its job", () => {
  for (const [file, id] of Object.entries(FILE_TO_JOB)) {
    assert.deepEqual(dispatchTarget(file, { FACTORY_CALLER_WORKFLOW: "mordecai.yml" }), {
      workflow: "mordecai.yml", args: ["-f", `job=${id}`], runName: `mordecai ${id}`,
    });
  }
  assert.equal(Object.keys(FILE_TO_JOB).length, 10);
});

test("rejects a bad caller name and an unknown file", () => {
  assert.throws(() => dispatchTarget("factory-issue.yml", { FACTORY_CALLER_WORKFLOW: "../x.yml" }));
  assert.throws(() => dispatchTarget("factory-issue.yml", { FACTORY_CALLER_WORKFLOW: "a b.yml" }));
  assert.throws(() => dispatchTarget("factory-setup.yml", { FACTORY_CALLER_WORKFLOW: "mordecai.yml" }));
});

test("CLI prints target and run filter", () => {
  const run = (mode: string, caller?: string) => spawnSync("node", ["scripts/factory/dispatch.mjs", mode, "factory-merge.yml"], {
    cwd: root, encoding: "utf8", env: cleanEnv({ FACTORY_CALLER_WORKFLOW: caller ?? "" }),
  }).stdout;
  assert.equal(run("target"), "factory-merge.yml\n");
  assert.equal(run("run-filter"), "\n");
  assert.equal(run("target", "mordecai.yml"), "mordecai.yml\t-f\tjob=delivery-merge\n");
  assert.equal(run("run-filter", "mordecai.yml"), "mordecai delivery-merge\n");
});

function wake(caller?: string) {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  const log = join(dir, "argv.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$1" in run) echo 0;; esac\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const env = cleanEnv({
    PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r",
    GITHUB_STEP_SUMMARY: "/dev/null", FACTORY_REF: "main",
  });
  if (caller) env.FACTORY_CALLER_WORKFLOW = caller;
  const result = spawnSync("bash", ["scripts/factory/wake.sh"], { cwd: root, encoding: "utf8", env });
  return { result, argv: readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("run list") || l.startsWith("workflow run")) };
}

test("wake.sh native mode is unchanged", () => {
  const { argv } = wake();
  assert.ok(argv.includes("run list --repo o/r --workflow factory-reviewer.yml --limit 30 --json status --jq [.[] | select(.status == \"queued\" or .status == \"pending\" or .status == \"waiting\" or .status == \"requested\")] | length"));
  assert.ok(argv.includes("workflow run factory-reviewer.yml --repo o/r --ref main"));
  assert.ok(argv.includes("workflow run factory-merge.yml --repo o/r --ref main -f dry-run=false"));
});

test("wake.sh caller mode lists and dispatches the caller", () => {
  const { argv } = wake("mordecai.yml");
  assert.ok(argv.some((l) => l.startsWith("run list --repo o/r --workflow mordecai.yml --limit 100 --json status,displayTitle")));
  assert.ok(argv.includes("workflow run mordecai.yml --repo o/r --ref main -f job=pull-request-review"));
  assert.ok(argv.includes("workflow run mordecai.yml --repo o/r --ref main -f job=delivery-merge -f dry-run=false"));
  assert.ok(!argv.some((l) => l.includes("factory-")));
});
