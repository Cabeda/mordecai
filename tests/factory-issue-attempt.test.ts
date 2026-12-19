import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));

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
