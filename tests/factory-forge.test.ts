import assert from "node:assert/strict";
import { devNull } from "node:os";
import { test } from "node:test";
import {
  fromGitHubBlocker, fromGitHubEvents, fromGitHubIssue, fromGitHubPull, gitHubForge,
} from "../scripts/factory/forge/github.ts";
import {
  memoryForge, MemoryForgeCrash, type MemoryForge, type MemoryForgeOptions, type MemoryItem,
} from "../scripts/factory/forge/memory.ts";
import type { Forge, ForgeEffect } from "../scripts/factory/forge/model.ts";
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
  assert.deepEqual(fromGitHubBlocker({ ok: false, issue: { state: "open" } }), { ok: false });
  assert.deepEqual(fromGitHubBlocker({ ok: true }), { ok: true });
  assert.deepEqual(fromGitHubBlocker({ ok: true, issue: { state: "closed" } }), { ok: true, item: { state: "closed", labels: [] } });
  assert.deepEqual(fromGitHubBlocker({ ok: true, issue: { state: "weird", labels: [{ name: "x" }] } }), { ok: true, item: { state: "unknown", labels: ["x"] } });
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
  assert.deepEqual(forge.blocker(2), { ok: true, item: { state: "closed", labels: ["a"] } });
  assert.throws(() => forge.changeFacts(1), /no Change facts/);
  assert.throws(() => forge.changeFacts(3), /no Change facts/, "a Change without recorded facts is unreadable");
  forge.item(1).labels.push("leak");
  assert.deepEqual(forge.item(1).labels, ["b"], "item() returns a copy");
});

test("memory forge refuses a clock that does not move past existing data", () => {
  const forge = memoryForge([
    { number: 1, state: "open", labels: [], isChange: false, notes: [{ id: 1, body: "x", author: "u", createdAt: "2026-01-03T12:00:00.000Z" }], labelEvents: [] },
  ], { actor: "bot", now: clock() });
  assert.throws(() => forge.apply(1, { type: "comment", body: "y" }), /not after/);
});

// ── The decisions sweep on the memory forge ───────────────────────────────

// The sweep sees only this env, so config, labels and roles come from the
// committed factory.yaml rather than the developer's shell. (Role logins
// inside owner-merge.ts still resolve from the process; see decisions.ts.)
const sweepEnv: Record<string, string> = { GITHUB_OUTPUT: devNull };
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
  ({ actor: janitor, now: clock(), labels: ["needs-human", "ready-for-agent", scenario.hold ?? held], ...extra });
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

const crashScenarios: Array<{ name: string; scenario: Scenario; flags?: string[]; env?: Record<string, string> }> = [
  { name: "closed blocker resume", scenario: { blocker: "closed" } },
  { name: "targeted closed blocker resume", scenario: { blocker: "closed" }, env: { FACTORY_DECISION_TARGET: "59" } },
  { name: "owner resume", scenario: { blocker: "open", notes: [ownerResume] } },
  { name: "targeted owner resume", scenario: { blocker: "open", notes: [ownerResume] }, env: { FACTORY_DECISION_TARGET: "59" } },
  { name: "open blocker escalation", scenario: { blocker: "open", labels: [held] } },
  { name: "held Change notice", scenario: { parked: false, labels: ["needs-human"], change: { head: "abc1234", base: "main" } } },
  { name: "completion", scenario: { labels: [pendingLabel] }, flags: ["--complete"], env: { FACTORY_DECISION_TARGET: "59" } },
];

for (const { name, scenario, flags, env } of crashScenarios) {
  for (const when of ["crashBeforeApply", "crashAfterApply"] as const) {
    test(`sweep converges after a crash at every effect (${when}): ${name}`, () => {
      const clean = forgeFor(scenario);
      sweep(clean, flags, env);
      const expected = summary(clean);
      assert.ok(clean.applied.length > 0, "scenario must plan at least one effect");
      for (let crashAt = 1; crashAt <= clean.applied.length; crashAt++) {
        const live = options(scenario, { [when]: crashAt });
        const forge = memoryForge(world(scenario), live);
        assert.throws(() => sweep(forge, flags, env), MemoryForgeCrash);
        delete live[when];
        sweep(forge, flags, env);
        assert.deepEqual(summary(forge), expected, `crash on effect ${crashAt}`);
      }
    });
  }
}
