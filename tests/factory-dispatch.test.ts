import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

/** Runs wake.sh against a recording gh; `script` is the wake.sh to run (default: the real one). The scratch directory is always removed. */
function wake(caller?: string, script = "scripts/factory/wake.sh", prepare?: (dir: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const log = join(dir, "argv.log");
    writeFileSync(log, "");
    writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$1" in run) echo 0;; esac\n`);
    chmodSync(join(dir, "gh"), 0o755);
    const env = cleanEnv({
      PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r",
      GITHUB_STEP_SUMMARY: "/dev/null", FACTORY_REF: "main",
    });
    if (caller) env.FACTORY_CALLER_WORKFLOW = caller;
    const result = spawnSync("bash", [prepare ? prepare(dir) : script], { cwd: root, encoding: "utf8", env });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { result, calls, argv: calls.filter((l) => l.startsWith("run list") || l.startsWith("workflow run")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("the CLI answers when reached through a symlink, as a consumer reaches the runtime", (context) => {
  // .factory-runtime is a link to the runtime checkout; node reports the real path for the module and the link for argv[1].
  const dir = mkdtempSync(join(tmpdir(), "dispatch-link-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(root, join(dir, ".factory-runtime"));
  const run = (mode: string, caller?: string) => spawnSync("node", [join(dir, ".factory-runtime/scripts/factory/dispatch.mjs"), mode, "factory-merge.yml"], {
    cwd: dir, encoding: "utf8", env: cleanEnv({ FACTORY_CALLER_WORKFLOW: caller ?? "" }),
  });
  assert.deepEqual([run("target").status, run("target").stdout], [0, "factory-merge.yml\n"]);
  assert.equal(run("target", "mordecai.yml").stdout, "mordecai.yml\t-f\tjob=delivery-merge\n");
  assert.equal(run("run-filter", "mordecai.yml").stdout, "mordecai delivery-merge\n");
  // A bad invocation is still reported, not silently ignored.
  const bad = spawnSync("node", [join(dir, ".factory-runtime/scripts/factory/dispatch.mjs"), "target"], { cwd: dir, encoding: "utf8", env: cleanEnv() });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /usage: dispatch\.mjs/);
});

test("wake.sh run through a symlinked checkout still resolves its targets", (context) => {
  // The same bug seen from the shell: `here` keeps the link, so dispatch.mjs ran as a link and printed nothing.
  const dir = mkdtempSync(join(tmpdir(), "wake-link-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(root, join(dir, "runtime"));
  const { argv } = wake(undefined, join(dir, "runtime/scripts/factory/wake.sh"));
  assert.ok(argv.includes("workflow run factory-reviewer.yml --repo o/r --ref main"), argv.join("\n"));
});

test("wake.sh treats an empty dispatch target as a hard error before it calls gh", () => {
  const { result, calls } = wake(undefined, undefined, (dir) => {
    // A copy whose dispatch.mjs answers nothing, as the symlink bug made the real one do.
    copyFileSync(join(root, "scripts/factory/wake.sh"), join(dir, "wake.sh"));
    writeFileSync(join(dir, "dispatch.mjs"), "// prints nothing, exits 0\n");
    return join(dir, "wake.sh");
  });
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /no dispatch target for factory-/);
  assert.deepEqual(calls, [], "no gh call of any kind");
});

test("wake.sh exits 1 before any gh call when factory-merge.yml, the last workflow it dispatches, has no target", () => {
  // dispatch.mjs answers for every workflow but one; each way of failing to answer is refused.
  for (const [how, body] of [
    ["exits 1", "process.exit(1);"],
    ["prints nothing", "process.exit(0);"],
  ] as const) {
    const { result, calls } = wake(undefined, undefined, (dir) => {
      copyFileSync(join(root, "scripts/factory/wake.sh"), join(dir, "wake.sh"));
      writeFileSync(join(dir, "dispatch.mjs"), [
        'const [mode, file] = process.argv.slice(2);',
        `if (file === "factory-merge.yml") { ${body} }`,
        'console.log(mode === "target" ? file : "");',
      ].join("\n"));
      return join(dir, "wake.sh");
    });
    assert.equal(result.status, 1, `${how}: ${result.stdout}${result.stderr}`);
    assert.deepEqual(calls, [], `${how}: no gh call of any kind`);
    if (how === "prints nothing") assert.match(result.stderr, /no dispatch target for factory-merge\.yml/);
  }
});
