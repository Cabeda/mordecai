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
  // An unrecognised state must never read as closed: closed blockers resume work.
  assert.equal(fromGitHubIssue({ number: 7, state: "weird", labels: [] }).state, "unknown");
  // REST sends mergeable as a boolean, or null while GitHub computes it.
  assert.deepEqual(fromGitHubPull({ head: { sha: "abc" }, base: { ref: "main" }, mergeable: true }),
    { head: "abc", base: "main", mergeable: "true" });
  assert.deepEqual(fromGitHubPull({ mergeable: null }), {});
  assert.deepEqual(fromGitHubPull({ head: { sha: null as unknown as string } }), {});
  assert.deepEqual(fromGitHubBlocker({ ok: false, issue: { state: "open" } }), { ok: false });
  assert.deepEqual(fromGitHubBlocker({ ok: true }), { ok: true });
  assert.deepEqual(fromGitHubBlocker({ ok: true, issue: { state: "closed" } }), { ok: true, item: { state: "closed", labels: [] } });
  assert.deepEqual(fromGitHubBlocker({ ok: true, issue: { state: "weird", labels: [{ name: "x" }] } }), { ok: true, item: { labels: ["x"] } });
});

test("github adapter issues exactly the pre-port gh commands", () => {
  const calls: string[][] = [];
  const forge = gitHubForge("owner/repo", (...args) => {
    calls.push(args);
    const endpoint = args[1] ?? "";
    if (endpoint.includes("labels=")) {
      return JSON.stringify([[{ number: 3, state: "open", labels: [{ name: endpoint.includes("needs-human") ? "needs-human" : "factory:blocked" }] }]]);
    }
    if (endpoint.endsWith("/issues/44")) throw new Error("HTTP 404");
    if (endpoint.endsWith("/issues/3")) return JSON.stringify([[{ number: 3, state: "open", labels: [] }]]);
    if (endpoint.endsWith("/pulls/3")) return JSON.stringify([[{ head: { sha: "abc" } }]]);
    return "[]";
  });
  assert.deepEqual(forge.listOpenWithAnyLabel(["factory:blocked", "needs-human"]).map(item => item.number), [3]);
  assert.equal(forge.item(3).number, 3);
  assert.deepEqual(forge.blocker(3), { ok: true, item: { state: "open", labels: [] } });
  assert.deepEqual(forge.blocker(44), { ok: false });
  assert.deepEqual(forge.changeFacts(3), { head: "abc" });
  forge.notes(3);
  forge.labelEvents(3);
  const effects: ForgeEffect[] = [
    { type: "createLabel", label: "factory:resume-pending" },
    { type: "addLabel", label: "factory:resume-pending" },
    { type: "removeLabel", label: "factory:blocked" },
    { type: "comment", body: "hi" },
  ];
  for (const effect of effects) forge.apply(3, effect);
  const read = (endpoint: string) => ["api", `repos/owner/repo/${endpoint}`, "--paginate", "--slurp"];
  assert.deepEqual(calls, [
    read("issues?state=open&labels=factory%3Ablocked&per_page=100"),
    read("issues?state=open&labels=needs-human&per_page=100"),
    read("issues/3"),
    read("issues/3"),
    read("issues/44"),
    read("pulls/3"),
    read("issues/3/comments?per_page=100"),
    read("issues/3/events?per_page=100"),
    ["label", "create", "factory:resume-pending", "--repo", "owner/repo", "--color", "d4c5f9", "--force"],
    ["issue", "edit", "3", "--repo", "owner/repo", "--add-label", "factory:resume-pending"],
    ["api", "--method", "DELETE", "repos/owner/repo/issues/3/labels/factory%3Ablocked"],
    ["issue", "comment", "3", "--repo", "owner/repo", "--body", "hi"],
  ]);
});

// ── Memory forge: the reference semantics adapters are checked against ─────

function clock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 3, 11, 0, tick++)).toISOString();
}

test("memory forge records label events, rejects what either host rejects, and returns copies", () => {
  const forge = memoryForge([
    { number: 1, state: "open", labels: ["a"], isChange: false, notes: [{ id: 9, body: "x", author: "u", createdAt: "t" }], labelEvents: [] },
    { number: 2, state: "closed", labels: ["a"], isChange: false, notes: [], labelEvents: [] },
  ], { actor: "bot", now: clock() });
  assert.deepEqual(forge.listOpenWithAnyLabel(["a"]).map(item => item.number), [1], "closed items are not listed");
  assert.throws(() => forge.apply(1, { type: "addLabel", label: "b" }), /does not exist/);
  assert.throws(() => forge.apply(1, { type: "removeLabel", label: "b" }), /lacks b/);
  forge.apply(1, { type: "createLabel", label: "b" });
  forge.apply(1, { type: "addLabel", label: "b" });
  forge.apply(1, { type: "addLabel", label: "b" });
  forge.apply(1, { type: "removeLabel", label: "a" });
  forge.apply(1, { type: "comment", body: "hello" });
  const events = forge.labelEvents(1);
  assert.deepEqual(events.map(event => [event.kind, event.label]), [["added", "b"], ["removed", "a"]], "repeat adds record nothing");
  const notes = forge.notes(1);
  assert.equal(notes.at(-1)?.author, "bot");
  const ids = [...events.map(event => event.id), notes.at(-1)!.id!];
  assert.ok(ids.every((id, index) => index === 0 || id > ids[index - 1]!), "ids increase");
  assert.ok(ids[0]! > 9, "ids never reuse seeded ones");
  const times = [...events.map(event => event.at), notes.at(-1)!.createdAt];
  assert.ok(times.every((at, index) => index === 0 || at > times[index - 1]!), "timestamps increase");
  forge.notes(1).push({ body: "leak", author: "x", createdAt: "t" });
  forge.labelEvents(1).push({ id: 0, kind: "added", label: "leak", at: "t" });
  assert.equal(forge.notes(1).length, notes.length, "notes() returns a copy");
  assert.equal(forge.labelEvents(1).length, events.length, "labelEvents() returns a copy");
  assert.deepEqual(forge.blocker(99), { ok: false });
  assert.throws(() => forge.changeFacts(1), /no Change facts/);
});

// ── The decisions sweep on the memory forge ───────────────────────────────

const owner = loadConfig().owner;
const janitor = roleLogin("janitor");
const held = blockedLabel();
const parkedAt = "2026-01-03T10:00:00.000Z";
const repoLabels = ["needs-human", "ready-for-agent", held];

interface Scenario {
  blocker?: "open" | "closed" | "unknown" | "missing";
  labels?: string[];
  notes?: MemoryItem["notes"];
  change?: MemoryItem["change"];
  parked?: boolean;
}

/** Item #59 held by the factory, optionally parked on blocker #44. */
function world(scenario: Scenario = {}): MemoryItem[] {
  const items: MemoryItem[] = [{
    number: 59, state: "open", labels: scenario.labels ?? [held, "needs-human"], isChange: Boolean(scenario.change),
    ...(scenario.change ? { change: scenario.change } : {}),
    labelEvents: [{ id: 501, kind: "added", label: (scenario.labels ?? [held])[0]!, at: parkedAt }],
    notes: [
      ...(scenario.parked === false ? [] : [{ id: 1, body: "<!-- factory:blocked-by:#44 -->\nParked.", author: janitor, createdAt: parkedAt }]),
      ...(scenario.notes ?? []),
    ],
  }];
  if (scenario.blocker && scenario.blocker !== "missing") {
    items.push({ number: 44, state: scenario.blocker, labels: [], isChange: false, labelEvents: [], notes: [] });
  }
  return items;
}

const sweep = (forge: ReturnType<typeof memoryForge>, flags: string[] = [], env: Record<string, string> = {}) =>
  decisionsSweep(forge, ["node", "decisions.ts", ...flags], { GITHUB_OUTPUT: "/dev/null", ...env });
const forgeFor = (scenario: Scenario, extra: Partial<MemoryForgeOptions> = {}) =>
  memoryForge(world(scenario), { actor: janitor, now: clock(), labels: repoLabels, ...extra });
const summary = (forge: ReturnType<typeof memoryForge>) => ({
  labels: [...forge.items.get(59)!.labels].sort(),
  notes: forge.items.get(59)!.notes.map(note => note.body).sort(),
});
const notesMatching = (forge: ReturnType<typeof memoryForge>, text: string) =>
  forge.items.get(59)!.notes.filter(note => note.body.includes(text));

test("sweep resumes an Issue whose blocker closed, then goes quiet", () => {
  const forge = forgeFor({ blocker: "closed" });
  assert.equal(sweep(forge), "resumed=true");
  assert.deepEqual(summary(forge).labels, []);
  assert.equal(notesMatching(forge, "<!-- factory:unblocked:44 -->").length, 1);
  const before = forge.applied.length;
  assert.equal(sweep(forge), "resumed=false");
  assert.equal(forge.applied.length, before, "a second sweep must not write again");
});

test("sweep never resumes on a blocker whose state the forge does not know", () => {
  const forge = forgeFor({ blocker: "unknown" });
  sweep(forge);
  assert.ok(forge.items.get(59)!.labels.includes(held), "the hold stays");
  assert.equal(notesMatching(forge, "factory:unblocked").length, 0);
});

test("sweep skips blocker handling for a deleted blocker", () => {
  const forge = forgeFor({ blocker: "missing" });
  assert.equal(sweep(forge), "resumed=false");
  assert.deepEqual(summary(forge).labels, [held, "needs-human"].sort());
});

test("sweep escalates an open blocker that lost its ready label once", () => {
  const forge = forgeFor({ blocker: "open", labels: [held] });
  sweep(forge);
  assert.ok(forge.items.get(59)!.labels.includes("needs-human"));
  const waiting = notesMatching(forge, "factory:blocker-waiting:44");
  assert.equal(waiting.length, 1);
  assert.match(waiting[0]!.body, new RegExp(`@${owner} blocker #44`));
  sweep(forge);
  assert.equal(notesMatching(forge, "factory:blocker-waiting:44").length, 1);
});

test("sweep posts a held Change's notice with its facts, once", () => {
  const forge = forgeFor({ parked: false, labels: ["needs-human"], change: { head: "abcdef1234567890", base: "main", mergeable: "true" } });
  sweep(forge);
  const notice = notesMatching(forge, "<!-- factory:decision:501 -->");
  assert.equal(notice.length, 1);
  assert.match(notice[0]!.body, /head abcdef1 into main, mergeable=true/);
  sweep(forge);
  assert.equal(notesMatching(forge, "<!-- factory:decision:501 -->").length, 1);
});

test("a targeted owner resume marks the item pending and pick mode never writes", () => {
  const scenario: Scenario = { blocker: "open", notes: [{ id: 2, body: "/factory resume", author: owner, createdAt: "2026-01-03T10:30:00.000Z" }] };
  const picked = forgeFor(scenario);
  assert.equal(sweep(picked, ["--pick"]), "targets=[59]");
  assert.equal(picked.applied.length, 0);
  const targeted = forgeFor(scenario);
  assert.equal(sweep(targeted, [], { FACTORY_DECISION_TARGET: "59" }), "resumed=true");
  assert.deepEqual(summary(targeted).labels, ["factory:resume-pending"]);
  assert.equal(sweep(targeted, ["--complete"], { FACTORY_DECISION_TARGET: "59" }), "resumed=false");
  assert.deepEqual(summary(targeted).labels, []);
});

const crashScenarios: Array<{ name: string; scenario: Scenario; env?: Record<string, string> }> = [
  { name: "closed blocker resume", scenario: { blocker: "closed" } },
  { name: "targeted closed blocker resume", scenario: { blocker: "closed" }, env: { FACTORY_DECISION_TARGET: "59" } },
  { name: "owner resume", scenario: { blocker: "open", notes: [{ id: 2, body: "/factory resume", author: owner, createdAt: "2026-01-03T10:30:00.000Z" }] } },
  { name: "open blocker escalation", scenario: { blocker: "open", labels: [held] } },
  { name: "held Change notice", scenario: { parked: false, labels: ["needs-human"], change: { head: "abc1234", base: "main" } } },
];

for (const { name, scenario, env } of crashScenarios) {
  for (const when of ["crashBeforeApply", "crashAfterApply"] as const) {
    test(`sweep converges after a crash at every effect (${when}): ${name}`, () => {
      const clean = forgeFor(scenario);
      sweep(clean, [], env);
      const expected = summary(clean);
      assert.ok(clean.applied.length > 0, "scenario must plan at least one effect");
      for (let crashAt = 1; crashAt <= clean.applied.length; crashAt++) {
        const options: MemoryForgeOptions = { actor: janitor, now: clock(), labels: repoLabels, [when]: crashAt };
        const forge = memoryForge(world(scenario), options);
        assert.throws(() => sweep(forge, [], env), MemoryForgeCrash);
        delete options[when];
        sweep(forge, [], env);
        assert.deepEqual(summary(forge), expected, `crash on effect ${crashAt}`);
      }
    });
  }
}
