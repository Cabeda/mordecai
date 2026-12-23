import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

/** Sets variables for one test and restores the process afterwards. */
function withEnv(context: { after: (fn: () => void) => void }, vars: Record<string, string>) {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  context.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const GIT = { GIT_DIR: "/nonexistent/.git", GIT_WORK_TREE: "/nonexistent", GIT_INDEX_FILE: "/nonexistent/index", GIT_AUTHOR_NAME: "Someone Else", GIT_CONFIG_GLOBAL: "/nonexistent/gitconfig" };

test("cleanEnv strips every GIT_* variable, and keeps one only when a test passes it explicitly", (context) => {
  withEnv(context, { ...GIT, FACTORY_X: "1", KEEP_ME: "yes" });
  const env = cleanEnv();
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith("GIT_")), []);
  assert.equal(env.FACTORY_X, undefined);
  assert.equal(env.KEEP_ME, "yes");
  assert.equal(env.PATH, process.env.PATH);

  const explicit = cleanEnv({ GIT_AUTHOR_NAME: "Test", GIT_DIR: undefined });
  assert.equal(explicit.GIT_AUTHOR_NAME, "Test");
  assert.equal(explicit.GIT_DIR, undefined);
  assert.equal(Object.keys(explicit).filter((key) => key.startsWith("GIT_")).length, 1);
});

test("a child git started with cleanEnv ignores a hostile GIT_DIR in the test process", (context) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mordecai-clean-env-")));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  withEnv(context, GIT);
  assert.equal(spawnSync("git", ["init", "--quiet", dir], { env: cleanEnv(), encoding: "utf8" }).status, 0);
  const top = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { env: cleanEnv(), encoding: "utf8" });
  assert.equal(top.status, 0, top.stderr);
  assert.equal(top.stdout.trim(), dir);
  // The inherited environment is what cleanEnv protects against.
  assert.notEqual(spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).status, 0);
});

test("scrubProcessEnv removes GIT_* from this process and puts it back", (context) => {
  withEnv(context, GIT);
  const restore = scrubProcessEnv();
  assert.deepEqual(Object.keys(process.env).filter((key) => key.startsWith("GIT_")), []);
  restore();
  assert.equal(process.env.GIT_DIR, GIT.GIT_DIR);
});

test("cleanEnv drops NODE_OPTIONS (an outer preload must not load into a test's child), and keeps one a test passes explicitly", (context) => {
  withEnv(context, { NODE_OPTIONS: "--require /nonexistent/outer-preload.cjs" });
  assert.equal(cleanEnv().NODE_OPTIONS, undefined);
  assert.equal(cleanEnv({ NODE_OPTIONS: "--require /probe.cjs" }).NODE_OPTIONS, "--require /probe.cjs", "exactly what the test passed, never the inherited value appended");
  // A child started with cleanEnv does not load the outer preload; one started with the inherited environment would fail to.
  const script = "console.log('child ran')";
  const clean = spawnSync(process.execPath, ["-e", script], { env: cleanEnv(), encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stderr);
  assert.notEqual(spawnSync(process.execPath, ["-e", script], { encoding: "utf8" }).status, 0, "the inherited NODE_OPTIONS is what cleanEnv protects against");
  const restore = scrubProcessEnv();
  assert.equal(process.env.NODE_OPTIONS, undefined);
  restore();
  assert.equal(process.env.NODE_OPTIONS, "--require /nonexistent/outer-preload.cjs");
});
