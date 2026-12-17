import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { REQUIRED_CHECKS } from "../scripts/factory/automerge-eligibility.ts";
import { signedMessage } from "../scripts/factory/verdict-ledger.ts";

const key = "test-signing-key";

function execute(context: TestContext, candidates: Array<{ behind: number; pending?: boolean }>,
  options: { dryRun?: boolean; reject?: string } = {}) {
  const temp = mkdtempSync(join(tmpdir(), "factory-merge-run-"));
  context.after(() => rmSync(temp, { recursive: true, force: true }));
  const config = readFileSync(new URL("../factory.yaml", import.meta.url), "utf8")
    .replace("mergeTwoWayDoors: false", "mergeTwoWayDoors: true");
  writeFileSync(join(temp, "factory.yaml"), config);
  const rows = candidates.map(({ behind, pending }, i) => {
    const number = i + 1;
    const head = number.toString(16).repeat(40);
    const signature = createHmac("sha256", key).update(signedMessage(head, "approve")).digest("hex");
    return {
      behind,
      pr: {
        number, author: { login: "mordecai-factory[bot]" }, baseRefName: "main",
        headRefName: `factory/${number}-work`, headRefOid: head,
        isDraft: false, mergeable: "MERGEABLE", labels: [],
      },
      detail: {
        files: [{ path: "src/feature.ts" }], reviews: [],
        comments: [{
          author: { login: "mordecai-factory[bot]" }, createdAt: "2026-12-17T00:00:00Z",
          body: `<!-- factory:verdict:approve -->\n<!-- factory:reviewed:${head}:${signature} -->`,
        }],
        statusCheckRollup: [...REQUIRED_CHECKS, "Factory Review"].map(name => ({
          name, conclusion: pending && name === "CI" ? null : "SUCCESS",
        })),
      },
    };
  });
  const calls = join(temp, "writes");
  writeFileSync(calls, "");
  writeFileSync(join(temp, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const rows = ${JSON.stringify(rows)};
const args = process.argv.slice(2);
if (args[1] === "list") console.log(JSON.stringify(rows.map(row => row.pr)));
else if (args[1] === "view") console.log(JSON.stringify(rows[Number(args[2]) - 1].detail));
else if (args[0] === "api" && args[1].includes("/compare/")) {
  console.log(rows[Number(args[1].match(/factory\\/(\\d+)-work/)[1]) - 1].behind);
} else {
  const number = args[1] === "merge" ? args[2] : args[3].match(/pulls\\/(\\d+)/)[1];
  const head = rows[Number(number) - 1].pr.headRefOid;
  if (args[1] === "merge" && args[args.indexOf("--match-head-commit") + 1] !== head) {
    throw new Error("Missing expected merge head");
  }
  if (args[1] !== "merge" && !args.includes("expected_head_sha=" + head)) {
    throw new Error("Missing expected update head");
  }
  const operation = (args[1] === "merge" ? "merge" : "update") + " " + number;
  fs.appendFileSync(${JSON.stringify(calls)}, operation + "\\n");
  if (operation === ${JSON.stringify(options.reject ?? "")}) process.exitCode = 1;
}
`, { mode: 0o755 });
  const command = fileURLToPath(new URL("../scripts/factory/factory-merge-run.ts", import.meta.url));
  const result = spawnSync(process.execPath, [command], {
    cwd: temp, encoding: "utf8",
    env: { ...process.env, PATH: `${temp}:${process.env.PATH}`, FACTORY_CONFIG: join(temp, "factory.yaml"),
      GITHUB_REPOSITORY: "test/repo", FACTORY_APP_KEY: key, FACTORY_PAUSED: "false",
      DRY_RUN: String(options.dryRun ?? false) },
  });
  assert.equal(result.status, 0, result.stderr);
  return { output: result.stdout, writes: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
}

test("a mergeable change goes first even if a stale one appears earlier", (context) => {
  const candidates = [{ behind: 1 }, { behind: 0 }, { behind: 1 }];
  assert.deepEqual(execute(context, candidates).writes, ["merge 2"]);
  const dry = execute(context, candidates, { dryRun: true });
  assert.deepEqual(dry.writes, []);
  assert.match(dry.output, /would merge #2/);
  assert.doesNotMatch(dry.output, /would update/);
});

test("refreshes one stale candidate and falls through a rejected request", (context) => {
  const candidates = [{ behind: 1 }, { behind: 2 }, { behind: 1 }];
  assert.deepEqual(execute(context, candidates).writes, ["update 1"]);
  assert.deepEqual(execute(context, candidates, { reject: "update 1" }).writes, ["update 1", "update 2"]);
  const dry = execute(context, candidates, { dryRun: true });
  assert.deepEqual(dry.writes, []);
  assert.deepEqual(dry.output.match(/would update #\d+/g), ["would update #1"]);
});

test("waits for checks already running on current main", (context) => {
  const run = execute(context, [{ behind: 1 }, { behind: 0, pending: true }]);
  assert.deepEqual(run.writes, []);
  assert.match(run.output, /Deferred stale branch updates/);
});

test("a rejected merge still allows the next eligible change to land", (context) => {
  assert.deepEqual(execute(context, [{ behind: 0 }, { behind: 1 }, { behind: 0 }], { reject: "merge 1" }).writes,
    ["merge 1", "merge 3"]);
});
