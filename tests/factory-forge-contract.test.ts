import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitHubForge, type GhRunner } from "../scripts/factory/forge/github.ts";
import {
  fromGitLabItem, fromGitLabLabelEvents, fromGitLabNotes, fromGitLabState, gitLabForge, glabRunner, httpStatusOf, isoTimestamp,
  type GlabRunner,
} from "../scripts/factory/forge/gitlab.ts";
import { memoryForge } from "../scripts/factory/forge/memory.ts";
import type { Forge } from "../scripts/factory/forge/model.ts";
import { CONTRACT_ACTOR, contractSeed, forgeContract, type ContractSeed, type ForgeHarness, type SeedItem } from "./forge-contract.ts";
import { cleanEnv } from "./fixtures/clean-env.ts";

// ── Memory: seeded directly ────────────────────────────────────────────────

function ticker(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 3, 11, 0, tick++)).toISOString();
}

forgeContract("memory forge", seed => ({
  forge: memoryForge(
    // Memory sits behind the adapters: host system notes never reach it.
    seed.items.map(item => ({ ...item, notes: item.notes.filter(note => !note.system).map(({ system: _system, ...note }) => note) })),
    { actor: CONTRACT_ACTOR, now: ticker(), labels: seed.labels },
  ),
}));

// ── GitHub: an in-process `gh` that behaves like the host ──────────────────

const REPO = "owner/repo";

interface GitHubFake {
  runner: GhRunner;
  calls: string[][];
}

/** `gh` as the adapter sees it: REST payloads for reads, the CLI's own errors for failed writes. */
function githubFake(seed: ContractSeed): GitHubFake {
  const labels = new Set(seed.labels);
  let tick = 0;
  let nextId = 1000;
  const stamp = () => new Date(Date.UTC(2026, 0, 3, 11, 0, ++tick)).toISOString().replace(".000Z", "Z");
  const seconds = (at: string) => at.replace(".000Z", "Z");
  interface FakeItem {
    number: number;
    state: string;
    labels: string[];
    isChange: boolean;
    change: SeedItem["change"];
    comments: Array<{ id: number; body: string; user: { login: string }; created_at: string }>;
    events: Array<{ id: number; event: string; label?: { name: string }; created_at: string }>;
  }
  const items = new Map<number, FakeItem>(seed.items.map(item => [item.number, {
    number: item.number,
    state: item.state === "unknown" ? "weird" : item.state,
    labels: [...item.labels],
    isChange: item.isChange,
    change: item.change,
    comments: item.notes.filter(note => !note.system).map(note => ({
      id: note.id, body: note.body, user: { login: note.author }, created_at: seconds(note.createdAt),
    })),
    events: [
      // The timeline also carries events no workflow reads.
      { id: 300 + item.number, event: item.state === "closed" ? "closed" : "referenced", created_at: "2026-01-03T09:00:00Z" },
      ...item.labelEvents.map(event => ({
        id: event.id, event: event.kind === "added" ? "labeled" : "unlabeled", label: { name: event.label }, created_at: seconds(event.at),
      })),
    ],
  }]));
  const calls: string[][] = [];
  const issue = (number: number) => {
    const item = items.get(number);
    if (!item) throw new Error("HTTP 404");
    return item;
  };
  const payload = (item: FakeItem) => ({
    number: item.number, state: item.state, labels: item.labels.map(name => ({ name })), ...(item.isChange ? { pull_request: {} } : {}),
  });
  const read = (endpoint: string): unknown => {
    const [path, query = ""] = endpoint.split("?");
    const params = new URLSearchParams(query);
    const parts = path!.split("/");
    if (parts[0] === "issues" && parts.length === 1) {
      const wanted = params.get("labels")!;
      return [[...items.values()].filter(item => item.state === params.get("state") && item.labels.includes(wanted)).map(payload)];
    }
    const item = issue(Number(parts[1]));
    if (parts[0] === "issues" && parts.length === 2) return [payload(item)];
    if (parts[0] === "issues" && parts[2] === "comments") return [item.comments];
    if (parts[0] === "issues" && parts[2] === "events") return [item.events];
    if (parts[0] === "pulls" && item.isChange && item.change) {
      return [{ head: { sha: item.change.head }, base: { ref: item.change.base }, mergeable: item.change.mergeable ? true : null }];
    }
    throw new Error("HTTP 404");
  };
  const runner: GhRunner = (...args) => {
    calls.push(args);
    const [first, second, third] = args;
    if (first === "api" && second !== "--method") {
      assert.deepEqual(args.slice(2), ["--paginate", "--slurp"]);
      return JSON.stringify(read(second!.slice(`repos/${REPO}/`.length)));
    }
    if (first === "label" && second === "create") {
      labels.add(third!);
      return "";
    }
    if (first === "issue" && second === "edit") {
      const item = issue(Number(third));
      const label = args[args.indexOf("--add-label") + 1]!;
      if (!labels.has(label)) throw new Error(`label ${label} not found`);
      if (!item.labels.includes(label)) {
        item.labels.push(label);
        item.events.push({ id: ++nextId, event: "labeled", label: { name: label }, created_at: stamp() });
      }
      return "";
    }
    if (first === "issue" && second === "comment") {
      issue(Number(third)).comments.push({ id: ++nextId, body: args[args.indexOf("--body") + 1]!, user: { login: CONTRACT_ACTOR }, created_at: stamp() });
      return "";
    }
    if (first === "api" && second === "--method" && third === "DELETE") {
      const match = /^repos\/owner\/repo\/issues\/(\d+)\/labels\/(.+)$/.exec(args[3]!)!;
      const item = issue(Number(match[1]));
      const label = decodeURIComponent(match[2]!);
      if (!item.labels.includes(label)) throw new Error("HTTP 404");
      item.labels = item.labels.filter(existing => existing !== label);
      item.events.push({ id: ++nextId, event: "unlabeled", label: { name: label }, created_at: stamp() });
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { runner, calls };
}

forgeContract("github adapter", seed => ({ forge: gitHubForge(REPO, githubFake(seed).runner) }));

/** The forge calls the pre-port adapter issues for this fixed sequence. Do not edit to fit new code. */
const sequence = (forge: Forge): void => {
  forge.listOpenWithAnyLabel(["needs-human", "factory:blocked"]);
  forge.item(7);
  forge.lookup(404);
  forge.notes(7);
  forge.labelEvents(7);
  forge.changeFacts(8);
  forge.apply(7, { type: "createLabel", label: "factory:resume-pending" });
  forge.apply(7, { type: "addLabel", label: "factory:resume-pending" });
  forge.apply(7, { type: "removeLabel", label: "needs-human" });
  forge.apply(7, { type: "comment", body: "hello" });
};

test("github adapter: the argv for the shared sequence is the pre-port argv", () => {
  const fake = githubFake(contractSeed());
  sequence(gitHubForge(REPO, fake.runner));
  const read = (endpoint: string) => ["api", `repos/${REPO}/${endpoint}`, "--paginate", "--slurp"];
  assert.deepEqual(fake.calls, [
    read("issues?state=open&labels=needs-human&per_page=100"),
    read("issues?state=open&labels=factory%3Ablocked&per_page=100"),
    read("issues/7"),
    read("issues/404"),
    read("issues/7/comments?per_page=100"),
    read("issues/7/events?per_page=100"),
    read("pulls/8"),
    ["label", "create", "factory:resume-pending", "--repo", REPO, "--color", "d4c5f9", "--force"],
    ["issue", "edit", "7", "--repo", REPO, "--add-label", "factory:resume-pending"],
    ["api", "--method", "DELETE", `repos/${REPO}/issues/7/labels/needs-human`],
    ["issue", "comment", "7", "--repo", REPO, "--body", "hello"],
  ]);
});

// ── GitLab: the real `glab` runner against a stateful stub on PATH ─────────

const PROJECT = "group/project";
const OFFSET = 10_000;
const stubSource = new URL("./fixtures/glab-stub.mjs", import.meta.url);

type RawItem = Record<string, unknown> & { iid: number; notes: unknown[]; events: unknown[] };
interface StubState {
  project: string;
  labels: string[];
  issues: RawItem[];
  mrs: RawItem[];
  calls?: string[][];
  failures?: Array<{ contains: string; code: number; message?: string }>;
}
interface GitLabStub {
  runner: GlabRunner;
  env: NodeJS.ProcessEnv;
  state(): StubState;
  update(change: (state: StubState) => void): void;
  calls(): string[][];
  close(): void;
}

/** Instance-local offset on purpose: the adapter must return UTC. */
const local = (at: string) => new Date(Date.parse(at) + 2 * 3600 * 1000).toISOString().replace("Z", "+02:00");

function rawItem(item: SeedItem): RawItem {
  const state = item.isChange
    ? { open: "opened", closed: "merged", unknown: "locked" }[item.state]
    : { open: "opened", closed: "closed", unknown: "weird" }[item.state];
  return {
    // The global `id` differs from `iid` so an adapter that reads the wrong one fails.
    id: (item.isChange ? 9000 : 5000) + item.number,
    iid: item.number,
    state,
    labels: [...item.labels],
    ...(item.change ? {
      sha: item.change.head,
      target_branch: item.change.base,
      ...(item.change.mergeable ? { detailed_merge_status: item.change.mergeable } : {}),
    } : {}),
    // Newest first, as GitLab lists notes by default; events carry one with a deleted label.
    notes: item.notes.map(note => ({
      id: note.id, body: note.body, author: { username: note.author }, system: Boolean(note.system), created_at: local(note.createdAt),
    })).reverse(),
    events: [
      ...item.labelEvents.map(event => ({
        id: event.id, action: event.kind === "added" ? "add" : "remove", label: { name: event.label }, created_at: local(event.at),
      })).reverse(),
      ...(item.labelEvents.length ? [{ id: 199, action: "add", label: null, created_at: local("2026-01-03T09:00:00.000Z") }] : []),
    ],
  };
}

function glabStub(initial: StubState, extraEnv: NodeJS.ProcessEnv = {}): GitLabStub {
  const dir = mkdtempSync(join(tmpdir(), "mordecai-glab-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  copyFileSync(stubSource, join(bin, "glab"));
  chmodSync(join(bin, "glab"), 0o755);
  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify(initial));
  const env = cleanEnv({ ...extraEnv, PATH: `${bin}:${process.env.PATH ?? ""}`, GLAB_STUB_STATE: stateFile });
  const state = () => JSON.parse(readFileSync(stateFile, "utf8")) as StubState;
  return {
    runner: glabRunner(env),
    env,
    state,
    update(change) {
      const current = state();
      change(current);
      writeFileSync(stateFile, JSON.stringify(current));
    },
    calls: () => state().calls ?? [],
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const stubFor = (seed: ContractSeed): StubState => ({
  project: PROJECT,
  labels: [...seed.labels],
  issues: seed.items.filter(item => !item.isChange).map(rawItem),
  mrs: seed.items.filter(item => item.isChange).map(rawItem),
});

forgeContract("gitlab adapter (probe numbering)", (seed): ForgeHarness => {
  const stub = glabStub(stubFor(seed));
  return { forge: gitLabForge(PROJECT, stub.runner), close: stub.close };
});

forgeContract("gitlab adapter (changeOffset numbering)", (seed): ForgeHarness => {
  // The offset moves merge requests out of the Issue number range, so the shared
  // numbers 8, 10, 11, 12 are seeded as merge requests !8.. and exposed as +OFFSET.
  const stub = glabStub(stubFor(seed));
  const forge = gitLabForge(PROJECT, stub.runner, { changeOffset: OFFSET });
  const shifted = (number: number) => (seed.items.find(item => item.number === number)?.isChange ? number + OFFSET : number);
  const asHost = (number: number) => (number > OFFSET ? number - OFFSET : number);
  // Re-expose through the same one-number port the contract uses.
  return {
    close: stub.close,
    forge: {
      listOpenWithAnyLabel: labels => forge.listOpenWithAnyLabel(labels).map(item => ({ ...item, number: asHost(item.number) })),
      item: number => ({ ...forge.item(shifted(number)), number }),
      lookup: number => forge.lookup(shifted(number)),
      notes: number => forge.notes(shifted(number)),
      labelEvents: number => forge.labelEvents(shifted(number)),
      changeFacts: number => forge.changeFacts(shifted(number)),
      apply: (number, effect) => forge.apply(shifted(number), effect),
    },
  };
});


test("gitlab adapter: the argv for the shared sequence", () => {
  const stub = glabStub(stubFor(contractSeed()));
  try {
    sequence(gitLabForge(PROJECT, stub.runner));
    const at = `projects/group%2Fproject`;
    const page = "per_page=100&page=1";
    assert.deepEqual(stub.calls(), [
      ["api", `${at}/issues?state=opened&labels=needs-human&${page}`],
      ["api", `${at}/merge_requests?state=opened&labels=needs-human&${page}`],
      ["api", `${at}/issues?state=opened&labels=factory%3Ablocked&${page}`],
      ["api", `${at}/merge_requests?state=opened&labels=factory%3Ablocked&${page}`],
      // item(7): both number spaces are read, only a 404 means absent
      ["api", `${at}/issues/7`], ["api", `${at}/merge_requests/7`],
      // lookup(404): neither exists
      ["api", `${at}/issues/404`], ["api", `${at}/merge_requests/404`],
      ["api", `${at}/issues/7`], ["api", `${at}/merge_requests/7`],
      ["api", `${at}/issues/7/notes?sort=asc&order_by=created_at&${page}`],
      ["api", `${at}/issues/7`], ["api", `${at}/merge_requests/7`],
      ["api", `${at}/issues/7/resource_label_events?${page}`],
      ["api", `${at}/issues/8`], ["api", `${at}/merge_requests/8`],
      ["api", "--method", "POST", `${at}/labels`, "--raw-field", "name=factory:resume-pending", "--raw-field", "color=#d4c5f9"],
      ["api", `${at}/issues/7`], ["api", `${at}/merge_requests/7`],
      ["api", "--method", "PUT", `${at}/issues/7`, "--raw-field", "add_labels=factory:resume-pending"],
      ["api", `${at}/issues/7`], ["api", `${at}/merge_requests/7`],
      ["api", "--method", "PUT", `${at}/issues/7`, "--raw-field", "remove_labels=needs-human"],
      ["api", `${at}/issues/7`], ["api", `${at}/merge_requests/7`],
      ["api", "--method", "POST", `${at}/issues/7/notes`, "--raw-field", "body=hello"],
    ]);
  } finally {
    stub.close();
  }
});

// ── GitLab: number spaces ─────────────────────────────────────────────────

/** Issues #5, #6 and merge requests !5, !15: #5 and !5 share a number. */
function collidingSeed(): StubState {
  const make = (number: number, isChange: boolean, labels: string[]): SeedItem => ({
    number, state: "open", labels, isChange, notes: [], labelEvents: [],
    ...(isChange ? { change: { head: "e".repeat(40), base: "main", mergeable: "mergeable" } } : {}),
  });
  return {
    project: PROJECT,
    labels: ["needs-human"],
    issues: [make(5, false, ["needs-human"]), make(6, false, [])].map(rawItem),
    mrs: [make(5, true, ["needs-human"]), make(15, true, [])].map(rawItem),
  };
}
const writes = (stub: GitLabStub) => stub.calls().filter(call => call.includes("--method"));

test("gitlab adapter: a number that names an Issue and a merge request is refused, never guessed", () => {
  const stub = glabStub(collidingSeed());
  try {
    const forge = gitLabForge(PROJECT, stub.runner);
    assert.throws(() => forge.item(5), /both Issue #5 and merge request !5/);
    assert.deepEqual(forge.lookup(5), { ok: false }, "a tolerant read reports it unreadable");
    assert.throws(() => forge.notes(5), /both Issue #5/);
    assert.throws(() => forge.labelEvents(5), /both Issue #5/);
    assert.throws(() => forge.changeFacts(5), /both Issue #5/);
    for (const effect of [
      { type: "addLabel", label: "needs-human" }, { type: "removeLabel", label: "needs-human" }, { type: "comment", body: "x" },
    ] as const) assert.throws(() => forge.apply(5, effect), /both Issue #5/);
    assert.deepEqual(writes(stub), [], "an ambiguous number never writes");
    assert.deepEqual(stub.state().issues[0]!.labels, ["needs-human"]);
    assert.deepEqual(stub.state().mrs[0]!.labels, ["needs-human"]);
    // A number with one owner stays usable, and says which kind it is.
    assert.deepEqual(forge.item(6).ref, { kind: "issue", number: 6 });
    assert.deepEqual([forge.item(15).ref, forge.item(15).isChange], [{ kind: "change", number: 15 }, true]);
    assert.equal(forge.changeFacts(15).mergeable, "mergeable");
    assert.throws(() => forge.changeFacts(6), /Issue, not a merge request/);
    assert.throws(() => forge.item(99), /no Issue or merge request numbered 99/);
  } finally {
    stub.close();
  }
});

test("gitlab adapter: a listing in which two items share a number throws", () => {
  const stub = glabStub(collidingSeed());
  try {
    const forge = gitLabForge(PROJECT, stub.runner);
    assert.throws(() => forge.listOpenWithAnyLabel(["needs-human"]), /both Issue #5 and merge request !5/);
    assert.deepEqual(forge.listOpenWithAnyLabel(["no-such"]), []);
  } finally {
    stub.close();
  }
});

test("gitlab adapter: only a 404 means absent; any other failed probe aborts instead of guessing", () => {
  const stub = glabStub(collidingSeed());
  try {
    stub.update(state => { state.failures = [{ contains: "merge_requests/6", code: 500, message: "boom" }]; });
    const forge = gitLabForge(PROJECT, stub.runner);
    assert.throws(() => forge.item(6), /HTTP 500/, "item 6 would be the Issue, but the merge request probe failed");
    assert.deepEqual(forge.lookup(6), { ok: false });
    assert.throws(() => forge.apply(6, { type: "comment", body: "x" }), /HTTP 500/);
    assert.deepEqual(writes(stub), []);
  } finally {
    stub.close();
  }
});

test("gitlab adapter: changeOffset exposes merge request !m as m + offset, with no probing", () => {
  const stub = glabStub(collidingSeed());
  try {
    const forge = gitLabForge(PROJECT, stub.runner, { changeOffset: OFFSET });
    const issue = forge.item(5);
    const change = forge.item(OFFSET + 5);
    assert.deepEqual([issue.number, issue.isChange, issue.ref], [5, false, { kind: "issue", number: 5 }]);
    assert.deepEqual([change.number, change.isChange, change.ref], [OFFSET + 5, true, { kind: "change", number: 5 }]);
    assert.deepEqual(forge.listOpenWithAnyLabel(["needs-human"]).map(item => item.number), [5, OFFSET + 5]);
    stub.update(state => { state.calls = []; });
    forge.apply(OFFSET + 5, { type: "comment", body: "on the MR" });
    forge.apply(5, { type: "addLabel", label: "needs-human" });
    assert.deepEqual(stub.calls(), [
      ["api", "--method", "POST", "projects/group%2Fproject/merge_requests/5/notes", "--raw-field", "body=on the MR"],
      ["api", "--method", "PUT", "projects/group%2Fproject/issues/5", "--raw-field", "add_labels=needs-human"],
    ]);
    assert.deepEqual(stub.state().mrs[0]!.notes.length, 1);
    assert.deepEqual(stub.state().issues[0]!.notes.length, 0);
    assert.equal(forge.changeFacts(OFFSET + 5).head, "e".repeat(40));
    assert.throws(() => forge.changeFacts(5), /Issue, not a merge request/);
    assert.throws(() => forge.item(OFFSET), /names no item/);
    assert.deepEqual(forge.lookup(OFFSET + 99), { ok: false });
    stub.update(state => { state.issues.push(rawItem({ number: OFFSET + 1, state: "open", labels: ["needs-human"], isChange: false, notes: [], labelEvents: [] })); });
    assert.throws(() => forge.listOpenWithAnyLabel(["needs-human"]), /not below changeOffset/);
  } finally {
    stub.close();
  }
});

test("gitlab adapter: configuration is validated", () => {
  const never: GlabRunner = () => { throw new Error("must not run"); };
  assert.throws(() => gitLabForge(undefined, never, { env: {} }), /CI_PROJECT_PATH/);
  assert.throws(() => gitLabForge("  ", never, { env: { CI_PROJECT_PATH: "ignored" } }), /no project/);
  assert.throws(() => gitLabForge(PROJECT, never, { changeOffset: 100 }), /changeOffset/);
  assert.throws(() => gitLabForge(PROJECT, never, { changeOffset: 10_000.5 }), /changeOffset/);
  const forge = gitLabForge(PROJECT, never);
  for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => forge.item(bad), /positive item number/, String(bad));
});

test("gitlab adapter: the project comes from CI_PROJECT_PATH when not given", () => {
  const stub = glabStub(stubFor(contractSeed()));
  try {
    const forge = gitLabForge(undefined, stub.runner, { env: { CI_PROJECT_PATH: PROJECT } });
    assert.equal(forge.item(7).number, 7);
    assert.deepEqual(forge.lookup(7).ok, true);
    assert.ok(stub.calls().every(call => call.some(arg => arg.startsWith("projects/group%2Fproject/"))));
    const elsewhere = gitLabForge("other/project", stub.runner);
    assert.deepEqual(elsewhere.lookup(7), { ok: false }, "another project's numbers are not this project's");
  } finally {
    stub.close();
  }
});

// ── GitLab: host facts, paging and writes ─────────────────────────────────

test("gitlab adapter: states map explicitly and an unrecognised one is unknown, not closed", () => {
  assert.equal(fromGitLabState("issue", "opened"), "open");
  assert.equal(fromGitLabState("issue", "closed"), "closed");
  assert.equal(fromGitLabState("change", "opened"), "open");
  assert.equal(fromGitLabState("change", "closed"), "closed");
  assert.equal(fromGitLabState("change", "merged"), "closed");
  // `locked`: a merge in flight that can still fall back to `opened`; neither actionable nor finished.
  assert.equal(fromGitLabState("change", "locked"), "unknown");
  assert.equal(fromGitLabState("issue", "merged"), "unknown", "an Issue is never merged");
  assert.equal(fromGitLabState("issue", "weird"), "unknown");
  assert.equal(fromGitLabState("issue", undefined), "unknown");
  assert.deepEqual(fromGitLabItem({ iid: 3, state: "opened" }, "issue"), { number: 3, state: "open", labels: [], isChange: false, ref: { kind: "issue", number: 3 } });
  assert.deepEqual(fromGitLabItem({ iid: 3, state: "opened", labels: ["a", { name: "b" }] }, "change", 10_003).labels, ["a", "b"]);
});

test("gitlab adapter: timestamps normalise to UTC milliseconds, notes drop system notes, label events keep direction", () => {
  assert.equal(isoTimestamp("2026-01-03T12:00:00.000+02:00"), "2026-01-03T10:00:00.000Z");
  assert.equal(isoTimestamp("2026-01-03T10:00:00Z"), "2026-01-03T10:00:00.000Z");
  assert.throws(() => isoTimestamp("yesterday"), /unreadable timestamp/);
  assert.deepEqual(fromGitLabNotes([
    { id: 1, body: "added ~x label", author: { username: "root" }, created_at: "2026-01-03T10:00:00Z", system: true },
    { id: 2, body: "hi", author: { username: "alice" }, created_at: "2026-01-03T12:00:00+02:00", system: false },
    { id: 3, body: "ghost", author: null, created_at: "2026-01-03T10:00:00Z" },
  ]), [
    { id: 2, body: "hi", author: "alice", createdAt: "2026-01-03T10:00:00.000Z" },
    { id: 3, body: "ghost", author: "", createdAt: "2026-01-03T10:00:00.000Z" },
  ]);
  assert.deepEqual(fromGitLabLabelEvents([
    { id: 9, action: "remove", label: { name: "x" }, created_at: "2026-01-03T10:00:00Z" },
    { id: 4, action: "add", label: { name: "x" }, created_at: "2026-01-03T09:00:00Z" },
    { id: 5, action: "add", label: null, created_at: "2026-01-03T09:00:00Z" },
    { id: 6, action: "move", label: { name: "x" }, created_at: "2026-01-03T09:00:00Z" },
  ]), [
    { id: 4, kind: "added", label: "x", at: "2026-01-03T09:00:00.000Z" },
    { id: 9, kind: "removed", label: "x", at: "2026-01-03T10:00:00.000Z" },
  ]);
});

test("gitlab adapter: lists are read page by page until a short page", () => {
  const seed = contractSeed();
  const state = stubFor(seed);
  const many = (count: number, offset: number) => Array.from({ length: count }, (_, index) => ({
    id: offset + index, body: `note ${index}`, author: { username: "alice" }, system: false,
    created_at: local(new Date(Date.UTC(2026, 0, 3, 10, 0, 0) + index * 1000).toISOString()),
  }));
  state.issues[0]!.notes = many(205, 2000).reverse();
  state.issues[0]!.events = Array.from({ length: 100 }, (_, index) => ({
    id: 6000 + index, action: "add", label: { name: `l${index}` }, created_at: local("2026-01-03T10:00:00.000Z"),
  }));
  const stub = glabStub(state);
  try {
    const forge = gitLabForge(PROJECT, stub.runner);
    const notes = forge.notes(7);
    assert.equal(notes.length, 205);
    assert.equal(notes[0]!.body, "note 0");
    assert.equal(notes.at(-1)!.body, "note 204");
    const pages = stub.calls().filter(call => call[1]!.includes("/notes?")).map(call => /[&?]page=(\d+)/.exec(call[1]!)![1]);
    assert.deepEqual(pages, ["1", "2", "3"]);
    stub.update(next => { next.calls = []; });
    assert.equal(forge.labelEvents(7).length, 100);
    const eventPages = stub.calls().filter(call => call[1]!.includes("resource_label_events")).map(call => /[&?]page=(\d+)/.exec(call[1]!)![1]);
    assert.deepEqual(eventPages, ["1", "2"], "a full page is followed by one more read, which comes back empty");
  } finally {
    stub.close();
  }
});

test("gitlab adapter: createLabel ignores 409 only; commas cannot smuggle a second label", () => {
  const stub = glabStub(stubFor(contractSeed()));
  try {
    const forge = gitLabForge(PROJECT, stub.runner);
    forge.apply(7, { type: "createLabel", label: "needs-human" }); // exists: the stub answers 409
    stub.update(state => { state.failures = [{ contains: "POST projects/group%2Fproject/labels", code: 500 }]; });
    assert.throws(() => forge.apply(7, { type: "createLabel", label: "other" }), /HTTP 500/);
    stub.update(state => { state.failures = []; state.calls = []; });
    for (const effect of [
      { type: "addLabel", label: "a,b" }, { type: "removeLabel", label: "a,b" }, { type: "createLabel", label: "a,b" },
      { type: "addLabel", label: " " },
    ] as const) assert.throws(() => forge.apply(7, effect), /cannot be sent as one label/);
    assert.deepEqual(stub.calls().filter(call => call.includes("--method")), []);
  } finally {
    stub.close();
  }
});

test("gitlab adapter: arguments reach glab as argv, never through a shell", () => {
  const stub = glabStub(stubFor(contractSeed()));
  const trap = join(tmpdir(), `mordecai-trap-${process.pid}`);
  try {
    const body = `$(touch ${trap}); \`touch ${trap}\` && touch ${trap} # "quoted" 'single' \\ done`;
    gitLabForge(PROJECT, stub.runner).apply(7, { type: "comment", body });
    assert.equal(existsSync(trap), false, "no shell expanded the body");
    assert.deepEqual(stub.calls().at(-1), ["api", "--method", "POST", "projects/group%2Fproject/issues/7/notes", "--raw-field", `body=${body}`]);
    assert.equal(stub.state().issues[0]!.notes.length, 4);
    assert.equal((stub.state().issues[0]!.notes.at(-1) as { body: string }).body, body);
  } finally {
    rmSync(trap, { force: true });
    stub.close();
  }
});

test("gitlab runner: failures carry the HTTP status glab reports", () => {
  const stub = glabStub(stubFor(contractSeed()));
  try {
    assert.throws(() => stub.runner("api", "projects/group%2Fproject/issues/404"), error => httpStatusOf(error) === 404);
    assert.equal(httpStatusOf(new Error("glab: Label already exists (HTTP 409)")), 409);
    assert.equal(httpStatusOf(new Error("socket hang up")), undefined);
    assert.equal(httpStatusOf("nope"), undefined);
  } finally {
    stub.close();
  }
  assert.throws(() => glabRunner({ PATH: "/nonexistent" })("api", "projects/x"), /glab projects\/x/);
});
