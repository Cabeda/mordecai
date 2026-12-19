import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { failureFingerprint, technicalBlockNotice } from "../scripts/factory/block-report.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const blockedAt = "2026-01-03T10:00:00Z";
const ready = ["ready-for-agent", "factory:blocked"];
const publisher = "mordecai-factory[bot]";
const pin = "a".repeat(40);
const problem = "Delivery failed.";
const fingerprint = failureFingerprint(problem);
const report = technicalBlockNotice("owner", problem, pin);
const comment = (body: string, login = publisher, created_at = blockedAt) => ({ body, created_at, user: { login } });

function sweep(t: { after: (fn: () => void) => void }, options: {
  labels?: string[];
  comments?: ReturnType<typeof comment>[];
  args?: string[];
  revision?: string;
  isPr?: boolean;
  readyLabel?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factory-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  const fixture = {
    issue: [{ number: 59, state: "open", labels: (options.labels ?? ready).map(name => ({ name })),
      ...(options.isPr ? { pull_request: {} } : {}) }],
    events: [{ id: 77, event: "labeled", label: { name: "factory:blocked" }, created_at: blockedAt }],
    comments: (options.comments ?? [comment(report), comment("<!-- factory:decision:77 -->\nAlready reported")])
      .map((item, index) => ({ ...item, id: index + 1 })),
  };
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const fixture = ${JSON.stringify(fixture)};
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_GH_CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args[1] !== "--method") {
  const endpoint = args[1];
  const key = endpoint.includes("/comments?") ? "comments" : endpoint.includes("/events?") ? "events" : "issue";
  console.log(JSON.stringify([fixture[key]]));
}
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, ["scripts/factory/decisions.ts", ...(options.args ?? [])], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_GH_CALLS: log, GITHUB_OUTPUT: "",
      GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner", FACTORY_DECISION_TARGET: "59", FACTORY_RUNTIME_SHA: options.revision ?? pin,
      FACTORY_READY_LABEL: options.readyLabel ?? "" },
  });
  assert.equal(result.status, 0, result.stderr);
  return { output: result.stdout.trim(), calls: readFileSync(log, "utf8") };
}

test("an already-reported technical issue is picked and retried through the durable wake", t => {
  assert.equal(sweep(t, { args: ["--pick"] }).output, "targets=[59]");
  const retry = sweep(t);
  assert.equal(retry.output, "resumed=true");
  const pending = retry.calls.indexOf('"--add-label","factory:resume-pending"');
  const recorded = retry.calls.indexOf("factory:technical-retry:77:");
  const removed = retry.calls.indexOf("labels/factory%3Ablocked");
  assert.ok(pending >= 0 && recorded > pending && removed > recorded, retry.calls);

  const marker = `<!-- factory:technical-retry:77:${pin}:${fingerprint} -->`;
  assert.equal(sweep(t, { labels: ["ready-for-agent", "factory:resume-pending"], args: ["--pending"],
    comments: [comment(report), comment(marker, publisher, "2026-01-03T10:01:00Z")] }).output, "resumed=true");
});

test("decision, human, and PR holds stay in their existing workflows", t => {
  const notified = comment("<!-- factory:decision:77 -->\nAlready reported");
  for (const options of [
    { comments: [comment("<!-- factory:block:decision -->\nOwner choice"), notified] },
    { labels: [...ready, "needs-human"] },
    { labels: ["factory:blocked"] },
    { isPr: true },
  ]) assert.equal(sweep(t, { ...options, args: ["--pick"] }).output, "targets=[]");
});

test("repair retries the same failure only after a pin change or owner renewal", t => {
  const earlierRetry = comment(`<!-- factory:technical-retry:76:${pin}:${fingerprint} -->`);
  const comments = [earlierRetry, comment(report)];
  const same = sweep(t, { comments });
  assert.equal(same.output, "resumed=false");
  assert.doesNotMatch(same.calls, /labels\/factory%3Ablocked/);
  const updated = sweep(t, { comments, revision: "c".repeat(40) });
  assert.equal(updated.output, "resumed=true");
  assert.match(updated.calls, /labels\/factory%3Ablocked/);
});

test("a forged retry marker does not suppress recovery", t => {
  const forged = comment(`<!-- factory:technical-retry:76:${pin}:${fingerprint} -->`, "outside-contributor");
  assert.equal(sweep(t, { comments: [forged, comment(report)] }).output, "resumed=true");
});

test("an exhausted issue gets one new attempt window for a known changed pin", t => {
  const attempts = Array.from({ length: 10 }, (_, index) =>
    comment(`<!-- factory:issue-attempt:59:${1000 + index}:1 -->`, "github-actions[bot]"));
  const comments = [...attempts, comment(report)];
  const same = sweep(t, { comments });
  assert.equal(same.output, "resumed=false");
  assert.doesNotMatch(same.calls, /labels\/factory%3Ablocked/);
  const updated = sweep(t, { comments, revision: "c".repeat(40) });
  assert.equal(updated.output, "resumed=true");
  assert.match(updated.calls, /factory:budget-build:/);
});

test("uses a consumer's configured ready label", t => {
  assert.equal(sweep(t, { labels: ["approved-work", "factory:blocked"], readyLabel: "approved-work" }).output, "resumed=true");
});

test("a preserved-work repeat with a new delivery suffix still escalates", t => {
  const preserved = (runId: number) =>
    `**Blocked.** No Change was opened, but the work is preserved on \`factory/59-x-delivery-${runId}\`.`;
  const earlier = comment(`<!-- factory:technical-retry:76:${pin}:${failureFingerprint(preserved(111))} -->`);
  const retry = sweep(t, { comments: [earlier, comment(technicalBlockNotice("owner", preserved(222), pin))] });
  assert.equal(retry.output, "resumed=false");
  assert.doesNotMatch(retry.calls, /labels\/factory%3Ablocked/);
  assert.match(retry.calls, /same failure recurred/);
});

test("a repeat after the new pin's renewal still escalates", t => {
  const renewed = "c".repeat(40);
  const recovery = `<!-- factory:technical-retry:76:${renewed}:${fingerprint} -->\n<!-- factory:budget-build:${renewed} -->`;
  const comments = [
    comment(recovery),
    comment("<!-- factory:issue-attempt:59:2000:1 -->", "github-actions[bot]"),
    comment(technicalBlockNotice("owner", problem, renewed)),
  ];
  const retry = sweep(t, { comments, revision: renewed });
  assert.equal(retry.output, "resumed=false");
  assert.doesNotMatch(retry.calls, /labels\/factory%3Ablocked/);
  assert.match(retry.calls, /same failure recurred/);
});
