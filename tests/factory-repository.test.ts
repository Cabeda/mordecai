import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalGitlabProject, canonicalRepository, requireRepository } from "../scripts/factory/repository.mjs";
import { DEFAULT_GITLAB_PROJECT, DEFAULT_REPOSITORY } from "../scripts/factory/sync/generate.mjs";
import { GITLAB_SLUG, SLUG } from "./fixtures/slug.ts";

const ROOT = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

test("package.json names the canonical repository once, and the runtime reads it from there", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.repository.type, "git");
  assert.equal(manifest.repository.url, `https://github.com/${SLUG}.git`);
  assert.equal(canonicalRepository(), SLUG);
  assert.equal(canonicalGitlabProject(), SLUG.toLowerCase());
  assert.equal(DEFAULT_REPOSITORY, SLUG);
  assert.equal(DEFAULT_GITLAB_PROJECT, GITLAB_SLUG);
});

test("the helper refuses a package.json without a GitHub repository url", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-repository-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "package.json");
  for (const manifest of [{}, { repository: "owner/name" }, { repository: { url: "https://example.com/a/b.git" } }]) {
    writeFileSync(file, JSON.stringify(manifest));
    assert.throws(() => canonicalRepository(file), /repository\.url must be https:\/\/github\.com\/<owner>\/<name>\.git/);
  }
  writeFileSync(file, JSON.stringify({ repository: { url: "https://github.com/some-owner/some.name.git" } }));
  assert.equal(canonicalRepository(file), "some-owner/some.name");
  writeFileSync(file, JSON.stringify({ repository: "https://github.com/some-owner/name" }));
  assert.equal(canonicalRepository(file), "some-owner/name");
});

test("a job that needs the repository fails clearly when GitHub did not provide it", () => {
  assert.equal(requireRepository({ GITHUB_REPOSITORY: "example/app" }), "example/app");
  for (const env of [{}, { GITHUB_REPOSITORY: "" }, { GITHUB_REPOSITORY: "no-slash" }, { GITHUB_REPOSITORY: "a/b/c" }]) {
    assert.throws(() => requireRepository(env), /GITHUB_REPOSITORY is required \(owner\/name\)/);
  }
});

test("the scripts name no consumer repository: GITHUB_REPOSITORY has no fallback", () => {
  const offenders: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (/\.(mjs|ts|sh)$/.test(entry.name) && /GITHUB_REPOSITORY\s*(\?\?|\|\|)\s*["'][A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+["']/.test(read(path))) offenders.push(path);
    }
  };
  walk("scripts");
  assert.deepEqual(offenders, []);
});

test("every literal the platform forces matches package.json", () => {
  // GitHub requires a literal in a workflow `uses:` line and in an action's default; GitLab in a component default.
  const action = read(".github/actions/factory-runtime/action.yml");
  assert.match(action, /repository: \$\{\{ inputs\.repository \|\| '([^']+)' \}\}/);
  assert.equal(action.match(/repository: \$\{\{ inputs\.repository \|\| '([^']+)' \}\}/)![1], SLUG);
  assert.match(action, /repository:\n\s+description: "[^"]*"\n\s+required: false\n\s+default: ""/, "the input itself has no default of its own");

  const live = read(".github/workflows/evals-live.yml");
  assert.match(live, new RegExp(`github\\.repository == '${escape(SLUG)}'`));

  let uses = 0;
  for (const name of readdirSync(join(ROOT, ".github/workflows"))) {
    for (const line of read(`.github/workflows/${name}`).split("\n")) {
      const match = /uses:\s*([^\s/]+\/[^\s/]+)\/\.github\/actions\//.exec(line);
      if (!match) continue;
      uses += 1;
      assert.equal(match[1], SLUG, `${name}: ${line.trim()}`);
    }
  }
  assert.ok(uses > 0);

  for (const template of ["pull-request-review", "daily-review"]) {
    assert.match(read(`templates/${template}/template.yml`), new RegExp(`default: https://github\\.com/${escape(SLUG)}\\.git`), template);
  }
});

test("no workflow carries a repository fallback of its own", () => {
  for (const name of readdirSync(join(ROOT, ".github/workflows"))) {
    const text = read(`.github/workflows/${name}`);
    assert.doesNotMatch(text, /runtime-repository\s*\|\|\s*'[^']*\/[^']*'/, name);
  }
});
