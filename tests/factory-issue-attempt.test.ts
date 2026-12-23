import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { issueAttemptsUsed, issueBudget } from "../scripts/factory/issue-attempt.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

test("only a trusted settlement of the exact attempt frees issue and daily capacity", () => {
  const user = { login: "github-actions[bot]" };
  const reserved = { id: 1, body: "<!-- factory:issue-attempt:59:77:2 -->", user };
  const settled = { id: 2, body: "<!-- factory:issue-attempt-released:59:77:2 -->", user };
  const foreign = { ...settled, user: { login: "someone" } };
  const anotherAttempt = { ...settled, body: "<!-- factory:issue-attempt-released:59:77:1 -->" };
  const next = "<!-- factory:issue-attempt:59:88:1 -->";
  const limits = { attemptsPerTask: 1, issuesPerDay: 1 };
  for (const note of [foreign, anotherAttempt]) {
    const history = [reserved, note];
    assert.equal(issueAttemptsUsed("59", history, 0), 1);
    assert.equal(issueBudget("59", next, "owner", limits, history, history), "Issue attempt budget exhausted");
  }
  const history = [reserved, settled];
  assert.equal(issueAttemptsUsed("59", history, 0), 0);
  assert.equal(issueBudget("59", next, "owner", limits, history, history), null);
  assert.equal(issueBudget("59", reserved.body, "owner", limits, history, history), "Attempt already reserved");
});

test("the terminal job's ledger operation is fenced and idempotent", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-attempt-settle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const history = join(dir, "history");
  const reserve = "<!-- factory:issue-attempt:59:77:2 -->";
  const release = "<!-- factory:issue-attempt-released:59:77:2 -->";
  writeFileSync(history, JSON.stringify([{ id: 1, body: reserve, user: { login: "github-actions[bot]" } }]));
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const comments = JSON.parse(fs.readFileSync(process.env.HISTORY, "utf8"));
if (args.includes("--method")) {
  const body = args.at(-1).slice("body=".length);
  comments.push({ id: comments.length + 1, body, user: { login: "github-actions[bot]" } });
  fs.writeFileSync(process.env.HISTORY, JSON.stringify(comments));
} else process.stdout.write(JSON.stringify([comments]));
`, { mode: 0o700 });
  const settle = (runId: string, attempt: string) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e",
      'import { settleUnusedAttempt } from "./scripts/factory/issue-attempt.ts"; settleUnusedAttempt()'], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HISTORY: history, GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_REPOSITORY: "owner/repo", ISSUE: "59", GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(history, "utf8")).map((comment: { body: string }) => comment.body);
  };
  assert.deepEqual(settle("88", "2"), [reserve]);
  assert.deepEqual(settle("77", "1"), [reserve]);
  assert.deepEqual(settle("77", "2"), [reserve, release]);
  assert.deepEqual(settle("77", "2"), [reserve, release]);
});

test("reserve CLI reads comment payloads larger than Node's default 1 MiB buffer", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-attempt-large-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  const output = join(dir, "output");
  // >1 MiB of whole-repository comments since midnight: the live repo hit
  // ENOBUFS at Node's default maxBuffer before this bound was set.
  const filler = Array.from({ length: 6000 }, (_, index) => ({
    id: index + 1, body: `${"x".repeat(200)}-${index}`, user: { login: "someone" },
  }));
  writeFileSync(log, "");
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
const endpoint = args.find(arg => arg.startsWith("repos/")) ?? "";
if (args.includes("--method")) process.exit(0);
if (endpoint.includes("/issues/59/comments?")) process.stdout.write(JSON.stringify([[]]));
else if (endpoint.includes("/issues/comments?")) process.stdout.write(${JSON.stringify(JSON.stringify([filler]))});
else process.exit(1);
`, { mode: 0o700 });
  const result = spawnSync(process.execPath, ["scripts/factory/issue-attempt.ts"], {
    cwd: root, encoding: "utf8",
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: log, GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "owner/repo", ISSUE: "59", GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "2",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, "utf8"), "run=true\n");
  assert.ok(JSON.stringify([filler]).length > 1024 * 1024);
});
