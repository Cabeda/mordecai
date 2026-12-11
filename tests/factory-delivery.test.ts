import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectHandoff, issueBranch } from "../scripts/factory/trusted-handoff.ts";

test("the real delivery command resumes after a partial publication without duplicating a PR", (context) => {
  const temp = mkdtempSync(join(tmpdir(), "mordecai-delivery-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const bare = join(temp, "origin.git");
  const candidate = join(temp, "candidate");
  const trusted = join(temp, "trusted");
  const bin = join(temp, "bin");
  const handoff = join(temp, "handoff");
  const state = join(temp, "state.json");
  mkdirSync(bin);
  mkdirSync(handoff);
  const github = join(bin, "gh");
  copyFileSync(new URL("./fixtures/factory-gh.mjs", import.meta.url), github);
  chmodSync(github, 0o755);
  writeFileSync(state, '{"failLabelOnce": true}');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(temp, "init", "--bare", "--initial-branch=main", bare);
  git(temp, "clone", bare, candidate);
  git(candidate, "config", "user.name", "Factory fixture");
  git(candidate, "config", "user.email", "fixture@example.invalid");
  git(candidate, "config", "commit.gpgsign", "false");
  writeFileSync(join(candidate, "README.md"), "# Fixture\n");
  git(candidate, "add", "README.md");
  git(candidate, "commit", "-m", "Init");
  const base = git(candidate, "rev-parse", "HEAD");
  git(candidate, "push", "origin", "main");
  git(temp, "clone", bare, trusted);
  const branch = issueBranch("21");
  git(candidate, "switch", "-c", branch);
  writeFileSync(join(candidate, "README.md"), "# Updated fixture\n");
  git(candidate, "commit", "-am", "Implement fixture");
  const head = git(candidate, "rev-parse", "HEAD");
  git(candidate, "bundle", "create", join(handoff, "change.bundle"), `${base}..${branch}`);
  for (const [file, value] of Object.entries({
    status: "review", branch, title: "Test change", "pr-body.md": "Closes #21",
    "comment.md": "Deterministic fixture",
  })) writeFileSync(join(handoff, file), value);
  assert.equal(inspectHandoff(handoff, trusted, "21", base), head);

  const runtime = fileURLToPath(new URL("../scripts/factory/deliver.ts", import.meta.url));
  const deploy = () => spawnSync(process.execPath, [runtime], {
    cwd: trusted, encoding: "utf8", env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, FACTORY_FIXTURE_STATE: state,
      GITHUB_REPOSITORY: "fixture/factory", ISSUE: "21", HANDOFF_DIR: handoff,
      GH_TOKEN: "", GITHUB_TOKEN: "",
    },
  });
  const first = deploy();
  assert.equal(first.status, 1, first.stderr);
  assert.equal(git(bare, "rev-parse", `refs/heads/${branch}`), head);
  const replacement = deploy();
  assert.equal(replacement.status, 0, replacement.stderr);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), {
    failLabelOnce: false,
    pull: { number: 33, url: "https://github.invalid/fixture/factory/pull/33" },
    reviewable: true,
  });
});

test("delivery with no handoff evidence leaves the issue ready instead of blocking it", (context) => {
  // Convocados 2026-12-11: the factory job was skipped, no artifact was
  // uploaded, and delivery still labelled eight ready issues factory:blocked.
  const temp = mkdtempSync(join(tmpdir(), "mordecai-delivery-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, "bin");
  const handoff = join(temp, "handoff");
  const calls = join(temp, "calls.log");
  mkdirSync(bin);
  mkdirSync(handoff);
  const gh = join(bin, "gh");
  writeFileSync(gh, '#!/usr/bin/env node\nimport { appendFileSync } from "node:fs";\nappendFileSync(process.env.GH_CALLS, process.argv.slice(2).join(" ") + "\\n");\n');
  chmodSync(gh, 0o755);
  const runtime = fileURLToPath(new URL("../scripts/factory/deliver.ts", import.meta.url));
  const result = spawnSync(process.execPath, [runtime], {
    cwd: temp, encoding: "utf8", env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_CALLS: calls,
      GITHUB_REPOSITORY: "fixture/factory", ISSUE: "21", HANDOFF_DIR: handoff,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(calls) ? readFileSync(calls, "utf8") : "", "");
});

test("the standard issue entry point serializes attempts through publication", () => {
  const workflow = readFileSync(new URL("../.github/workflows/factory-issue.yml", import.meta.url), "utf8");
  // One run per Issue: different Issues may work at once, so the global
  // concurrentChanges cap (not a single workflow group) is the limit.
  assert.match(workflow, /^concurrency:\n[\s\S]*?factory-issue-[\s\S]*?github\.event\.issue\.number \|\| inputs\.issue[\s\S]*?queue: max\n/m);
  // Admit decide+claim is serialised across issues (job-level group), or two
  // admits for different issues can both pass the cap/lane snapshot.
  assert.match(workflow, /concurrency:\n      group: factory-admit\n      cancel-in-progress: false\n      queue: max/);
  // Admission reads the configured cap; a hardcoded --max 1 made it decorative.
  assert.doesNotMatch(workflow, /admission\.ts --issue "\$ISSUE" --max 1/);
  assert.match(workflow, /run: \$\{\{ steps\.reserve\.outputs\.run \}\}/);
  assert.match(workflow, /deliver:\n    needs: \[admit, factory, validate\]/);
});
