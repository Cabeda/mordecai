import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fromGitHubBlocker, fromGitHubEvents, fromGitHubIssue, fromGitHubPull, gitHubForge,
} from "../scripts/factory/forge/github.ts";
import { memoryForge, MemoryForgeCrash, type MemoryForgeOptions, type MemoryItem } from "../scripts/factory/forge/memory.ts";
import type { ForgeEffect } from "../scripts/factory/forge/model.ts";
import { main as decisionsSweep } from "../scripts/factory/decisions.ts";
import { blockedLabel, loadConfig, roleLogin } from "../scripts/factory/config.mjs";

// ── GitHub adapter: REST payloads → forge-neutral model ────────────────────

test("github adapter keeps only label events and names their direction", () => {
  assert.deepEqual(fromGitHubEvents([
    { id: 1, event: "labeled", label: { name: "needs-human" }, created_at: "t1" },
    { id: 2, event: "closed", created_at: "t2" },
    { id: 3, event: "unlabeled", label: { name: "needs-human" }, created_at: "t3" },
    { id: 4, event: "labeled", created_at: "t4" },
    { id: 5, event: "referenced", label: { name: "stray" }, created_at: "t5" },
  ]), [
    { id: 1, kind: "added", label: "needs-human", at: "t1" },
    { id: 3, kind: "removed", label: "needs-human", at: "t3" },
  ]);
});

test("github adapter maps issues, pulls and blockers without inventing facts", () => {
  assert.deepEqual(fromGitHubIssue({ number: 7, state: "open", labels: [{ name: "a" }], pull_request: {} }),
    { number: 7, state: "open", labels: ["a"], isChange: true });
  assert.equal(fromGitHubIssue({ number: 7, state: "weird", labels: [] }).state, "closed");
  // REST sends mergeable as a boolean, or null while GitHub computes it.
  assert.deepEqual(fromGitHubPull({ head: { sha: "abc" }, base: { ref: "main" }, mergeable: true }),
    { head: "abc", base: "main", mergeable: "true" });
  assert.deepEqual(fromGitHubPull({ mergeable: null }), {});
  assert.deepEqual(fromGitHubBlocker({ ok: false, issue: { state: "open" } }), { ok: false });
  assert.deepEqual(fromGitHubBlocker({ ok: true }), { ok: true });
  assert.deepEqual(fromGitHubBlocker({ ok: true, issue: { state: "closed" } }), { ok: true, item: { state: "closed", labels: [] } });
  assert.deepEqual(fromGitHubBlocker({ ok: true, issue: { labels: [{ name: "x" }] } }), { ok: true, item: { labels: ["x"] } });
});

test("github adapter issues exactly the pre-port gh commands", () => {
  const calls: string[][] = [];
  const forge = gitHubForge("owner/repo", (...args) => {
    calls.push(args);
    const endpoint = args[1] ?? "";
    if (endpoint.includes("labels=")) {
      return JSON.stringify([[{ number: 3, state: "open", labels: [{ name: endpoint.includes("needs-human") ? "needs-human" : "factory:blocked" }] }]]);
    }
    return "[]";
  });
  assert.deepEqual(forge.listOpenWithAnyLabel(["factory:blocked", "needs-human"]).map(item => item.number), [3]);
  forge.notes(3);
  forge.labelEvents(3);
  const effects: ForgeEffect[] = [
    { type: "createLabel", label: "factory:resume-pending" },
    { type: "addLabel", label: "factory:resume-pending" },
    { type: "removeLabel", label: "factory:blocked" },
    { type: "comment", body: "hi" },
  ];
  for (const effect of effects) forge.apply(3, effect);
  assert.deepEqual(calls, [
    ["api", "repos/owner/repo/issues?state=open&labels=factory%3Ablocked&per_page=100", "--paginate", "--slurp"],
    ["api", "repos/owner/repo/issues?state=open&labels=needs-human&per_page=100", "--paginate", "--slurp"],
    ["api", "repos/owner/repo/issues/3/comments?per_page=100", "--paginate", "--slurp"],
    ["api", "repos/owner/repo/issues/3/events?per_page=100", "--paginate", "--slurp"],
    ["label", "create", "factory:resume-pending", "--repo", "owner/repo", "--color", "d4c5f9", "--force"],
    ["issue", "edit", "3", "--repo", "owner/repo", "--add-label", "factory:resume-pending"],
    ["api", "--method", "DELETE", "repos/owner/repo/issues/3/labels/factory%3Ablocked"],
    ["issue", "comment", "3", "--repo", "owner/repo", "--body", "hi"],
  ]);
});

// ── The decisions sweep on the in-memory reference forge ───────────────────

const owner = loadConfig().owner;
const janitor = roleLogin("janitor");
const held = blockedLabel();

function clock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 3, 11, 0, tick++)).toISOString();
}

/** A parked Issue (#59) waiting on blocker #44, plus the blocker itself. */
function parked(blockerState: "open" | "closed", extraNotes: MemoryItem["notes"] = [], labels = [held, "needs-human"]): MemoryItem[] {
  return [
    {
      number: 59, state: "open", labels, isChange: false,
      labelEvents: [{ id: 501, kind: "added", label: held, at: "2026-01-03T10:00:00.000Z" }],
      notes: [{ id: 1, body: "<!-- factory:blocked-by:#44 -->\nParked.", author: janitor, createdAt: "2026-01-03T10:00:00.000Z" },
        ...extraNotes],
    },
    { number: 44, state: blockerState, labels: [], isChange: false, labelEvents: [], notes: [] },
  ];
}

function quietly<T>(run: () => T): T {
  const log = console.log;
  console.log = () => {};
  const previous = { target: process.env.FACTORY_DECISION_TARGET, output: process.env.GITHUB_OUTPUT };
  delete process.env.FACTORY_DECISION_TARGET;
  delete process.env.GITHUB_OUTPUT;
  try { return run(); } finally {
    console.log = log;
    if (previous.target !== undefined) process.env.FACTORY_DECISION_TARGET = previous.target;
    if (previous.output !== undefined) process.env.GITHUB_OUTPUT = previous.output;
  }
}

const summary = (forge: ReturnType<typeof memoryForge>) => ({
  labels: [...forge.items.get(59)!.labels].sort(),
  notes: forge.items.get(59)!.notes.map(note => note.body).sort(),
});

test("sweep on the memory forge resumes a Change whose blocker closed, then goes quiet", () => {
  const forge = memoryForge(parked("closed"), { actor: janitor, now: clock() });
  assert.equal(quietly(() => decisionsSweep(forge)), "resumed=true");
  assert.deepEqual(summary(forge).labels, []);
  assert.ok(summary(forge).notes.some(body => body.startsWith("<!-- factory:unblocked:44 -->")));
  const before = forge.applied.length;
  assert.equal(quietly(() => decisionsSweep(forge)), "resumed=false");
  assert.equal(forge.applied.length, before, "a second sweep must not write again");
});

test("sweep on the memory forge escalates an open blocker that lost its ready label once", () => {
  const forge = memoryForge(parked("open", [], [held]), { actor: janitor, now: clock() });
  quietly(() => decisionsSweep(forge));
  assert.ok(forge.items.get(59)!.labels.includes("needs-human"));
  const waiting = forge.items.get(59)!.notes.filter(note => note.body.includes("factory:blocker-waiting:44"));
  assert.equal(waiting.length, 1);
  assert.match(waiting[0]!.body, new RegExp(`@${owner} blocker #44`));
  quietly(() => decisionsSweep(forge));
  assert.equal(forge.items.get(59)!.notes.filter(note => note.body.includes("factory:blocker-waiting:44")).length, 1);
});

for (const scenario of [
  { name: "closed blocker resume", items: () => parked("closed") },
  { name: "owner resume", items: () => parked("open", [{ id: 2, body: "/factory resume", author: owner, createdAt: "2026-01-03T10:30:00.000Z" }]) },
]) {
  test(`sweep converges after a crash at every effect: ${scenario.name}`, () => {
    const clean = memoryForge(scenario.items(), { actor: janitor, now: clock() });
    quietly(() => decisionsSweep(clean));
    const expected = summary(clean);
    assert.ok(clean.applied.length > 0, "scenario must plan at least one effect");
    for (let crashAt = 1; crashAt <= clean.applied.length; crashAt++) {
      const options: MemoryForgeOptions = { actor: janitor, now: clock(), crashOnApply: crashAt };
      const forge = memoryForge(scenario.items(), options);
      assert.throws(() => quietly(() => decisionsSweep(forge)), MemoryForgeCrash);
      options.crashOnApply = undefined;
      quietly(() => decisionsSweep(forge));
      assert.deepEqual(summary(forge), expected, `crash on effect ${crashAt}`);
    }
  });
}
