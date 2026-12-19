import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
import {
  observeDecision, planDecision,
  type DecisionEffect, type DecisionMode, type PlanContext,
} from "../scripts/factory/decision-plan.ts";
import {
  type GitHubComment, type GitHubIssue, type GitHubIssueEvent,
} from "../scripts/factory/forge/github.ts";
import { fromGitHubSnapshot, type GitHubSnapshot } from "./fixtures/github-snapshot.ts";
import { attemptWindowStart, issueAttemptsUsed, issueBudget, parseAttempt } from "../scripts/factory/issue-attempt.ts";
import { failureFingerprint, technicalBlockNotice } from "../scripts/factory/block-report.ts";
import { signOwnerMergeNotice } from "../scripts/factory/owner-merge.ts";
import { loadConfig, roleLogin } from "../scripts/factory/config.mjs";

const owner = loadConfig(undefined, { FACTORY_OWNER: "owner" }).owner;
const writer = "factory[bot]";
const janitor = roleLogin("janitor");
const repairer = roleLogin("repairer");
const merger = roleLogin("merger");
const t0 = "2026-01-03T10:00:00Z";
const later = "2026-01-03T10:05:00Z";
const old = "2026-01-03T09:00:00Z";

// Fixtures are GitHub REST payloads, as the sweep reads them. Every planner
// call goes through the GitHub adapter's translation, so these tests pin the
// adapter and the forge-neutral planner together. Neutral-model scenarios run
// against the memory forge in factory-forge.test.ts.
const observeGitHub = (raw: GitHubSnapshot, planContext: PlanContext) =>
  observeDecision(fromGitHubSnapshot(raw), planContext);

const context: PlanContext = {
  owner,
  publishers: [owner, "github-actions[bot]", writer, janitor, repairer],
  writers: new Set([owner, "github-actions[bot]", writer, janitor, repairer]),
  recoveryWriter: janitor,
  revision: "a".repeat(40),
  heldLabels: ["factory:blocked", "needs-human"],
  blockedLabel: "factory:blocked",
  pendingLabel: "factory:resume-pending",
  trackedLabels: ["factory:blocked", "needs-human", "factory:resume-pending"],
  readyLabel: "ready-for-agent",
  waitingLabels: ["needs-human", "ready-for-human", "wayfinder:grilling", "factory:blocked"],
  attemptsPerTask: 10,
  repo: "owner/repo",
  appKey: "fixture-key",
  targeted: true,
};

const issue = (labels: string[], overrides: Partial<GitHubIssue> = {}): GitHubIssue => ({
  number: 59, state: "open", labels: labels.map(name => ({ name })), ...overrides,
});
const labeled = (label: string, created_at = t0, id = 501): GitHubIssueEvent =>
  ({ id, event: "labeled", label: { name: label }, created_at });
const unlabeled = (label: string, created_at: string, id = 502): GitHubIssueEvent =>
  ({ id, event: "unlabeled", label: { name: label }, created_at });
const comment = (body: string, login: string, created_at = later, id?: number) =>
  ({ ...(id !== undefined ? { id } : {}), body, user: { login }, created_at });
const parkMarker = (blocker: number, created_at = t0) =>
  comment(`<!-- factory:blocked-by:#${blocker} -->`, writer, created_at, 1);
const defaultBlockNotice = "<!-- factory:block:technical -->\n**Technical recovery required.** Inspect the linked run.";

function plan(raw: GitHubSnapshot, mode: DecisionMode = "write") {
  return planDecision(observeGitHub(raw, context), context, mode);
}

test("a closed blocker resume emits ordered idempotent effects", () => {
  const raw: GitHubSnapshot = {
    issue: issue(["factory:blocked", "needs-human"]),
    events: [labeled("factory:blocked")],
    comments: [parkMarker(44), comment("<!-- factory:unblocked:44 -->\nEarlier cycle.", "github-actions[bot]", old, 2)],
    blocker: { ok: true, issue: { state: "closed", labels: [] } },
  };
  const write = plan(raw, "write");
  assert.equal(write.resumed, true);
  assert.deepEqual(write.effects, [
    { type: "createLabel", label: "factory:resume-pending" },
    { type: "addLabel", label: "factory:resume-pending" },
    { type: "comment", body: "<!-- factory:unblocked:44 -->\nBlocker #44 is closed. Resuming this work with a renewed attempt budget." },
    { type: "removeLabel", label: "factory:blocked" },
    { type: "removeLabel", label: "needs-human" },
  ]);
  const pick = plan(raw, "pick");
  assert.deepEqual(pick.targets, [59]);
  assert.deepEqual(pick.effects, []);
  assert.equal(pick.resumed, false);
});

test("a deleted blocker does not crash and still allows an owner resume", () => {
  const raw: GitHubSnapshot = {
    issue: issue(["factory:blocked"]),
    events: [labeled("factory:blocked")],
    comments: [parkMarker(44), comment("/factory resume", owner)],
    blocker: { ok: false },
  };
  assert.equal(plan({ ...raw, comments: [parkMarker(44)] }, "write").resumed, false);
  const resumed = plan(raw, "write");
  assert.equal(resumed.resumed, true);
  assert.ok(resumed.effects.some(effect => effect.type === "comment" && effect.body.includes("factory:resuming:501")));
  assert.ok(resumed.effects.some(effect => effect.type === "addLabel" && effect.label === "factory:resume-pending"));
  assert.ok(resumed.effects.some(effect => effect.type === "removeLabel" && effect.label === "factory:blocked"));
});

test("decision ack dedupe is writer-filtered and never skips surviving hold removal", () => {
  const strangerAck = comment("<!-- factory:resuming:501 -->\nForged.", "outside-contributor");
  const base: GitHubSnapshot = {
    issue: issue(["needs-human"]),
    events: [labeled("needs-human")],
    comments: [comment("/factory resume", owner), strangerAck],
  };
  const first = plan(base, "write");
  assert.ok(first.effects.some(effect => effect.type === "comment" && effect.body.includes("factory:resuming:501")));
  assert.ok(first.effects.some(effect => effect.type === "removeLabel" && effect.label === "needs-human"));

  const crashAfterAck: GitHubSnapshot = {
    ...base,
    comments: [...base.comments, comment("<!-- factory:resuming:501 -->\nOwner decision received.", janitor)],
  };
  const rerun = plan(crashAfterAck, "write");
  assert.equal(rerun.resumed, true);
  assert.ok(rerun.effects.every(effect => effect.type !== "comment"));
  assert.ok(rerun.effects.some(effect => effect.type === "removeLabel" && effect.label === "needs-human"));
});

test("malformed publisher unblocked acks do not count as resumes", () => {
  const raw: GitHubSnapshot = {
    issue: issue(["factory:resume-pending"]),
    events: [labeled("needs-human")],
    comments: [comment("<!-- factory:unblocked: -->\nMalformed.", "github-actions[bot]")],
  };
  assert.equal(plan(raw, "pending").resumed, false);
});

test("a stale publisher ack does not resume a pending-only Change", () => {
  const raw: GitHubSnapshot = {
    issue: issue(["factory:resume-pending"]),
    events: [labeled("needs-human")],
    comments: [comment("<!-- factory:unblocked:44 -->\nOld.", "github-actions[bot]", old)],
  };
  assert.equal(plan(raw, "pending").resumed, false);
  const write = plan(raw, "write");
  assert.deepEqual(write.effects, [{ type: "removeLabel", label: "factory:resume-pending" }]);
});

test("exhausted notified retry is still picked and reports budget wording", () => {
  const attempts = Array.from({ length: 10 }, (_, index) =>
    comment(`<!-- factory:issue-attempt:59:1:${index + 1} -->`, "github-actions[bot]", later, 100 + index));
  const raw: GitHubSnapshot = {
    issue: issue(["ready-for-agent", "factory:blocked"]),
    events: [labeled("needs-human")],
    comments: [
      comment(defaultBlockNotice, repairer),
      comment("<!-- factory:decision:501 -->\nAlready reported.", "github-actions[bot]"),
      ...attempts,
    ],
  };
  const pick = plan(raw, "pick");
  assert.deepEqual(pick.targets, [59]);
  const write = plan(raw, "write");
  assert.equal(write.resumed, false);
  const escalation = write.effects.find(effect => effect.type === "comment" && effect.body.includes("factory:technical-escalation:501:"));
  assert.ok(escalation && escalation.type === "comment");
  assert.match(escalation.body, /attempt budget is exhausted/);
  assert.match(escalation.body, new RegExp(`factory:technical-escalation:501:${context.revision}`));
});

test("owner-merge recognition only applies when not already notified and requires a PR needs-human hold", () => {
  const notified: GitHubSnapshot = {
    issue: issue(["needs-human"], { pull_request: {} }),
    events: [labeled("needs-human")],
    comments: [
      comment("<!-- factory:decision:501 -->\nAlready reported.", "github-actions[bot]"),
      comment("/factory resume", owner, old, 2),
    ],
    pull: { head: { sha: "a".repeat(40) } },
  };
  const write = plan(notified, "write");
  assert.ok(write.effects.every(effect => effect.type !== "comment"));
  assert.deepEqual(plan(notified, "pick").targets, []);
});

test("a stranger budget-build marker and forged attempt markers are ignored", () => {
  const attempts = Array.from({ length: 10 }, (_, index) => ({
    id: 1 + index,
    body: `<!-- factory:issue-attempt:59:1:${index + 1} -->`,
    user: { login: "github-actions[bot]" },
  }));
  const forgedBudget = {
    id: 20,
    body: `<!-- factory:technical-retry:1:${"a".repeat(40)}:0123456789abcdef -->\n<!-- factory:budget-build:${"b".repeat(40)} -->`,
    user: { login: "outside-contributor" },
  };
  assert.equal(parseAttempt("<!-- factory:issue-attempt:59:1:1 -->", { login: "outside-contributor" }), null);
  assert.equal(issueAttemptsUsed("59", [...attempts, { id: 30, body: "<!-- factory:issue-attempt:59:1:11 -->", user: { login: "outside-contributor" } }], 0), 10);
  assert.equal(attemptWindowStart([...attempts, forgedBudget], owner, janitor), 0);
  assert.equal(issueBudget("59", "<!-- factory:issue-attempt:59:2:1 -->", owner,
    { attemptsPerTask: 10, issuesPerDay: 100 }, [...attempts, forgedBudget], [], janitor), "Issue attempt budget exhausted");

  const budget = { ...forgedBudget, user: { login: janitor } };
  assert.equal(attemptWindowStart([...attempts, budget], owner, janitor), 20);
  assert.equal(issueBudget("59", "<!-- factory:issue-attempt:59:2:1 -->", owner,
    { attemptsPerTask: 10, issuesPerDay: 100 }, [...attempts, budget], [], janitor), null);
});

test("an owner resume starts a new issue-attempt window", () => {
  const history = [
    ...Array.from({ length: 10 }, (_, index) => ({
      id: 1 + index,
      body: `<!-- factory:issue-attempt:59:1:${index + 1} -->`,
      user: { login: "github-actions[bot]" },
    })),
    { id: 11, body: "/factory resume", user: { login: owner } },
  ];
  assert.equal(attemptWindowStart(history, owner, janitor), 11);
  assert.equal(issueAttemptsUsed("59", history, 11), 0);
  assert.equal(issueBudget("59", "<!-- factory:issue-attempt:59:2:1 -->", owner,
    { attemptsPerTask: 10, issuesPerDay: 100 }, history, [], janitor), null);
});

test("open blocker escalation reports waiting/missing-ready reasons and dedupes", () => {
  const base: GitHubSnapshot = {
    issue: issue(["factory:blocked"]),
    events: [labeled("factory:blocked", "2026-01-03T09:00:00Z")],
    comments: [parkMarker(44, "2026-01-03T09:59:58Z")],
    blocker: { ok: true, issue: { state: "open", labels: [{ name: "ready-for-human" }] } },
  };
  assert.deepEqual(plan(base, "pick").targets, [59]);
  const write = plan(base, "write");
  assert.equal(write.resumed, false);
  const body = write.effects.find(effect => effect.type === "comment")?.body ?? "";
  assert.match(body, /factory:blocker-waiting:44:[a-f0-9]{16}/);
  assert.match(body, /now carries `ready-for-human`/);
  assert.ok(write.effects.some(effect => effect.type === "addLabel" && effect.label === "needs-human"));
  const marker = body.match(/factory:blocker-waiting:44:[a-f0-9]{16}/)![0];
  const again = plan({
    ...base,
    comments: [...base.comments, comment(`<!-- ${marker} -->\nAlready told.`, "github-actions[bot]")],
  }, "write");
  assert.ok(again.effects.every(effect => effect.type !== "comment"));
  assert.ok(again.effects.some(effect => effect.type === "addLabel" && effect.label === "needs-human"));

  const missingReady = plan({ ...base, blocker: { ok: true, issue: { state: "open", labels: [] } } }, "write");
  assert.match(missingReady.effects.find(effect => effect.type === "comment")?.body ?? "", /no longer carries `ready-for-agent`/);
});

test("mode gates for pick, pending and complete", () => {
  const pendingOnly: GitHubSnapshot = {
    issue: issue(["factory:resume-pending"]),
    events: [labeled("needs-human")],
    comments: [comment("<!-- factory:unblocked:44 -->", "github-actions[bot]")],
  };
  assert.equal(plan(pendingOnly, "pending").resumed, true);
  const pendingDecision: GitHubSnapshot = {
    issue: issue(["factory:resume-pending"]),
    events: [labeled("needs-human")],
    comments: [comment("/factory resume", owner)],
  };
  assert.equal(plan(pendingDecision, "pending").resumed, true);
  assert.deepEqual(plan({ ...pendingOnly, issue: issue(["needs-human", "factory:resume-pending"]) }, "complete").effects, []);
  assert.deepEqual(plan(pendingOnly, "complete").effects, [{ type: "removeLabel", label: "factory:resume-pending" }]);
  assert.deepEqual(plan({ ...pendingDecision, issue: issue(["needs-human"]) }, "pick").targets, [59]);
  const notified: GitHubSnapshot = {
    issue: issue(["needs-human"]),
    events: [labeled("needs-human")],
    comments: [comment("<!-- factory:decision:501 -->\nAlready reported.", "github-actions[bot]")],
  };
  assert.deepEqual(plan(notified, "pick").targets, []);
});

test("owner-merge notice with a prior resume is recognized without reposting", () => {
  const head = "a".repeat(40);
  const resume = { author: owner, body: "/factory resume", createdAt: old };
  const marker = signOwnerMergeNotice(head, [resume], owner, { repo: "owner/repo", number: 59, key: "fixture-key" });
  assert.ok(marker);
  const raw: GitHubSnapshot = {
    issue: issue(["needs-human"], { pull_request: {} }),
    events: [labeled("needs-human")],
    comments: [
      comment("/factory resume", owner, old),
      comment(`${marker}\nOwner merge required`, merger, "2026-01-03T09:58:00Z"),
      comment("No decision yet", "stranger"),
    ],
    pull: { head: { sha: head } },
  };
  assert.deepEqual(plan(raw, "pick").targets, []);
  assert.ok(plan(raw, "write").effects.every(effect => effect.type !== "comment"));
});

test("technical retry eligibility uses revision+fingerprint, budget builds and scheduled counts", () => {
  const base: GitHubSnapshot = {
    issue: issue(["ready-for-agent", "factory:blocked"]),
    events: [labeled("needs-human")],
    comments: [comment(defaultBlockNotice, repairer)],
  };
  const fingerprint = failureFingerprint(defaultBlockNotice);
  const repeated = plan({
    ...base,
    comments: [...base.comments, comment(retryBody(400, context.revision, fingerprint), janitor, later, 900)],
  }, "write");
  const repeatedBody = repeated.effects.find(effect => effect.type === "comment")?.body ?? "";
  assert.match(repeatedBody, /same failure recurred/);
  assert.equal(repeated.resumed, false);

  const distinct = plan({
    ...base,
    comments: [...base.comments, comment(retryBody(400, context.revision, "0".repeat(16)), janitor, later, 900)],
  }, "write");
  assert.equal(distinct.resumed, true);
  assert.ok(distinct.effects.some(effect => effect.type === "comment" && effect.body.includes("Retrying technical failure")));

  const attempts = Array.from({ length: 10 }, (_, index) =>
    comment(`<!-- factory:issue-attempt:59:1:${index + 1} -->`, "github-actions[bot]", later, 200 + index));
  const otherPin = "b".repeat(40);
  const oldPin = "c".repeat(40);
  const renewed = plan({
    issue: issue(["ready-for-agent", "factory:blocked"]),
    events: [labeled("needs-human")],
    comments: [
      comment(technicalBlockNotice(owner, "Delivery failed.", oldPin), repairer),
      ...attempts,
      comment(retryBody(400, otherPin, "f".repeat(16), true), janitor, later, 150),
    ],
  }, "write");
  assert.equal(renewed.resumed, true);
  assert.ok(renewed.effects.some(effect => effect.type === "comment" && effect.body.includes(`factory:budget-build:${context.revision}`)));

  const prosePin = plan({
    issue: issue(["ready-for-agent", "factory:blocked"]),
    events: [labeled("needs-human")],
    comments: [
      comment(technicalBlockNotice(owner, "Delivery failed.", oldPin), repairer),
      ...attempts,
      comment(`Mentions ${context.revision} in prose.`, janitor, later, 150),
    ],
  }, "write");
  assert.ok(prosePin.effects.some(effect => effect.type === "comment" && effect.body.includes(`factory:budget-build:${context.revision}`)));
});

test("PR block notice includes captured pull facts and unknown defaults", () => {
  const raw: GitHubSnapshot = {
    issue: issue(["needs-human"], { pull_request: {} }),
    events: [labeled("needs-human")],
    comments: [comment("<!-- factory:block:unknown -->\nNot classified", repairer)],
    pull: { head: { sha: "abcdef1234567890" }, base: { ref: "main" }, mergeable: "MERGEABLE" },
  };
  const body = plan(raw, "write").effects.find(effect => effect.type === "comment")?.body ?? "";
  assert.match(body, /head abcdef1 into main, mergeable=MERGEABLE/);
  const unknown = plan({
    ...raw,
    pull: { head: { sha: "abcdef1234567890" } },
  }, "write");
  assert.match(unknown.effects.find(effect => effect.type === "comment")?.body ?? "", /into \?, mergeable=unknown/);
});

test("held Change with pending and open blocker drops stale pending", () => {
  const raw: GitHubSnapshot = {
    issue: issue(["factory:blocked", "factory:resume-pending"]),
    events: [labeled("factory:blocked", "2026-01-03T09:00:00Z")],
    comments: [parkMarker(44, "2026-01-03T09:59:58Z")],
    blocker: { ok: true, issue: { state: "open", labels: [{ name: "ready-for-agent" }] } },
  };
  const write = plan(raw, "write");
  assert.ok(write.effects.some(effect => effect.type === "removeLabel" && effect.label === "factory:resume-pending"));
  assert.equal(write.resumed, false);
});

test("deleted blocker without a decision emits nothing", () => {
  const raw: GitHubSnapshot = {
    issue: issue(["factory:blocked"]),
    events: [labeled("factory:blocked")],
    comments: [parkMarker(44)],
    blocker: { ok: false },
  };
  assert.deepEqual(plan(raw, "write"), { targets: [], resumed: false, effects: [] });
});

test("pending cleanup on an unheld Change and held stale pending", () => {
  const unheld: GitHubSnapshot = {
    issue: issue(["factory:resume-pending"]),
    events: [labeled("needs-human")],
    comments: [comment("No decision", "stranger")],
  };
  assert.deepEqual(plan(unheld, "write").effects, [{ type: "removeLabel", label: "factory:resume-pending" }]);
  const unblockedSkip: GitHubSnapshot = {
    issue: issue(["factory:resume-pending"]),
    events: [labeled("needs-human")],
    comments: [comment("<!-- factory:unblocked:44 -->", "github-actions[bot]")],
  };
  assert.deepEqual(plan(unblockedSkip, "write").effects, []);
});

test("budget accounting combines ledger attempts and scheduled retries by max, not addition", () => {
  const attempts = [100, 101].map((id, index) =>
    comment(`<!-- factory:issue-attempt:59:1:${index + 1} -->`, "github-actions[bot]", later, id));
  const retries = [900, 901].map((id, index) =>
    comment(retryBody(400 + index, context.revision, String(index).repeat(16)), janitor, later, id));
  const raw: GitHubSnapshot = {
    issue: issue(["ready-for-agent", "factory:blocked"]),
    events: [labeled("needs-human")],
    comments: [comment(defaultBlockNotice, repairer), ...attempts, ...retries],
  };
  const limited = { ...context, attemptsPerTask: 3 };
  const result = planDecision(observeGitHub(raw, limited), limited, "write");
  assert.equal(result.resumed, true);
});

test("window boundary: renewal comment is included in repeated but not counted as scheduled spend", () => {
  const fingerprint = failureFingerprint(defaultBlockNotice);
  const noSpend = planDecision(observeGitHub({
    issue: issue(["ready-for-agent", "factory:blocked"]),
    events: [labeled("needs-human")],
    comments: [
      comment(defaultBlockNotice, repairer),
      comment(retryBody(400, context.revision, "0".repeat(16), true), janitor, later, 150),
    ],
  }, { ...context, attemptsPerTask: 1 }), { ...context, attemptsPerTask: 1 }, "write");
  assert.equal(noSpend.resumed, true);

  const repeatedAtRenewal = planDecision(observeGitHub({
    issue: issue(["ready-for-agent", "factory:blocked"]),
    events: [labeled("needs-human")],
    comments: [
      comment(defaultBlockNotice, repairer),
      comment(retryBody(400, context.revision, fingerprint, true), janitor, later, 150),
    ],
  }, context), context, "write");
  assert.match(repeatedAtRenewal.effects.find(effect => effect.type === "comment")?.body ?? "", /same failure recurred/);
});

test("orchestration: --complete reads only the target issue and deletes the pending label", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-decisions-complete-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = process.getBuiltinModule("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
if (args.includes("DELETE")) process.exit(0);
if (args[0] === "api" && args[1].endsWith("/issues/59")) {
  console.log(JSON.stringify([[{ number: 59, state: "open", labels: [{ name: "factory:resume-pending" }] }]]));
  process.exit(0);
}
process.stderr.write("unexpected read: " + args.join(" ") + "\\n");
process.exit(1);
`, { mode: 0o700 });
  const result = spawnSync(process.execPath, ["scripts/factory/decisions.ts", "--complete"], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: log, GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner",
      FACTORY_DECISION_TARGET: "59", GITHUB_OUTPUT: "", FACTORY_RUNTIME_SHA: "a".repeat(40),
      FACTORY_READY_LABEL: "", FACTORY_BLOCKED_LABEL: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes("DELETE") && calls[1].some(arg => arg.includes("factory%3Aresume-pending")));
});

test("orchestration: a pulls failure does not block blocker resume of a PR", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-decisions-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = process.getBuiltinModule("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "issue" || args[0] === "label" || args.includes("DELETE")) process.exit(0);
const endpoint = args[1] ?? "";
if (endpoint.includes("/pulls/")) { process.stderr.write("pulls failure\\n"); process.exit(1); }
if (endpoint.includes("/comments?")) { console.log(JSON.stringify([[{ id: 1, body: "<!-- factory:blocked-by:#44 -->", user: { login: "mordecai-factory[bot]" }, created_at: "2026-01-03T09:59:58Z" }]])); process.exit(0); }
if (endpoint.includes("/events?")) { console.log(JSON.stringify([[{ id: 501, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T10:00:00Z" }]])); process.exit(0); }
if (endpoint.endsWith("/issues/59")) { console.log(JSON.stringify([[{ number: 59, state: "open", pull_request: {}, labels: [{ name: "factory:blocked" }, { name: "needs-human" }] }]])); process.exit(0); }
if (endpoint.endsWith("/issues/44")) { console.log(JSON.stringify([[{ number: 44, state: "closed", labels: [] }]])); process.exit(0); }
process.stderr.write("unexpected: " + args.join(" ") + "\\n"); process.exit(1);
`, { mode: 0o700 });
  const result = spawnSync(process.execPath, ["scripts/factory/decisions.ts"], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: log, GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner",
      FACTORY_DECISION_TARGET: "59", GITHUB_OUTPUT: "", FACTORY_RUNTIME_SHA: "a".repeat(40),
      FACTORY_READY_LABEL: "", FACTORY_BLOCKED_LABEL: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "resumed=true");
  const calls = readFileSync(log, "utf8");
  assert.doesNotMatch(calls, /\/pulls\//);
});

test("orchestration: a pulls failure on a needs-human PR falls back to a facts-free notice and pick target", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-decisions-pullfail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = process.getBuiltinModule("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "issue" || args[0] === "label") process.exit(0);
const endpoint = args[1] ?? "";
if (endpoint.includes("/pulls/")) { process.stderr.write("pulls failure\\n"); process.exit(1); }
if (endpoint.includes("/comments?")) { console.log(JSON.stringify([[{ id: 1, body: "No decision yet", user: { login: "stranger" }, created_at: "2026-01-03T10:02:00Z" }]])); process.exit(0); }
if (endpoint.includes("/events?")) { console.log(JSON.stringify([[{ id: 501, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T10:00:00Z" }]])); process.exit(0); }
if (endpoint.endsWith("/issues/59")) { console.log(JSON.stringify([[{ number: 59, state: "open", pull_request: {}, labels: [{ name: "needs-human" }] }]])); process.exit(0); }
process.stderr.write("unexpected: " + args.join(" ") + "\\n"); process.exit(1);
`, { mode: 0o700 });
  const run = (extra: string[]) => spawnSync(process.execPath, ["scripts/factory/decisions.ts", ...extra], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: log, GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner",
      FACTORY_DECISION_TARGET: "59", GITHUB_OUTPUT: "", FACTORY_RUNTIME_SHA: "a".repeat(40),
      FACTORY_READY_LABEL: "", FACTORY_BLOCKED_LABEL: "" },
  });
  const picked = run(["--pick"]);
  assert.equal(picked.status, 0, picked.stderr);
  assert.equal(picked.stdout.trim(), "targets=[59]");
  const written = run([]);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout.trim(), "resumed=false");
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /"issue","comment","59"/);
  assert.doesNotMatch(calls, /State when this hold was posted/);
});

// ── Crash-injection property tests ─────────────────────────────────────────
function clone(raw: GitHubSnapshot): GitHubSnapshot {
  return {
    issue: { ...raw.issue, labels: raw.issue.labels.map(label => ({ ...label })) },
    events: raw.events.map(event => ({ ...event, label: event.label ? { ...event.label } : undefined })),
    comments: raw.comments.map(item => ({ ...item, user: { ...item.user } })),
    ...(raw.blocker ? { blocker: { ...raw.blocker, issue: raw.blocker.issue ? { ...raw.blocker.issue, labels: raw.blocker.issue.labels?.map(l => ({ ...l })) } : undefined } } : {}),
    ...(raw.pull ? { pull: { ...raw.pull, head: raw.pull.head ? { ...raw.pull.head } : undefined, base: raw.pull.base ? { ...raw.pull.base } : undefined } } : {}),
  };
}

function applyEffects(raw: GitHubSnapshot, effects: DecisionEffect[]): GitHubSnapshot {
  const next = clone(raw);
  let nextId = Math.max(0, ...next.comments.map(item => item.id ?? 0)) + 1;
  for (const effect of effects) {
    if (effect.type === "createLabel") continue;
    if (effect.type === "addLabel" || effect.type === "removeLabel") {
      const present = next.issue.labels.some(label => label.name === effect.label);
      if (effect.type === "removeLabel") {
        assert.ok(present, `plan removed absent label ${effect.label}`);
        next.issue.labels = next.issue.labels.filter(label => label.name !== effect.label);
      } else if (!present) {
        next.issue.labels.push({ name: effect.label });
      }
      continue;
    }
    next.comments.push({ id: nextId++, body: effect.body, user: { login: context.recoveryWriter }, created_at: later });
  }
  return next;
}

function normalize(raw: GitHubSnapshot) {
  return {
    labels: raw.issue.labels.map(label => label.name).sort(),
    comments: raw.comments.map(item => item.body).sort(),
  };
}

const retryBody = (holdId: number, revision: string, fingerprint: string, renewal = false) =>
  `<!-- factory:technical-retry:${holdId}:${revision}:${fingerprint} -->${renewal ? `\n<!-- factory:budget-build:${revision} -->` : ""}\nRetrying technical failure ${fingerprint} on runtime ${revision}. 1/10 attempts used.`;

const scenarios: Array<{ name: string; raw: GitHubSnapshot }> = [
  {
    name: "closed blocker resume",
    raw: {
      issue: issue(["factory:blocked"]), events: [labeled("factory:blocked")],
      comments: [parkMarker(44)], blocker: { ok: true, issue: { state: "closed", labels: [] } },
    },
  },
  {
    name: "open blocker escalation",
    raw: {
      issue: issue(["factory:blocked"]), events: [labeled("factory:blocked", "2026-01-03T09:00:00Z")],
      comments: [parkMarker(44, "2026-01-03T09:59:58Z")],
      blocker: { ok: true, issue: { state: "open", labels: [{ name: "ready-for-human" }] } },
    },
  },
  {
    name: "decision resume",
    raw: {
      issue: issue(["factory:blocked", "needs-human"]), events: [labeled("factory:blocked")],
      comments: [comment("/factory resume", owner)],
    },
  },
  {
    name: "technical retry",
    raw: {
      issue: issue(["ready-for-agent", "factory:blocked"]), events: [labeled("needs-human")],
      comments: [comment(defaultBlockNotice, repairer)],
    },
  },
  {
    name: "technical escalation",
    raw: {
      issue: issue(["ready-for-agent", "factory:blocked"]), events: [labeled("needs-human")],
      comments: [
        comment(defaultBlockNotice, repairer),
        ...Array.from({ length: 10 }, (_, index) => comment(`<!-- factory:issue-attempt:59:1:${index + 1} -->`, "github-actions[bot]", later, 100 + index)),
      ],
    },
  },
  {
    name: "stale pending on newer hold",
    raw: {
      issue: issue(["ready-for-agent", "factory:blocked", "factory:resume-pending"]),
      events: [labeled("needs-human")],
      comments: [comment("<!-- factory:decision:501 -->\nAlready reported.", "github-actions[bot]")],
    },
  },
  {
    name: "generic block notice",
    raw: {
      issue: issue(["needs-human"]), events: [labeled("needs-human")],
      comments: [comment(defaultBlockNotice, repairer)],
    },
  },
  {
    name: "already scheduled retry",
    raw: {
      issue: issue(["ready-for-agent", "factory:blocked"]), events: [labeled("needs-human")],
      comments: [
        comment(defaultBlockNotice, repairer),
        comment(retryBody(501, context.revision, "0".repeat(16)), janitor, later, 900),
      ],
    },
  },
  {
    name: "deleted blocker with owner resume",
    raw: {
      issue: issue(["factory:blocked"]), events: [labeled("factory:blocked")],
      comments: [parkMarker(44), comment("/factory resume", owner)], blocker: { ok: false },
    },
  },
];

for (const scenario of scenarios) {
  test(`crash injection converges: ${scenario.name}`, () => {
    for (const mode of ["write", "pick", "pending", "complete"] as DecisionMode[]) {
      const first = plan(scenario.raw, mode);
      const full = applyEffects(scenario.raw, first.effects);
      if (mode === "pick" || mode === "complete") assert.ok(first.effects.length <= 1);
      for (let k = 0; k <= first.effects.length; k++) {
        const crashed = applyEffects(scenario.raw, first.effects.slice(0, k));
        const rest = plan(crashed, mode);
        const recovered = applyEffects(crashed, rest.effects);
        assert.deepEqual(normalize(recovered), normalize(full),
          `${scenario.name} mode=${mode} crash after ${k} effects`);
      }
    }
  });
}

test("property: random observed states produce valid, deterministic plans", () => {
  let seed = 0x5eed1234;
  const random = () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
  const labelsPool = ["ready-for-agent", "factory:blocked", "needs-human", "factory:resume-pending"];
  for (let iteration = 0; iteration < 200; iteration++) {
    const labels = labelsPool.filter(() => random() < 0.45);
    const events: GitHubIssueEvent[] = [];
    const selectedLabel = pick(["factory:blocked", "needs-human"]);
    if (selectedLabel) events.push(labeled(selectedLabel, t0, 501));
    if (random() < 0.2) events.push(unlabeled("needs-human", later, 502));
    const comments: GitHubComment[] = [];
    if (random() < 0.4) comments.push(parkMarker(44, t0));
    if (random() < 0.3) comments.push(comment("<!-- factory:unblocked:44 -->", "github-actions[bot]", old));
    if (random() < 0.25) comments.push(comment("/factory resume", owner, later));
    if (random() < 0.35) comments.push(comment(defaultBlockNotice, repairer, later));
    if (random() < 0.3) comments.push(comment("<!-- factory:decision:501 -->\nAlready reported.", "github-actions[bot]", later));
    if (random() < 0.25) comments.push(comment(retryBody(400, context.revision, "0".repeat(16)), janitor, later, 900));
    for (let index = 0, count = Math.floor(random() * 4); index < count; index++) {
      comments.push(comment(`<!-- factory:issue-attempt:59:1:${index + 1} -->`, "github-actions[bot]", later, 100 + index));
    }
    const blocker = random() < 0.5
      ? { ok: random() < 0.8, ...(random() < 0.8 ? { issue: { state: random() < 0.5 ? "closed" : "open", labels: [] } } : {}) }
      : undefined;
    const raw: GitHubSnapshot = {
      issue: issue(labels, random() < 0.25 ? { pull_request: {} } : {}),
      events,
      comments,
      ...(blocker ? { blocker } : {}),
    };
    const writeA = plan(raw, "write");
    const writeB = plan(raw, "write");
    assert.deepEqual(writeA, writeB);
    const pickPlan = plan(raw, "pick");
    assert.deepEqual(pickPlan.effects, []);
    assert.equal(pickPlan.resumed, false);
    const completePlan = plan(raw, "complete");
    const pending = labels.includes("factory:resume-pending");
    const held = labels.some(label => label === "factory:blocked" || label === "needs-human");
    assert.equal(completePlan.effects.length, pending && !held ? 1 : 0);
    const present = new Set(labels);
    for (const effect of writeA.effects) {
      if (effect.type === "removeLabel") assert.ok(present.has(effect.label), `removed absent ${effect.label}`);
    }
  }
});
