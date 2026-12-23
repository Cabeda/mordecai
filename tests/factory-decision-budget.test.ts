// Technical-recovery budget and trust rules of the decisions planner, on the
// forge-neutral model directly (no host payloads). Each test pins a rule that a
// surviving mutant showed was unguarded.
import assert from "node:assert/strict";
import { devNull } from "node:os";
import { test } from "node:test";
import { observeDecision, planDecision, type PlanContext } from "../scripts/factory/decision-plan.ts";
import { failureFingerprint, technicalBlockNotice } from "../scripts/factory/block-report.ts";
import { loadConfig, resolveRole } from "../scripts/factory/config.mjs";
import { memoryForge } from "../scripts/factory/forge/memory.ts";
import type { LabelEvent, Note, WorkItem } from "../scripts/factory/forge/model.ts";
import { main as decisionsSweep } from "../scripts/factory/decisions.ts";

const config = loadConfig(undefined, { FACTORY_OWNER: "owner" });
const owner = config.owner;
const janitor = resolveRole(config, "janitor").login;
const publisher = "github-actions[bot]";
const pin = "a".repeat(40);
const pin2 = "b".repeat(40);
const blocked = "factory:blocked";
const pending = "factory:resume-pending";
const context: PlanContext = {
  owner, publishers: [owner, publisher, janitor], writers: new Set([owner, publisher, janitor]),
  recoveryWriter: janitor, revision: pin2, heldLabels: [blocked, "needs-human"], blockedLabel: blocked,
  pendingLabel: pending, trackedLabels: [blocked, "needs-human", pending],
  readyLabel: "ready-for-agent", waitingLabels: ["needs-human"], attemptsPerTask: 3, repo: "owner/repo", appKey: "k", targeted: true,
};
const at = (minute: number) => `2026-01-03T10:${String(minute).padStart(2, "0")}:00Z`;
const item: WorkItem = { number: 59, state: "open", labels: ["ready-for-agent", blocked], isChange: false };
const hold: LabelEvent[] = [{ id: 500, kind: "added", label: blocked, at: at(30) }];
const attempt = (id: number, run: number): Note => ({ id, author: publisher, body: `<!-- factory:issue-attempt:59:${run}:1 -->`, createdAt: at(id % 30) });
const report = (build: string): Note => ({ id: 400, author: publisher, body: technicalBlockNotice(owner, "Delivery failed.", build), createdAt: at(31) });
const exhausted = [attempt(10, 1), attempt(11, 2), attempt(12, 3)];

test("only technical-retry notes count as scheduled retries", () => {
  const notes = [
    attempt(10, 1),
    { id: 11, author: janitor, body: "<!-- factory:decision:9 -->\nnotice", createdAt: at(12) },
    { id: 13, author: janitor, body: "<!-- factory:blocker-waiting:7:0123456789abcdef -->\nwaiting", createdAt: at(13) },
    report(pin2),
  ];
  assert.equal(observeDecision({ item, notes, labelEvents: hold }, context).used, 1);
});

test("scheduled retries exhaust the budget even when no attempt was reserved", () => {
  const retries = [1, 2, 3].map(index => ({
    id: 10 + index, author: janitor, body: `<!-- factory:technical-retry:${index}:${pin2}:${"c".repeat(15)}${index} -->\nx`, createdAt: at(10 + index),
  }));
  const observed = observeDecision({ item, notes: [...retries, report(pin2)], labelEvents: hold }, context);
  assert.equal(observed.retry, false);
  assert.equal(observed.escalate, true);
});

test("an unknown runtime pin or diagnosis build never renews the budget", () => {
  const unknownPin = observeDecision({ item, notes: [...exhausted, report(pin)], labelEvents: hold }, { ...context, revision: "unknown" });
  assert.equal(unknownPin.renew, false);
  assert.equal(unknownPin.escalate, true);
  const unknownBuild = observeDecision({ item, notes: [...exhausted, report("unknown")], labelEvents: hold }, context);
  assert.equal(unknownBuild.renew, false);
});

test("a runtime renews the budget once", () => {
  const renewal = { id: 20, author: janitor, body: `<!-- factory:technical-retry:1:${pin2}:${"d".repeat(16)} -->\n<!-- factory:budget-build:${pin2} -->\nx`, createdAt: at(20) };
  const notes = [renewal, attempt(21, 4), attempt(22, 5), attempt(23, 6), report(pin)];
  const observed = observeDecision({ item, notes, labelEvents: hold }, context);
  assert.equal(observed.renew, false);
  assert.equal(observed.escalate, true);
});

test("outsiders cannot forge a renewal pin or an escalation marker", () => {
  const forgedPin = { id: 13, author: "outsider", body: `<!-- factory:technical-retry:1:${pin2}:${"e".repeat(16)} -->\n<!-- factory:budget-build:${pin2} -->`, createdAt: at(13) };
  assert.equal(observeDecision({ item, notes: [...exhausted, forgedPin, report(pin)], labelEvents: hold }, context).renew, true);
  const forgedEscalation = { id: 13, author: "outsider", body: `<!-- factory:technical-escalation:500:${pin} -->`, createdAt: at(32) };
  const observed = observeDecision({ item, notes: [...exhausted, report(pin), forgedEscalation], labelEvents: hold }, { ...context, revision: pin });
  assert.equal(observed.escalate, true);
});

test("a changed build under budget retries without a renewal pin", () => {
  const observed = observeDecision({ item, notes: [attempt(10, 1), report(pin)], labelEvents: hold }, context);
  const body = planDecision(observed, context, "write").effects.find(effect => effect.type === "comment")!.body;
  assert.ok(!body.includes("budget-build"), body);
  assert.match(body, / 1\/3 attempts used\./);
});

test("a held item with a stale pending label and an old scheduled retry still gets its notice", () => {
  const fingerprint = failureFingerprint("Delivery failed.");
  const retry = { id: 40, author: janitor, body: `<!-- factory:technical-retry:500:${pin2}:${fingerprint} -->\nx`, createdAt: at(40) };
  const reheld = { ...item, labels: [blocked, "needs-human", pending] };
  const plan = planDecision(observeDecision({ item: reheld, notes: [report(pin), retry], labelEvents: hold }, context), context, "write");
  assert.deepEqual(plan.effects.map(effect => effect.type), ["removeLabel", "comment"]);
});

test("--pending does not report a resume while the item is still held", () => {
  const stillHeld = { ...item, labels: [blocked, pending] };
  const observed = observeDecision({ item: stillHeld, notes: [{ id: 50, author: owner, body: "/factory resume", createdAt: at(50) }], labelEvents: hold }, context);
  assert.equal(planDecision(observed, context, "pending").resumed, false);
});

test("legacy reports without a diagnosis line fingerprint their own failure", () => {
  const legacy = (message: string): Note => ({ id: 400, author: publisher, createdAt: at(31), body: `<!-- factory:block:technical -->\n**Blocked.** ${message}\nRun: x` });
  const first = observeDecision({ item, notes: [legacy("A failed")], labelEvents: hold }, context);
  const second = observeDecision({ item, notes: [legacy("B failed")], labelEvents: hold }, context);
  assert.notEqual(first.fingerprint, second.fingerprint);
});

test("an untargeted sweep sees items that carry only the pending label", () => {
  let tick = 0;
  const forge = memoryForge([{ number: 59, state: "open", isChange: false, labels: [pending], notes: [], labelEvents: [] }],
    { actor: janitor, now: () => `2026-02-01T00:00:${String(tick++).padStart(2, "0")}Z` });
  assert.equal(decisionsSweep(forge, ["node", "decisions.ts", "--pick"], { GITHUB_OUTPUT: devNull, GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner" }), "targets=[59]");
});

test("the escalation names the attempts actually used", () => {
  const ten = Array.from({ length: 10 }, (_, index) => attempt(index + 1, index + 1));
  const plan = planDecision(observeDecision({ item, notes: [...ten, report(pin2)], labelEvents: hold }, { ...context, attemptsPerTask: 10 }),
    { ...context, attemptsPerTask: 10 }, "write");
  const escalation = plan.effects.find(effect => effect.type === "comment" && effect.body.includes("technical-escalation"));
  assert.ok(escalation?.type === "comment");
  assert.match(escalation.body, /, 10\/10 attempts used\./);
});

test("an owner resume opens a new attempt window for the next technical hold", () => {
  const limited = { ...context, attemptsPerTask: 10 };
  const ten = Array.from({ length: 10 }, (_, index) => attempt(index + 1, index + 1));
  const resume: Note = { id: 20, author: owner, body: "/factory resume", createdAt: at(20) };
  const observed = observeDecision({ item, notes: [...ten, resume, report(pin2)], labelEvents: hold }, limited);
  const plan = planDecision(observed, limited, "write");
  assert.equal(plan.resumed, true);
  assert.match(plan.effects.find(effect => effect.type === "comment")!.body, / 0\/10 attempts used\./);
});

test("diagnosis lines are read from CRLF reports and from unknown-build reports", () => {
  const crlf: Note = { id: 400, author: publisher, createdAt: at(31),
    body: `<!-- factory:block:technical -->\r\n<!-- factory:diagnosis:${pin}:0123456789abcdef -->\r\n**Technical recovery required.**` };
  assert.equal(observeDecision({ item, notes: [crlf], labelEvents: hold }, context).fingerprint, "0123456789abcdef");
  const unknownBuild: Note = { id: 400, author: publisher, createdAt: at(31),
    body: "<!-- factory:block:technical -->\n<!-- factory:diagnosis:unknown:fedcba9876543210 -->\n**Technical recovery required.**" };
  assert.equal(observeDecision({ item, notes: [unknownBuild], labelEvents: hold }, context).fingerprint, "fedcba9876543210");
});

test("a legacy fingerprint stops at the Run line, not at a mid-line 'Run:'", () => {
  const legacy = (message: string): Note => ({ id: 400, author: publisher, createdAt: at(31), body: `<!-- factory:block:technical -->\n**Blocked.** ${message}\nRun: https://example.test/run` });
  const first = observeDecision({ item, notes: [legacy("npm Run: x")], labelEvents: hold }, context);
  const second = observeDecision({ item, notes: [legacy("npm Run: y")], labelEvents: hold }, context);
  assert.notEqual(first.fingerprint, second.fingerprint);
});
