import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  fromGitHubLookup, fromGitHubEvents, fromGitHubIssue, fromGitHubPull, gitHubForge,
} from "../scripts/factory/forge/github.ts";
import {
  memoryForge, MemoryForgeCrash, type MemoryForge, type MemoryForgeOptions, type MemoryItem,
} from "../scripts/factory/forge/memory.ts";
import type { Forge, ForgeEffect, LabelEvent, Note } from "../scripts/factory/forge/model.ts";
import { main as decisionsSweep } from "../scripts/factory/decisions.ts";
import { blockedLabel, loadConfig, resolveRole, roleLogin } from "../scripts/factory/config.mjs";
import { signOwnerMergeNotice } from "../scripts/factory/owner-merge.ts";
import { failureFingerprint, technicalBlockNotice } from "../scripts/factory/block-report.ts";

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
  assert.deepEqual(fromGitHubLookup({ ok: false, issue: { state: "open" } }), { ok: false });
  assert.deepEqual(fromGitHubLookup({ ok: true }), { ok: true });
  assert.deepEqual(fromGitHubLookup({ ok: true, issue: { state: "closed" } }), { ok: true, item: { state: "closed", labels: [] } });
  assert.deepEqual(fromGitHubLookup({ ok: true, issue: { state: "weird", labels: [{ name: "x" }] } }), { ok: true, item: { state: "unknown", labels: ["x"] } });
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
  assert.deepEqual(forge.lookup(3), { ok: true, item: { state: "open", labels: [] } });
  assert.deepEqual(forge.lookup(44), { ok: false });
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
  const seeded = "2026-01-03T10:00:00.000Z";
  const forge = memoryForge([
    { number: 1, state: "open", labels: ["a"], isChange: false, notes: [{ id: 9, body: "x", author: "u", createdAt: seeded }], labelEvents: [] },
    { number: 2, state: "closed", labels: ["a"], isChange: false, notes: [], labelEvents: [] },
    { number: 3, state: "open", labels: [], isChange: true, notes: [], labelEvents: [] },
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
  forge.apply(1, { type: "comment", body: "again" });
  const ids = [...events.map(event => event.id), ...forge.notes(1).slice(-2).map(note => note.id!)];
  assert.ok(ids.every((id, index) => index === 0 || id > ids[index - 1]!), "ids increase");
  assert.ok(ids[0]! > 9, "ids never reuse seeded ones");
  const times = [...events.map(event => event.at), ...forge.notes(1).slice(-2).map(note => note.createdAt)];
  assert.ok(times.every((at, index) => index === 0 || at > times[index - 1]!), "timestamps increase");
  const stored = { notes: forge.items.get(1)!.notes.length, events: forge.items.get(1)!.labelEvents.length };
  forge.notes(1).push({ body: "leak", author: "x", createdAt: "t" });
  forge.labelEvents(1).push({ id: 0, kind: "added", label: "leak", at: "t" });
  assert.equal(forge.items.get(1)!.notes.length, stored.notes, "notes() returns a copy");
  assert.equal(forge.items.get(1)!.labelEvents.length, stored.events, "labelEvents() returns a copy");
  assert.deepEqual(forge.lookup(99), { ok: false });
  assert.deepEqual(forge.lookup(2), { ok: true, item: { state: "closed", labels: ["a"] } });
  forge.lookup(2).item!.labels.push("leak");
  assert.deepEqual(forge.items.get(2)!.labels, ["a"], "lookup() returns a copy");
  assert.throws(() => forge.changeFacts(1), /no Change facts/);
  assert.throws(() => forge.changeFacts(3), /no Change facts/, "a Change without recorded facts is unreadable");
  forge.item(1).labels.push("leak");
  assert.deepEqual(forge.item(1).labels, ["b"], "item() returns a copy");
});

test("memory forge: labels on any item exist, unknown items are not listed, facts need a Change", () => {
  const forge = memoryForge([
    { number: 1, state: "open", labels: [], isChange: false, notes: [], labelEvents: [], change: { head: "x" } },
    { number: 2, state: "unknown", labels: ["z"], isChange: true, notes: [], labelEvents: [], change: { head: "y" } },
  ], { actor: "bot", now: clock() });
  forge.apply(1, { type: "addLabel", label: "z" });
  assert.deepEqual(forge.item(1).labels, ["z"], "a label carried by another item exists in the repository");
  assert.deepEqual(forge.listOpenWithAnyLabel(["z"]).map(item => item.number), [1], "an unknown-state item is not open");
  assert.throws(() => forge.changeFacts(1), /no Change facts/, "an Issue has no Change facts even if recorded");
  const facts = forge.changeFacts(2);
  facts.head = "leak";
  assert.equal(forge.changeFacts(2).head, "y", "changeFacts() returns a copy");
  forge.apply(404, { type: "createLabel", label: "repo-wide" });
  forge.apply(1, { type: "addLabel", label: "repo-wide" });
  assert.ok(forge.item(1).labels.includes("repo-wide"), "creating a label needs no item");
});

test("memory forge crashes before or after the write, as asked", () => {
  const seed = (): MemoryItem[] => [{ number: 1, state: "open", labels: [], isChange: false, notes: [], labelEvents: [] }];
  const before = memoryForge(seed(), { actor: "bot", now: clock(), crashBeforeApply: 1 });
  assert.throws(() => before.apply(1, { type: "comment", body: "x" }), MemoryForgeCrash);
  assert.equal(before.applied.length, 0);
  assert.equal(before.items.get(1)!.notes.length, 0, "nothing landed");
  const after = memoryForge(seed(), { actor: "bot", now: clock(), crashAfterApply: 1 });
  assert.throws(() => after.apply(1, { type: "comment", body: "x" }), MemoryForgeCrash);
  assert.equal(after.applied.length, 1);
  assert.equal(after.items.get(1)!.notes.length, 1, "the write landed before the failure");
});

test("memory forge seeds ids and its clock from label events too", () => {
  const forge = memoryForge([{
    number: 1, state: "open", labels: [], isChange: false, notes: [],
    labelEvents: [{ id: 900, kind: "added", label: "q", at: "2026-01-03T10:59:59.000Z" }],
  }], { actor: "bot", now: clock() });
  forge.apply(1, { type: "comment", body: "x" });
  assert.equal(forge.notes(1)[0]!.id, 901);
  const late = memoryForge([{
    number: 1, state: "open", labels: [], isChange: false, notes: [],
    labelEvents: [{ id: 1, kind: "added", label: "q", at: "2026-01-03T12:00:00.000Z" }],
  }], { actor: "bot", now: clock() });
  assert.throws(() => late.apply(1, { type: "comment", body: "x" }), /earlier than/);
});

test("memory forge accepts a tied timestamp but refuses one that goes back", () => {
  const stamps = ["2026-01-03T11:00:00.000Z", "2026-01-03T11:00:00.000Z", "2026-01-03T10:59:59.000Z"];
  const forge = memoryForge([{ number: 1, state: "open", labels: [], isChange: false, notes: [], labelEvents: [] }],
    { actor: "bot", now: () => stamps.shift()! });
  forge.apply(1, { type: "comment", body: "x" });
  forge.apply(1, { type: "comment", body: "y" });
  assert.throws(() => forge.apply(1, { type: "comment", body: "z" }), /earlier than/);
});

test("memory forge refuses a clock that goes back past existing data", () => {
  const forge = memoryForge([
    { number: 1, state: "open", labels: [], isChange: false, notes: [{ id: 1, body: "x", author: "u", createdAt: "2026-01-03T12:00:00.000Z" }], labelEvents: [] },
  ], { actor: "bot", now: clock() });
  assert.throws(() => forge.apply(1, { type: "comment", body: "y" }), /earlier than/);
});

test("memory forge rejects blank comments and unknown items, and appends events in order", () => {
  const forge = memoryForge([{
    number: 1, state: "open", labels: [], isChange: false, notes: [],
    labelEvents: [{ id: 5, kind: "added", label: "q", at: "2026-01-03T10:00:00.000Z" }],
  }], { actor: "bot", now: clock(), labels: ["r"] });
  assert.throws(() => forge.apply(1, { type: "comment", body: "  \n" }), /blank/);
  assert.throws(() => forge.item(404), /no item #404/);
  assert.throws(() => forge.apply(404, { type: "comment", body: "x" }), /no item #404/);
  forge.apply(1, { type: "addLabel", label: "r" });
  assert.deepEqual(forge.labelEvents(1).map(event => [event.id, event.kind, event.label]), [[5, "added", "q"], [6, "added", "r"]]);
});

test("a targeted sweep on a missing item fails loudly", () => {
  assert.throws(() => sweep(forgeFor({}), [], { FACTORY_DECISION_TARGET: "404" }), /no item #404/);
});

test("a blocker of unknown state gets the plain held notice, never the open-blocker escalation", () => {
  for (const labels of [[held, "needs-human"], [held]]) {
    const unknown = forgeFor({ blocker: "unknown", labels });
    sweep(unknown);
    assert.deepEqual(unknown.applied.map(entry => entry.effect.type), ["comment"], labels.join(","));
    assert.ok(unknown.items.get(59)!.notes.at(-1)!.body.startsWith("<!-- factory:decision:501 -->\n"), labels.join(","));
    assert.equal(notesMatching(unknown, "factory:blocker-waiting").length, 0, labels.join(","));
  }
  const open = forgeFor({ blocker: "open", labels: [held] });
  sweep(open);
  assert.deepEqual(open.applied.map(entry => entry.effect.type), ["comment", "addLabel"], "an open blocker escalates instead");
});

// ── The decisions sweep on the memory forge ───────────────────────────────

// The sweep sees only this env, so config, labels and roles come from the
// committed factory.yaml rather than the developer's shell. (Role logins
// inside owner-merge.ts still resolve from the process; see decisions.ts.)
const sweepEnv: Record<string, string> = { GITHUB_OUTPUT: devNull, FACTORY_OWNER: "owner", GITHUB_REPOSITORY: "owner/repo" };
const sweepConfig = loadConfig(undefined, sweepEnv);
const owner = sweepConfig.owner;
const janitor = resolveRole(sweepConfig, "janitor").login;
const held = blockedLabel(sweepEnv);
const pendingLabel = "factory:resume-pending";
const parkedAt = "2026-01-03T10:00:00.000Z";
const resumeAt = "2026-01-03T10:30:00.000Z";

interface Scenario {
  blocker?: "open" | "closed" | "unknown" | "missing";
  blockerLabels?: string[];
  /** The label the factory holds with; defaults to the deployment's blocked label. */
  hold?: string;
  labels?: string[];
  state?: MemoryItem["state"];
  notes?: MemoryItem["notes"];
  change?: MemoryItem["change"];
  parked?: boolean;
  /** Extra repository labels that exist before the sweep. */
  repoLabels?: string[];
}

/** Item #59 held by the factory, optionally parked on blocker #44. */
function world(scenario: Scenario = {}): MemoryItem[] {
  const hold = scenario.hold ?? held;
  const labels = scenario.labels ?? [hold, "needs-human"];
  const items: MemoryItem[] = [{
    number: 59, state: scenario.state ?? "open", labels, isChange: Boolean(scenario.change),
    ...(scenario.change ? { change: scenario.change } : {}),
    labelEvents: [{ id: 501, kind: "added", label: labels.find(label => label !== pendingLabel) ?? hold, at: parkedAt }],
    notes: [
      ...(scenario.parked === false ? [] : [{ id: 1, body: "<!-- factory:blocked-by:#44 -->\nParked.", author: janitor, createdAt: parkedAt }]),
      ...(scenario.notes ?? []),
    ],
  }];
  if (scenario.blocker && scenario.blocker !== "missing") {
    items.push({ number: 44, state: scenario.blocker, labels: scenario.blockerLabels ?? [], isChange: false, labelEvents: [], notes: [] });
  }
  return items;
}

const options = (scenario: Scenario, extra: Partial<MemoryForgeOptions> = {}): MemoryForgeOptions =>
  ({ actor: janitor, now: clock(), labels: ["needs-human", "ready-for-agent", scenario.hold ?? held, ...(scenario.repoLabels ?? [])], ...extra });
const forgeFor = (scenario: Scenario, extra: Partial<MemoryForgeOptions> = {}) =>
  memoryForge(world(scenario), options(scenario, extra));
const sweep = (forge: Forge, flags: string[] = [], env: Record<string, string> = {}) =>
  decisionsSweep(forge, ["node", "decisions.ts", ...flags], { ...sweepEnv, ...env });
const summary = (forge: MemoryForge) => ({
  labels: [...forge.items.get(59)!.labels].sort(),
  notes: forge.items.get(59)!.notes.map(note => note.body).sort(),
});
const notesMatching = (forge: MemoryForge, text: string) =>
  forge.items.get(59)!.notes.filter(note => note.body.includes(text));
const ownerResume = { id: 2, body: "/factory resume", author: owner, createdAt: resumeAt };

test("sweep resumes an Issue whose blocker closed, then goes quiet", () => {
  const forge = forgeFor({ blocker: "closed" });
  assert.equal(sweep(forge), "resumed=true");
  assert.deepEqual(summary(forge).labels, []);
  assert.equal(notesMatching(forge, "<!-- factory:unblocked:44 -->").length, 1);
  const before = forge.applied.length;
  assert.equal(sweep(forge), "resumed=false");
  assert.equal(forge.applied.length, before, "a second sweep must not write again");
});

test("sweep honours a deployment's custom blocked label from the injected env", () => {
  const custom = { FACTORY_BLOCKED_LABEL: "custom:held" };
  const forge = forgeFor({ blocker: "closed", hold: "custom:held" });
  assert.equal(sweep(forge, [], custom), "resumed=true");
  assert.deepEqual(summary(forge).labels, []);
  const ignored = forgeFor({ blocker: "closed", hold: "custom:held", labels: ["custom:held"] });
  assert.equal(sweep(ignored), "resumed=false", "without the override the custom label is not a hold");
  assert.equal(ignored.applied.length, 0);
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
  assert.match(waiting[0]!.body, new RegExp(`@${owner} blocker #44 no longer carries`));
  sweep(forge);
  assert.equal(notesMatching(forge, "factory:blocker-waiting:44").length, 1);
});

test("sweep names the waiting label an open blocker carries", () => {
  const forge = forgeFor({ blocker: "open", blockerLabels: ["ready-for-agent", "needs-human"], labels: [held] });
  sweep(forge);
  assert.match(notesMatching(forge, "factory:blocker-waiting:44")[0]!.body, /now carries `needs-human`/);
});

test("sweep posts a needs-human Change's notice with its facts, once", () => {
  const forge = forgeFor({ parked: false, labels: ["needs-human"], change: { head: "abcdef1234567890", base: "main", mergeable: "true" } });
  sweep(forge);
  const notice = notesMatching(forge, "<!-- factory:decision:501 -->");
  assert.equal(notice.length, 1);
  assert.match(notice[0]!.body, /head abcdef1 into main, mergeable=true/);
  sweep(forge);
  assert.equal(notesMatching(forge, "<!-- factory:decision:501 -->").length, 1);
});

test("sweep fetches facts lazily for a Change held by the blocked label", () => {
  // Not owner-merge eligible (the hold is not needs-human), so only the lazy read supplies the facts.
  const forge = forgeFor({ parked: false, labels: [held], change: { head: "1234567abcdef", base: "release", mergeable: "false" } });
  sweep(forge);
  assert.match(notesMatching(forge, "<!-- factory:decision:501 -->")[0]!.body, /head 1234567 into release, mergeable=false/);
});

test("a targeted sweep leaves a closed or unknown item alone", () => {
  for (const state of ["closed", "unknown"] as const) {
    const forge = forgeFor({ blocker: "closed", state });
    assert.equal(sweep(forge, [], { FACTORY_DECISION_TARGET: "59" }), "resumed=false", state);
    assert.equal(forge.applied.length, 0, state);
  }
});

test("a targeted owner resume marks the item pending, and completion clears it only once unheld", () => {
  const targeted = forgeFor({ blocker: "open", notes: [ownerResume] });
  assert.equal(sweep(targeted, [], { FACTORY_DECISION_TARGET: "59" }), "resumed=true");
  assert.deepEqual(summary(targeted).labels, [pendingLabel]);
  assert.equal(sweep(targeted, ["--complete"], { FACTORY_DECISION_TARGET: "59" }), "resumed=false");
  assert.deepEqual(summary(targeted).labels, []);

  const reheld = forgeFor({ labels: [pendingLabel, held] }, { labels: [pendingLabel, held] });
  sweep(reheld, ["--complete"], { FACTORY_DECISION_TARGET: "59" });
  assert.deepEqual(summary(reheld).labels, [held, pendingLabel].sort(), "a re-held item keeps its pending mark");
  assert.equal(reheld.applied.length, 0);
});

test("pick mode never writes and lists targets in order", () => {
  const items = [
    { ...world({ blocker: "open", notes: [ownerResume] })[0]!, number: 61 },
    ...world({ blocker: "open", notes: [ownerResume] }),
  ];
  const forge = memoryForge(items, options({}));
  assert.equal(sweep(forge, ["--pick"]), "targets=[59,61]");
  assert.equal(forge.applied.length, 0);
});

test("pending mode reads no Change facts", () => {
  const forge = forgeFor({ parked: false, labels: ["needs-human", pendingLabel], change: { head: "abc" } }, { labels: [pendingLabel] });
  let reads = 0;
  const spy: Forge = { ...forge, changeFacts: (number) => { reads += 1; return forge.changeFacts(number); } };
  sweep(spy, ["--pending"]);
  assert.equal(reads, 0);
});

test("a Change whose owner-merge notice is already signed is neither picked nor re-notified", () => {
  // The eager facts read is what recognises the notice: pick mode never takes the lazy one.
  const head = "a".repeat(40);
  const env = { FACTORY_APP_KEY: "fixture-key", GITHUB_REPOSITORY: "owner/repo" };
  const marker = signOwnerMergeNotice(head, [], owner, { repo: "owner/repo", number: 59, key: env.FACTORY_APP_KEY });
  assert.ok(marker);
  const scenario: Scenario = {
    parked: false, labels: ["needs-human"], change: { head },
    // owner-merge.ts resolves the merger from the process, not the injected env.
    notes: [{ id: 2, body: `${marker}\nOwner merge required`, author: roleLogin("merger"), createdAt: resumeAt }],
  };
  const picked = forgeFor(scenario);
  assert.equal(sweep(picked, ["--pick"], env), "targets=[]");
  const written = forgeFor(scenario);
  sweep(written, [], env);
  assert.equal(written.applied.length, 0);
  const otherKey = forgeFor(scenario);
  assert.equal(sweep(otherKey, ["--pick"], { ...env, FACTORY_APP_KEY: "another-key" }), "targets=[59]",
    "a notice signed with another key is not recognised");
});

test("the sweep validates its target and completion arguments", () => {
  for (const target of ["0", "abc", "-1"]) {
    assert.throws(() => sweep(forgeFor({}), [], { FACTORY_DECISION_TARGET: target }), /positive issue number/, target);
  }
  assert.throws(() => sweep(forgeFor({}), ["--complete"]), /requires FACTORY_DECISION_TARGET/);
});

test("a custom ready label and a custom blocked label on the blocker reach the plan", () => {
  const env = { FACTORY_READY_LABEL: "agent:go", FACTORY_BLOCKED_LABEL: "custom:held" };
  // The blocker carries the custom ready label, so only the custom hold makes it wait.
  const forge = forgeFor({ blocker: "open", hold: "custom:held", labels: ["custom:held"], blockerLabels: ["agent:go", "custom:held"] });
  sweep(forge, [], env);
  const waiting = notesMatching(forge, "factory:blocker-waiting:44");
  assert.equal(waiting.length, 1);
  assert.ok(waiting[0]!.body.startsWith(`<!-- factory:blocker-waiting:44:${failureFingerprint("custom:held")} -->`),
    "the reasons are exactly the custom hold, with no missing-ready-label");
});

test("a blocker carrying only the custom ready label does not make the item wait", () => {
  const scenario: Scenario = { blocker: "open", labels: [held], blockerLabels: ["agent:go"] };
  const ready = forgeFor(scenario);
  sweep(ready, [], { FACTORY_READY_LABEL: "agent:go" });
  assert.equal(ready.applied.length, 0);
  const defaultReady = forgeFor(scenario);
  sweep(defaultReady);
  assert.equal(notesMatching(defaultReady, "factory:blocker-waiting:44").length, 1, "without the override it is missing the ready label");
});

test("a technical retry names the runtime pin from the injected env", () => {
  const pin = "d".repeat(40);
  const forge = forgeFor({
    parked: false, labels: [held, "ready-for-agent"],
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed.", pin), author: resolveRole(sweepConfig, "repairer").login, createdAt: parkedAt }],
  });
  assert.equal(sweep(forge, [], { FACTORY_RUNTIME_SHA: pin }), "resumed=true");
  const retry = notesMatching(forge, "factory:technical-retry:501:");
  assert.equal(retry.length, 1);
  assert.match(retry[0]!.body, new RegExp(`^<!-- factory:technical-retry:501:${pin}:[a-f0-9]{16} -->\\nRetrying technical failure [a-f0-9]{16} on runtime ${pin}\\.`));
});

test("a held plain Issue's notice reads no Change facts", () => {
  const forge = forgeFor({ parked: false, labels: [held] });
  let reads = 0;
  const spy: Forge = { ...forge, changeFacts: (number) => { reads += 1; return forge.changeFacts(number); } };
  sweep(spy);
  assert.equal(notesMatching(forge, "<!-- factory:decision:501 -->").length, 1);
  assert.equal(reads, 0);
});

test("a write sweep reports a resume even when a later item does not resume", () => {
  const items = [
    ...world({ blocker: "closed" }),
    { ...world({ parked: false, labels: [held] })[0]!, number: 70 },
  ];
  const forge = memoryForge(items, options({}));
  assert.equal(sweep(forge), "resumed=true");
});

/** Wrap a forge so a test can count the sweep's optional reads. */
function counting(forge: MemoryForge) {
  const reads = { changeFacts: 0, blocker: 0 };
  const spy: Forge = {
    ...forge,
    changeFacts: number => { reads.changeFacts += 1; return forge.changeFacts(number); },
    lookup: number => { reads.blocker += 1; return forge.lookup(number); },
  };
  return { spy, reads };
}

test("the sweep reads blockers and Change facts only when the plan can use them", () => {
  const facts = { head: "abcdef1234567890", base: "main" };
  const cases: Array<{ name: string; scenario: Scenario; changeFacts: number; blocker: number }> = [
    // No park marker: nothing to look up.
    { name: "no blocker", scenario: { parked: false, labels: [held] }, changeFacts: 0, blocker: 0 },
    // Blocked-label hold: not owner-merge eligible, so only the lazy read for the notice.
    { name: "blocked-label Change", scenario: { parked: false, labels: [held], change: facts }, changeFacts: 1, blocker: 0 },
    // needs-human hold: the eager read decides owner-merge; the notice reuses it and re-reads once.
    { name: "needs-human Change", scenario: { parked: false, labels: ["needs-human"], change: facts }, changeFacts: 2, blocker: 0 },
    // An owner decision resumes the Change; no notice, no facts.
    { name: "owner decision", scenario: { parked: false, labels: ["needs-human"], change: facts, notes: [ownerResume] }, changeFacts: 0, blocker: 0 },
    // Open blocker without a decision short-circuits before any facts read.
    { name: "open blocker", scenario: { blocker: "open", labels: ["needs-human", held], change: facts }, changeFacts: 0, blocker: 1 },
    // Unreachable blocker without a decision short-circuits too.
    { name: "deleted blocker", scenario: { blocker: "missing", labels: ["needs-human", held], change: facts }, changeFacts: 0, blocker: 1 },
    // Pending and not unblocked: the blocker branch does not apply, so the eager read runs, then the notice re-reads.
    { name: "pending on open blocker", scenario: { blocker: "open", labels: ["needs-human", held, pendingLabel], change: facts }, changeFacts: 2, blocker: 1 },
  ];
  for (const { name, scenario, changeFacts, blocker } of cases) {
    const { spy, reads } = counting(forgeFor(scenario, { labels: [pendingLabel] }));
    sweep(spy);
    assert.deepEqual(reads, { changeFacts, blocker }, name);
  }
});

test("a targeted sweep ignores an open item that carries no tracked label", () => {
  const forge = forgeFor({ parked: false, labels: ["ready-for-agent"], notes: [ownerResume] });
  assert.equal(sweep(forge, [], { FACTORY_DECISION_TARGET: "59" }), "resumed=false");
  assert.equal(forge.applied.length, 0);
});

test("pick targets sort numerically", () => {
  const items = [
    { ...world({ parked: false, labels: [held] })[0]!, number: 10 },
    { ...world({ parked: false, labels: [held] })[0]!, number: 9 },
  ];
  assert.equal(sweep(memoryForge(items, options({})), ["--pick"]), "targets=[9,10]");
});

test("--complete wins over other mode flags", () => {
  const forge = forgeFor({ labels: [pendingLabel] }, { labels: [pendingLabel] });
  assert.equal(sweep(forge, ["--pick", "--pending", "--complete"], { FACTORY_DECISION_TARGET: "59" }), "resumed=false");
  assert.deepEqual(summary(forge).labels, []);
  const pending = forgeFor({ parked: false, labels: [pendingLabel] }, { labels: [pendingLabel] });
  assert.equal(sweep(pending, ["--pick", "--pending"]), "resumed=false", "--pending wins over --pick");
});

test("the target must be a whole positive number", () => {
  assert.throws(() => sweep(forgeFor({}), [], { FACTORY_DECISION_TARGET: "59abc" }), /positive issue number/);
});

test("a park marker from before the last hold removal does not apply to a new hold", () => {
  for (const removedAt of ["2026-01-03T10:10:00.000Z", "2026-01-03T10:00:00.000Z"]) {
    const items: MemoryItem[] = [
      {
        number: 59, state: "open", labels: [held], isChange: false,
        labelEvents: [
          { id: 501, kind: "added", label: held, at: parkedAt },
          { id: 502, kind: "removed", label: held, at: removedAt },
          { id: 503, kind: "added", label: held, at: "2026-01-03T10:20:00.000Z" },
        ],
        notes: [{ id: 1, body: "<!-- factory:blocked-by:#44 -->\nParked.", author: janitor, createdAt: parkedAt }],
      },
      { number: 44, state: "closed", labels: [], isChange: false, labelEvents: [], notes: [] },
    ];
    const forge = memoryForge(items, options({}));
    assert.equal(sweep(forge), "resumed=false", `removal at ${removedAt}`);
    assert.ok(forge.items.get(59)!.labels.includes(held));
  }
});

test("only a writer's decision marker counts as the owner already being told", () => {
  const forge = forgeFor({ parked: false, labels: [held], notes: [{ id: 2, body: "<!-- factory:decision:501 -->", author: "stranger", createdAt: resumeAt }] });
  sweep(forge);
  assert.equal(notesMatching(forge, "<!-- factory:decision:501 -->").filter(note => note.author === janitor).length, 1);
});

test("only the owner's /factory resume is a decision", () => {
  const forge = forgeFor({ blocker: "open", notes: [{ ...ownerResume, author: "github-actions[bot]" }] });
  assert.equal(sweep(forge), "resumed=false");
  assert.ok(forge.items.get(59)!.labels.includes(held));
  const injectedOwner = forgeFor({ blocker: "open", notes: [{ ...ownerResume, author: "someone-else" }] });
  assert.equal(sweep(injectedOwner, [], { FACTORY_OWNER: "someone-else" }), "resumed=true", "the owner comes from the injected env");
});

test("an item already waiting on a human is not re-picked for an open blocker", () => {
  const forge = forgeFor({ blocker: "open", labels: [held, "needs-human"] });
  assert.equal(sweep(forge, ["--pick"]), "targets=[]");
});

test("a technical retry removes the deployment's custom blocked label", () => {
  const custom = "custom:held";
  const forge = forgeFor({
    hold: custom, parked: false, labels: [custom, "ready-for-agent"],
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed."), author: resolveRole(sweepConfig, "repairer").login, createdAt: parkedAt }],
  });
  assert.equal(sweep(forge, [], { FACTORY_BLOCKED_LABEL: custom }), "resumed=true");
  assert.deepEqual(summary(forge).labels, ["ready-for-agent", pendingLabel].sort());
});

test("the runtime pin falls back to RUNTIME_SHA, including when FACTORY_RUNTIME_SHA is unbound", () => {
  const pin = "f".repeat(40);
  for (const env of [{ RUNTIME_SHA: pin }, { FACTORY_RUNTIME_SHA: "", RUNTIME_SHA: pin }] as Array<Record<string, string>>) {
    const forge = forgeFor({
      parked: false, labels: [held, "ready-for-agent"],
      notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed.", pin), author: resolveRole(sweepConfig, "repairer").login, createdAt: parkedAt }],
    });
    sweep(forge, [], env);
    assert.ok(notesMatching(forge, `<!-- factory:technical-retry:501:${pin}:`).length === 1, JSON.stringify(env));
  }
});

test("the sweep appends one output line per run to GITHUB_OUTPUT", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-forge-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const forge = forgeFor({ parked: false, labels: [] });
  sweep(forge, [], { GITHUB_OUTPUT: output });
  sweep(forge, ["--pick"], { GITHUB_OUTPUT: output });
  assert.equal(readFileSync(output, "utf8"), "resumed=false\ntargets=[]\n");
});

test("a Change notice without a head says so", () => {
  const forge = forgeFor({ parked: false, labels: ["needs-human"], change: { base: "main" } });
  sweep(forge);
  assert.match(notesMatching(forge, "<!-- factory:decision:501 -->")[0]!.body, /head \? into main, mergeable=unknown/);
});

test("a signed owner-merge notice does not silence a Change held by the blocked label", () => {
  const head = "a".repeat(40);
  const env = { FACTORY_APP_KEY: "fixture-key", GITHUB_REPOSITORY: "owner/repo" };
  const marker = signOwnerMergeNotice(head, [], owner, { repo: "owner/repo", number: 59, key: env.FACTORY_APP_KEY });
  const forge = forgeFor({
    parked: false, labels: [held], change: { head },
    notes: [{ id: 2, body: `${marker}\nOwner merge required`, author: roleLogin("merger"), createdAt: resumeAt }],
  });
  assert.equal(sweep(forge, ["--pick"], env), "targets=[59]");
});

const crashScenarios: Array<{ name: string; scenario: Scenario; flags?: string[]; env?: Record<string, string> }> = [
  { name: "closed blocker resume", scenario: { blocker: "closed" } },
  { name: "targeted closed blocker resume", scenario: { blocker: "closed" }, env: { FACTORY_DECISION_TARGET: "59" } },
  { name: "owner resume", scenario: { blocker: "open", notes: [ownerResume] } },
  { name: "targeted owner resume", scenario: { blocker: "open", notes: [ownerResume] }, env: { FACTORY_DECISION_TARGET: "59" } },
  { name: "targeted owner resume, pending label already exists", scenario: { blocker: "open", notes: [ownerResume], repoLabels: [pendingLabel] }, env: { FACTORY_DECISION_TARGET: "59" } },
  { name: "open blocker escalation", scenario: { blocker: "open", labels: [held] } },
  { name: "held Change notice", scenario: { parked: false, labels: ["needs-human"], change: { head: "abc1234", base: "main" } } },
  { name: "completion", scenario: { labels: [pendingLabel] }, flags: ["--complete"], env: { FACTORY_DECISION_TARGET: "59" } },
];

/** A clock that hands out every second twice, as GitHub's second-resolution stamps can. */
function tyingClock() {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 3, 11, 0, Math.floor(tick++ / 2))).toISOString();
}

for (const { name, scenario, flags, env } of crashScenarios) {
  for (const when of ["crashBeforeApply", "crashAfterApply"] as const) {
    for (const [clockName, makeClock] of [["strict clock", clock], ["tying clock", tyingClock]] as const) {
      test(`sweep converges after a crash at every effect (${when}, ${clockName}): ${name}`, () => {
        const clean = forgeFor(scenario, { now: makeClock() });
        sweep(clean, flags, env);
        const expected = summary(clean);
        assert.ok(clean.applied.length > 0, "scenario must plan at least one effect");
        for (let crashAt = 1; crashAt <= clean.applied.length; crashAt++) {
          const live = options(scenario, { [when]: crashAt, now: makeClock() });
          const forge = memoryForge(world(scenario), live);
          assert.throws(() => sweep(forge, flags, env), MemoryForgeCrash);
          delete live[when];
          sweep(forge, flags, env);
          assert.deepEqual(summary(forge), expected, `crash on effect ${crashAt}`);
        }
      });
    }
  }
}

// ── Round 6: pins from the fresh tester passes on 44a42d2 ─────────────────

const at = (minute: number, second = 0) => `2026-01-03T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
const repairerLogin = resolveRole(sweepConfig, "repairer").login;

test("github adapter keeps a conflicting pull's mergeable=false and lists items in host order", () => {
  assert.deepEqual(fromGitHubPull({ mergeable: false }), { mergeable: "false" });
  const forge = gitHubForge("owner/repo", (...args) => {
    const endpoint = args[1] ?? "";
    const numbers = endpoint.includes("labels=a&") ? [1, 2] : [3];
    return JSON.stringify([numbers.map(number => ({ number, state: "open", labels: [] }))]);
  });
  assert.deepEqual(forge.listOpenWithAnyLabel(["a", "b"]).map(item => item.number), [1, 2, 3]);
});

test("a conflicting Change's notice says mergeable=false", () => {
  const forge = forgeFor({ parked: false, labels: ["needs-human"], change: { head: "abcdef1", base: "main", mergeable: "false" } });
  sweep(forge);
  assert.match(notesMatching(forge, "<!-- factory:decision:501 -->")[0]!.body, /mergeable=false/);
});

test("memory forge: crashes fire on exactly the Nth write, and every landed write is logged", () => {
  const seed = (): MemoryItem[] => [{ number: 1, state: "open", labels: [], isChange: false, notes: [], labelEvents: [] }];
  const before = memoryForge(seed(), { actor: "bot", now: clock(), crashBeforeApply: 2 });
  before.apply(1, { type: "comment", body: "first" });
  assert.throws(() => before.apply(1, { type: "comment", body: "second" }), MemoryForgeCrash);
  assert.deepEqual(before.items.get(1)!.notes.map(note => note.body), ["first"]);
  assert.equal(before.applied.length, 1);
  before.apply(1, { type: "comment", body: "third" });
  assert.equal(before.applied.length, 2, "only the Nth write crashes");
  const after = memoryForge(seed(), { actor: "bot", now: clock(), crashAfterApply: 2 });
  after.apply(1, { type: "createLabel", label: "x" });
  assert.throws(() => after.apply(1, { type: "addLabel", label: "x" }), MemoryForgeCrash);
  assert.deepEqual(after.applied, [
    { number: 1, effect: { type: "createLabel", label: "x" } },
    { number: 1, effect: { type: "addLabel", label: "x" } },
  ]);
  after.apply(1, { type: "comment", body: "third" });
  assert.equal(after.applied.length, 3, "a later write does not crash");
});

test("memory forge: removals take the clock too, and the clock seed is the latest of several", () => {
  const stamps = ["2026-01-03T11:00:00.000Z", "2026-01-03T10:00:00.000Z"];
  const backwards = memoryForge([{ number: 1, state: "open", labels: ["a"], isChange: false, notes: [], labelEvents: [] }],
    { actor: "bot", now: () => stamps.shift()! });
  backwards.apply(1, { type: "comment", body: "x" });
  assert.throws(() => backwards.apply(1, { type: "removeLabel", label: "a" }), /earlier than/);
  const seeded = memoryForge([{
    number: 1, state: "open", labels: [], isChange: false,
    notes: [{ id: 1, body: "x", author: "u", createdAt: "2026-01-03T10:00:00.000Z" }, { id: 2, body: "y", author: "u", createdAt: "2026-01-03T12:00:00.000Z" }],
    labelEvents: [],
  }], { actor: "bot", now: clock() });
  assert.throws(() => seeded.apply(1, { type: "comment", body: "z" }), /earlier than/);
});

test("a targeted owner resume logs exactly the writes it made", () => {
  const forge = forgeFor({ blocker: "open", notes: [ownerResume] });
  sweep(forge, [], { FACTORY_DECISION_TARGET: "59" });
  assert.deepEqual(forge.applied.map(entry => [entry.number, entry.effect.type, "label" in entry.effect ? entry.effect.label : ""]), [
    [59, "createLabel", pendingLabel],
    [59, "addLabel", pendingLabel],
    [59, "comment", ""],
    [59, "removeLabel", held],
    [59, "removeLabel", "needs-human"],
  ]);
});

test("a blocked label equal to needs-human is removed once", () => {
  const forge = forgeFor({ blocker: "open", hold: "needs-human", labels: ["needs-human"], notes: [ownerResume] });
  assert.equal(sweep(forge, [], { FACTORY_BLOCKED_LABEL: "needs-human" }), "resumed=true");
  assert.deepEqual(summary(forge).labels, []);
});

test("FACTORY_RUNTIME_SHA wins over RUNTIME_SHA", () => {
  const pin = "1".repeat(40);
  const forge = forgeFor({
    parked: false, labels: [held, "ready-for-agent"],
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed.", pin), author: repairerLogin, createdAt: parkedAt }],
  });
  sweep(forge, [], { FACTORY_RUNTIME_SHA: pin, RUNTIME_SHA: "2".repeat(40) });
  assert.equal(notesMatching(forge, `<!-- factory:technical-retry:501:${pin}:`).length, 1);
});

test("the last hold removal, not the first, fences off old park markers", () => {
  const items: MemoryItem[] = [
    {
      number: 59, state: "open", labels: ["needs-human"], isChange: false,
      labelEvents: [
        { id: 501, kind: "added", label: held, at: at(0) },
        { id: 502, kind: "removed", label: held, at: at(5) },
        { id: 503, kind: "added", label: held, at: at(10) },
        { id: 504, kind: "removed", label: held, at: at(15) },
        { id: 505, kind: "added", label: "needs-human", at: at(20) },
      ],
      notes: [{ id: 1, body: "<!-- factory:blocked-by:#44 -->\nParked.", author: janitor, createdAt: at(12) }],
    },
    { number: 44, state: "closed", labels: [], isChange: false, labelEvents: [], notes: [] },
  ];
  const forge = memoryForge(items, options({}));
  assert.equal(sweep(forge), "resumed=false");
  assert.deepEqual(summary(forge).labels, ["needs-human"]);
});

test("only a writer's unblocked ack names the blocker", () => {
  const items: MemoryItem[] = [
    {
      number: 59, state: "open", labels: ["needs-human"], isChange: false,
      labelEvents: [
        { id: 501, kind: "added", label: held, at: at(0) },
        { id: 502, kind: "added", label: "needs-human", at: at(1) },
        { id: 503, kind: "removed", label: held, at: at(5) },
      ],
      notes: [
        { id: 1, body: "<!-- factory:blocked-by:#44 -->\nParked.", author: janitor, createdAt: at(0) },
        { id: 2, body: "<!-- factory:unblocked:44 -->\nBlocker #44 is closed.", author: janitor, createdAt: at(6) },
        { id: 3, body: "<!-- factory:unblocked:77 -->", author: "stranger", createdAt: at(7) },
      ],
    },
    { number: 44, state: "closed", labels: [], isChange: false, labelEvents: [], notes: [] },
    { number: 77, state: "open", labels: [], isChange: false, labelEvents: [], notes: [] },
  ];
  const forge = memoryForge(items, options({}));
  assert.equal(sweep(forge), "resumed=true", "the half-finished resume on #44 completes");
  assert.deepEqual(summary(forge).labels, []);
});

test("owner-merge eligibility follows the latest hold, not leftover labels", () => {
  const head = "a".repeat(40);
  const env = { FACTORY_APP_KEY: "fixture-key", GITHUB_REPOSITORY: "owner/repo" };
  const marker = signOwnerMergeNotice(head, [], owner, { repo: "owner/repo", number: 59, key: env.FACTORY_APP_KEY });
  const forge = memoryForge([{
    number: 59, state: "open", labels: ["needs-human", held], isChange: true, change: { head },
    labelEvents: [
      { id: 501, kind: "added", label: "needs-human", at: at(0) },
      { id: 502, kind: "added", label: held, at: at(5) },
    ],
    notes: [{ id: 1, body: `${marker}\nOwner merge required`, author: roleLogin("merger"), createdAt: at(1) }],
  }], options({}));
  assert.equal(sweep(forge, ["--pick"], env), "targets=[59]", "the newer blocked-label hold still needs its notice");
});

test("a technical hold being grilled is not retried", () => {
  const scenario = (labels: string[]): Scenario => ({
    parked: false, labels,
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed."), author: repairerLogin, createdAt: parkedAt }],
  });
  assert.equal(sweep(forgeFor(scenario([held, "ready-for-agent"]))), "resumed=true");
  const grilled = forgeFor(scenario([held, "ready-for-agent", "wayfinder:grilling"]), { labels: ["wayfinder:grilling"] });
  assert.equal(sweep(grilled), "resumed=false");
  assert.ok(grilled.items.get(59)!.labels.includes(held));
});

test("the blocker-waiting marker fingerprints the sorted reasons", () => {
  const forge = forgeFor({ blocker: "open", labels: [held], blockerLabels: ["ready-for-human", held] });
  sweep(forge);
  const reasons = ["ready-for-human", held, "missing-ready-label"].sort().join(",");
  assert.equal(notesMatching(forge, `<!-- factory:blocker-waiting:44:${failureFingerprint(reasons)} -->`).length, 1);
});

test("a held notice classifies the hold from the current cycle's report", () => {
  // A Change is never auto-retried, so the technical report only shapes the notice.
  const forge = forgeFor({
    parked: false, labels: [held], change: { head: "abc1234" },
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed."), author: repairerLogin, createdAt: parkedAt }],
  });
  sweep(forge);
  const notice = notesMatching(forge, "<!-- factory:decision:501 -->")[0]!.body;
  assert.match(notice, /<!-- factory:block:technical -->\n\*\*Technical recovery required\.\*\*/);
});

// ── Round 8: pins from the fresh tester passes on f4f7c2d ─────────────────

test("memory forge listings are snapshots with only the work-item fields", () => {
  const forge = memoryForge([{ number: 1, state: "open", labels: ["a"], isChange: false, notes: [], labelEvents: [] }],
    { actor: "bot", now: clock() });
  const [listed] = forge.listOpenWithAnyLabel(["a"]);
  forge.apply(1, { type: "removeLabel", label: "a" });
  assert.deepEqual(listed!.labels, ["a"]);
  assert.deepEqual(Object.keys(listed!).sort(), ["isChange", "labels", "number", "state"]);
});

test("memory forge is as strict on Changes as on Issues", () => {
  const forge = memoryForge([{ number: 1, state: "open", labels: [], isChange: true, notes: [], labelEvents: [] }],
    { actor: "bot", now: clock() });
  assert.throws(() => forge.apply(1, { type: "addLabel", label: "nope" }), /does not exist/);
  assert.throws(() => forge.apply(1, { type: "removeLabel", label: "nope" }), /lacks nope/);
  assert.throws(() => forge.apply(1, { type: "comment", body: "" }), /blank/);
});

test("memory forge leaves the item untouched when it rejects a write's timestamp", () => {
  const seeded = (): MemoryItem[] => [{
    number: 1, state: "open", labels: ["a"], isChange: false,
    notes: [{ id: 1, body: "x", author: "u", createdAt: "2026-01-03T12:00:00.000Z" }], labelEvents: [],
  }];
  for (const effect of [{ type: "addLabel", label: "a2" }, { type: "removeLabel", label: "a" }, { type: "comment", body: "y" }] as ForgeEffect[]) {
    const forge = memoryForge(seeded(), { actor: "bot", now: clock(), labels: ["a2"] });
    assert.throws(() => forge.apply(1, effect), /earlier than/, effect.type);
    const item = forge.items.get(1)!;
    assert.deepEqual([item.labels, item.labelEvents.length, item.notes.length, forge.applied.length], [["a"], 0, 1, 0], effect.type);
  }
});

test("a decision-kind hold gets the owner-input notice", () => {
  const forge = forgeFor({
    parked: false, labels: [held],
    notes: [{ id: 2, body: "<!-- factory:block:decision -->\nWhich API?", author: repairerLogin, createdAt: parkedAt }],
  });
  sweep(forge);
  assert.ok(notesMatching(forge, "<!-- factory:decision:501 -->")[0]!.body.startsWith("<!-- factory:decision:501 -->\n<!-- factory:block:decision -->\n"));
});

test("waiting labels on a blocker are listed comma-separated", () => {
  const forge = forgeFor({ blocker: "open", labels: [held], blockerLabels: ["ready-for-agent", "needs-human", held] });
  sweep(forge);
  assert.match(notesMatching(forge, "factory:blocker-waiting:44")[0]!.body, new RegExp(`now carries \`needs-human\`, \`${held}\`, so the picker`));
});

// ── Round 10: pins from the fresh tester passes on f6ab5f0 ────────────────

test("one Change's facts never appear on another Change's notice", () => {
  const changeA = { ...world({ parked: false, labels: ["needs-human"], change: { head: "abcdef1234567890", base: "release-a" } })[0]!, number: 10 };
  // #20 is a Change whose facts the host cannot return.
  const changeB: MemoryItem = { ...world({ parked: false, labels: ["needs-human"] })[0]!, number: 20, isChange: true };
  const forge = memoryForge([changeA, changeB], options({}));
  sweep(forge);
  const noticeB = forge.items.get(20)!.notes.find(note => note.body.startsWith("<!-- factory:decision:501 -->"))!.body;
  assert.doesNotMatch(noticeB, /release-a|abcdef1|State when this hold was posted/);
  assert.match(forge.items.get(10)!.notes.at(-1)!.body, /head abcdef1 into release-a/);
});

test("a stranger's unblocked ack neither resumes nor keeps a stale pending label", () => {
  const items = (): MemoryItem[] => [{
    number: 59, state: "open", labels: [pendingLabel], isChange: false,
    labelEvents: [
      { id: 501, kind: "added", label: held, at: at(0) },
      { id: 502, kind: "removed", label: held, at: at(5) },
    ],
    notes: [{ id: 1, body: "<!-- factory:unblocked:44 -->", author: "stranger", createdAt: at(6) }],
  }];
  const pendingRun = memoryForge(items(), options({ repoLabels: [pendingLabel] }));
  assert.equal(sweep(pendingRun, ["--pending"]), "resumed=false");
  const writeRun = memoryForge(items(), options({ repoLabels: [pendingLabel] }));
  sweep(writeRun);
  assert.deepEqual(summary(writeRun).labels, []);
});

test("memory forge logs and can crash after an upsert of an existing label", () => {
  const seed = (): MemoryItem[] => [{ number: 1, state: "open", labels: [], isChange: false, notes: [], labelEvents: [] }];
  const forge = memoryForge(seed(), { actor: "bot", now: clock(), labels: ["x"] });
  forge.apply(1, { type: "createLabel", label: "x" });
  assert.deepEqual(forge.applied, [{ number: 1, effect: { type: "createLabel", label: "x" } }]);
  const crashing = memoryForge(seed(), { actor: "bot", now: clock(), labels: ["x"], crashAfterApply: 1 });
  assert.throws(() => crashing.apply(1, { type: "createLabel", label: "x" }), MemoryForgeCrash);
  assert.equal(crashing.applied.length, 1);
});

test("the default GitHub runner runs gh with the injected env", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-gh-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  // getBuiltinModule works whether Node treats the extensionless script as CommonJS or ESM.
  writeFileSync(join(dir, "gh"), `#!${process.execPath}\nprocess.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.stdout.write("[]");\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const output = decisionsSweep(undefined, ["node", "decisions.ts", "--pick"], { ...sweepEnv, PATH: dir, GITHUB_REPOSITORY: "owner/repo" });
  assert.equal(output, "targets=[]");
  assert.match(readFileSync(log, "utf8"), /"repos\/owner\/repo\/issues\?state=open&labels=/);
});

// ── Round 11: pins from the fresh tester passes on 0cbd0e9 ────────────────

test("memory forge keeps items independent even when a fixture shares arrays", () => {
  const notes: Note[] = [];
  const labelEvents: LabelEvent[] = [];
  const forge = memoryForge([
    { number: 1, state: "open", labels: [], isChange: false, notes, labelEvents },
    { number: 2, state: "open", labels: [], isChange: false, notes, labelEvents },
  ], { actor: "bot", now: clock(), labels: ["a"] });
  forge.apply(1, { type: "comment", body: "x" });
  forge.apply(1, { type: "addLabel", label: "a" });
  assert.deepEqual([forge.notes(2), forge.labelEvents(2)], [[], []]);
});

test("memory forge numbers writes from 1 on an empty seed and returns deep copies", () => {
  const forge = memoryForge([{ number: 1, state: "open", labels: [], isChange: false, notes: [], labelEvents: [] }],
    { actor: "bot", now: clock(), labels: ["a"] });
  forge.apply(1, { type: "comment", body: "x" });
  forge.apply(1, { type: "addLabel", label: "a" });
  assert.deepEqual([forge.notes(1)[0]!.id, forge.labelEvents(1)[0]!.id], [1, 2]);
  forge.notes(1)[0]!.body = "leak";
  forge.labelEvents(1)[0]!.label = "leak";
  assert.deepEqual([forge.notes(1)[0]!.body, forge.labelEvents(1)[0]!.label], ["x", "a"]);
});

test("an item already pending is not re-marked by a retry or a targeted resume", () => {
  const retry = forgeFor({
    parked: false, labels: [held, "ready-for-agent", pendingLabel], repoLabels: [pendingLabel],
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed."), author: repairerLogin, createdAt: parkedAt }],
  });
  sweep(retry);
  assert.ok(retry.applied.some(entry => entry.effect.type === "comment"), "the retry ran");
  assert.ok(!retry.applied.some(entry => entry.effect.type === "createLabel" || entry.effect.type === "addLabel"));
  const resume = forgeFor({ blocker: "closed", labels: [held, "needs-human", pendingLabel], repoLabels: [pendingLabel] });
  sweep(resume, [], { FACTORY_DECISION_TARGET: "59" });
  assert.ok(!resume.applied.some(entry => entry.effect.type === "createLabel" || entry.effect.type === "addLabel"));
});

test("a half-finished unblock on a blocker that reopened stays parked", () => {
  const ack: Note = { id: 3, body: "<!-- factory:unblocked:44 -->\nBlocker #44 is closed.", author: janitor, createdAt: resumeAt };
  const reopened = forgeFor({ blocker: "open", blockerLabels: ["ready-for-agent"], labels: [held, pendingLabel], notes: [ack], repoLabels: [pendingLabel] });
  assert.equal(sweep(reopened, ["--pick"]), "targets=[]");
  sweep(reopened);
  assert.equal(reopened.applied.length, 0);
  const unknown = forgeFor({
    blocker: "unknown", labels: [held, pendingLabel, "ready-for-agent"], repoLabels: [pendingLabel],
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed."), author: repairerLogin, createdAt: parkedAt }, ack],
  });
  sweep(unknown);
  assert.equal(notesMatching(unknown, "factory:technical-retry").length, 0, "a parked item is never auto-retried");
});

// ── Round 12: pins from the fresh tester passes on 294f867 ────────────────

test("removing an unrelated label does not fence the park marker", () => {
  const forge = forgeFor({ blocker: "closed" }, { labels: ["priority"] });
  forge.items.get(59)!.labelEvents.push({ id: 502, kind: "removed", label: "priority", at: at(10) });
  assert.equal(sweep(forge), "resumed=true");
  assert.equal(notesMatching(forge, "<!-- factory:unblocked:44 -->").length, 1);
});

test("an unset runtime pin reads as unknown in the sweep", () => {
  const forge = forgeFor({
    parked: false, labels: [held, "ready-for-agent"],
    notes: [{ id: 2, body: technicalBlockNotice(owner, "Delivery failed.", "f".repeat(40)), author: repairerLogin, createdAt: parkedAt }],
  });
  sweep(forge, [], {});
  assert.equal(notesMatching(forge, "<!-- factory:technical-retry:501:unknown:").length, 1);
});

test("memory forge logs a no-op add without an event or id, and lists each item once", () => {
  const forge = memoryForge([{ number: 1, state: "open", labels: ["a", "b"], isChange: false, notes: [], labelEvents: [] }],
    { actor: "bot", now: clock() });
  forge.apply(1, { type: "addLabel", label: "a" });
  assert.deepEqual(forge.applied, [{ number: 1, effect: { type: "addLabel", label: "a" } }]);
  assert.equal(forge.labelEvents(1).length, 0);
  forge.apply(1, { type: "comment", body: "x" });
  assert.equal(forge.notes(1)[0]!.id, 1, "the no-op add used no id");
  assert.deepEqual(forge.listOpenWithAnyLabel(["a", "b"]).map(item => item.number), [1]);
});
