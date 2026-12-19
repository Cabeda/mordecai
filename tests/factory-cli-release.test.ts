import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { main as explainMain } from "../scripts/factory/cli/explain.mjs";
import { main as syncMain } from "../scripts/factory/sync/cli.mjs";
import { cliRelease, releaseMismatch } from "../scripts/factory/sync/release.mjs";
import { cleanEnv, scrubProcessEnv } from "./fixtures/clean-env.ts";

after(scrubProcessEnv());

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
type Context = { after: (fn: () => void) => void };

function scratch(context: Context): string {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-cli-release-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir: string, ...args: string[]) {
  const result = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", env: cleanEnv() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function checkout(context: Context, tag?: string) {
  const dir = scratch(context);
  git(dir, "init", "--quiet");
  writeFileSync(join(dir, "package.json"), '{"name":"mordecai","version":"2.0.0"}\n');
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "c");
  if (tag) git(dir, "tag", tag);
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

test("cliRelease identifies a tagged checkout, an untagged checkout, and an installed package", (context) => {
  const tagged = checkout(context, "v2.0.0");
  assert.deepEqual(cliRelease(tagged.dir), { tag: "v2.0.0", sha: tagged.sha });
  const untagged = checkout(context);
  assert.deepEqual(cliRelease(untagged.dir), { tag: undefined, sha: untagged.sha });
  const installed = scratch(context);
  writeFileSync(join(installed, "package.json"), '{"version":"2.3.1"}\n');
  assert.deepEqual(cliRelease(installed), { tag: "v2.3.1" });
});

test("an installed CLI inside a consumer repository is not identified by the consumer's tag", (context) => {
  const consumer = checkout(context, "v9.9.9");
  const installed = join(consumer.dir, "node_modules/mordecai");
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "package.json"), '{"version":"2.3.1"}\n');
  assert.deepEqual(cliRelease(installed), { tag: "v2.3.1" });
});

test("releaseMismatch allows the same release, an untagged source CLI, and a released CLI on its own commit", () => {
  assert.equal(releaseMismatch({ tag: "v2.0.0", sha: SHA }, { tag: "v2.0.0", sha: OTHER }), undefined);
  assert.equal(releaseMismatch({ sha: SHA }, { tag: "v1.6.0", sha: OTHER }), undefined);
  assert.equal(releaseMismatch({ tag: "v2.0.0", sha: SHA }, { sha: SHA }), undefined);
  assert.equal(releaseMismatch({ tag: "v2.0.0" }, undefined), undefined);
  const named = releaseMismatch({ tag: "v2.0.0", sha: SHA }, { tag: "v1.6.0", sha: OTHER });
  assert.ok(named);
  assert.match(named, /^Mordecai CLI v2\.0\.0 does not match the pinned runtime v1\.6\.0\./);
  assert.match(named, /npx mordecai@v1\.6\.0/);
  assert.match(named, /mordecai sync --upgrade v2\.0\.0/);
  const untagged = releaseMismatch({ tag: "v2.0.0" }, { sha: OTHER });
  assert.ok(untagged);
  assert.match(untagged, new RegExp(`pinned runtime untagged commit ${OTHER}`));
  assert.match(untagged, new RegExp(`checkout of ${OTHER}`));
});

function readmeConfig(dir: string): void {
  writeFileSync(join(dir, "factory.yaml"), "version: 1\nmodules:\n  review: {}\n");
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
}

const callableFetch = async () => ({ ok: true, status: 200, text: async () => "on:\n  workflow_call:\n" });

test("a released CLI pins its own release by default so the generated workflow matches its defaults", async (context) => {
  const dir = scratch(context);
  const err: string[] = [];
  readmeConfig(dir);
  const code = await syncMain(["--forge", "github"], {
    cwd: dir, env: {}, cliRelease: { tag: "v2.0.0", sha: SHA }, fetch: callableFetch,
    stdout: () => {}, stderr: (text: string) => err.push(text),
  } as any);
  assert.equal(code, 0, err.join(""));
  assert.equal(err.join(""), "pinning v2.0.0 (the release of this CLI)\n");
  assert.match(readFileSync(join(dir, ".github/workflows/mordecai.yml"), "utf8"), new RegExp(`@${SHA} # v2\\.0\\.0`));
});

test("sync refuses to generate for a pin from another release until the CLI or pin is updated", async (context) => {
  const dir = scratch(context);
  const err: string[] = [];
  readmeConfig(dir);
  const options = {
    cwd: dir, env: {}, verifiedPin: { sha: SHA, tag: "v1.6.0" },
    stdout: () => {}, stderr: (text: string) => err.push(text),
  };
  const code = await syncMain(["--forge", "github"], {
    ...options, cliRelease: { tag: "v2.0.0", sha: OTHER },
  } as any);
  assert.equal(code, 2);
  assert.match(err.join(""), /^mordecai sync: Mordecai CLI v2\.0\.0 does not match the pinned runtime v1\.6\.0\./);
  assert.equal(existsSync(join(dir, ".github/workflows/mordecai.yml")), false);

  const okErr: string[] = [];
  const ok = await syncMain(["--forge", "github"], {
    ...options, stderr: (text: string) => okErr.push(text), cliRelease: { tag: "v1.6.0", sha: SHA },
  } as any);
  assert.equal(ok, 0, okErr.join(""));
  assert.match(readFileSync(join(dir, ".github/workflows/mordecai.yml"), "utf8"), /# v1\.6\.0/);
});

test("explain refuses to describe a repository pinned to another release, and names the matching CLI", async (context) => {
  const dir = scratch(context);
  readmeConfig(dir);
  assert.equal(await syncMain(["--forge", "github"], {
    cwd: dir, env: {}, cliRelease: { tag: "v1.6.0", sha: SHA }, verifiedPin: { sha: SHA, tag: "v1.6.0" },
    stdout: () => {}, stderr: () => {},
  } as any), 0);

  const out: string[] = [];
  const err: string[] = [];
  const mismatch = await explainMain([], {
    cwd: dir, cliRelease: { tag: "v2.0.0", sha: OTHER },
    stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text),
  });
  assert.equal(mismatch, 2);
  assert.equal(out.join(""), "");
  assert.match(err.join(""), /^Mordecai CLI v2\.0\.0 does not match the pinned runtime v1\.6\.0\./);
  assert.match(err.join(""), /npx mordecai@v1\.6\.0/);

  const okOut: string[] = [];
  const okErr: string[] = [];
  const match = await explainMain([], {
    cwd: dir, cliRelease: { tag: "v1.6.0", sha: SHA },
    stdout: (text: string) => okOut.push(text), stderr: (text: string) => okErr.push(text),
  });
  assert.equal(match, 0, okErr.join(""));
  assert.match(okOut.join(""), /^Mordecai CLI v1\.6\.0 · factory\.yaml v1\n/);
});

test("the publishable CLI package carries its code, not the forge workflows", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.ok(manifest.files.includes("bin") && manifest.files.includes("scripts"));
  assert.equal(manifest.files.some((entry: string) => entry.startsWith(".github")), false);
  assert.equal(realpathSync(join(ROOT, "scripts/factory/sync/cli.mjs")).startsWith(realpathSync(ROOT)), true);
});
