import assert from "node:assert/strict";
import { test } from "node:test";
import type { Forge, ItemState } from "../scripts/factory/forge/model.ts";

/**
 * One scenario, run against every forge adapter. Not a test file itself:
 * `forgeContract(name, makeForge)` registers `node:test` cases, so a
 * `*.test.ts` file calls it once per adapter with a factory that seeds that
 * host (a stubbed CLI for GitHub and GitLab, direct seeding for memory).
 *
 * The scenario uses distinct numbers for Issues and Changes (7, 9 are Issues;
 * 8, 10, 11, 12 are Changes) because a one-number port can only be shared
 * that way; adapters over two number spaces test their collisions separately.
 *
 * What the contract pins, on every adapter:
 * - states map explicitly; an unrecognised one is `unknown`, never `closed`,
 *   and an `unknown` item is not listed as open;
 * - system notes (seeded with `system: true`) never reach `notes()`; hosts
 *   without them (GitHub, memory) simply do not receive them;
 * - timestamps denote the seeded instants and use one ISO-8601 shape per
 *   observation (compared as instants, since hosts differ in precision);
 * - `lookup` of an item the host cannot return is `{ ok: false }`, `item`
 *   throws;
 * - `createLabel` is idempotent, label and comment writes land on the named
 *   item only, and each write is visible through the port afterwards.
 *
 * Deliberately not pinned, because hosts differ: whether adding an unknown
 * label or removing an absent one fails, and the wording of `mergeable`.
 */

export interface SeedNote {
  id: number;
  body: string;
  author: string;
  createdAt: string;
  /** A host-generated note (GitLab). Adapters must drop it. */
  system?: boolean;
}
export interface SeedLabelEvent {
  id: number;
  kind: "added" | "removed";
  label: string;
  at: string;
}
export interface SeedItem {
  number: number;
  state: ItemState;
  labels: string[];
  isChange: boolean;
  notes: SeedNote[];
  labelEvents: SeedLabelEvent[];
  /** Facts of a Change; `mergeable` is omitted when the host does not know it yet. */
  change?: { head: string; base: string; mergeable?: string };
}
export interface ContractSeed {
  /** Repository labels that exist up front. */
  labels: string[];
  items: SeedItem[];
}

/** An adapter under test, plus whatever it must release afterwards. */
export interface ForgeHarness {
  forge: Forge;
  close?: () => void;
}
export type MakeForge = (seed: ContractSeed) => ForgeHarness;

/** The identity writes are made as. Harnesses must author new notes as this. */
export const CONTRACT_ACTOR = "bot-user";

export function contractSeed(): ContractSeed {
  return {
    labels: ["needs-human", "factory:blocked", "ready-for-agent"],
    items: [
      {
        number: 7, state: "open", labels: ["needs-human", "factory:blocked"], isChange: false,
        notes: [
          { id: 101, body: "first", author: "alice", createdAt: "2026-01-03T10:00:00.000Z" },
          { id: 102, body: "added ~needs-human label", author: "gitlab-system", createdAt: "2026-01-03T10:00:30.000Z", system: true },
          { id: 103, body: "second", author: "bob", createdAt: "2026-01-03T10:05:00.000Z" },
        ],
        labelEvents: [
          { id: 201, kind: "added", label: "needs-human", at: "2026-01-03T10:00:00.000Z" },
          { id: 202, kind: "added", label: "factory:blocked", at: "2026-01-03T10:00:00.000Z" },
          { id: 203, kind: "added", label: "ready-for-agent", at: "2026-01-03T10:01:00.000Z" },
          { id: 204, kind: "removed", label: "ready-for-agent", at: "2026-01-03T10:02:00.000Z" },
        ],
      },
      {
        number: 8, state: "open", labels: ["needs-human"], isChange: true,
        notes: [{ id: 105, body: "on the change", author: "alice", createdAt: "2026-01-03T10:03:00.000Z" }],
        labelEvents: [{ id: 205, kind: "added", label: "needs-human", at: "2026-01-03T10:03:00.000Z" }],
        change: { head: "a".repeat(40), base: "main", mergeable: "mergeable" },
      },
      { number: 9, state: "closed", labels: ["needs-human"], isChange: false, notes: [], labelEvents: [] },
      { number: 10, state: "unknown", labels: ["needs-human", "factory:blocked"], isChange: true, notes: [], labelEvents: [], change: { head: "b".repeat(40), base: "main" } },
      { number: 11, state: "closed", labels: [], isChange: true, notes: [], labelEvents: [], change: { head: "c".repeat(40), base: "main" } },
      { number: 12, state: "open", labels: ["ready-for-agent"], isChange: true, notes: [], labelEvents: [], change: { head: "d".repeat(40), base: "release" } },
    ],
  };
}

const numbers = (items: Array<{ number: number }>): number[] => items.map(item => item.number).sort((a, b) => a - b);
const instant = (value: string): number => Date.parse(value);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** Every timestamp is ISO-8601 UTC, in one shape per observation. */
function assertOneIsoShape(stamps: string[], what: string): void {
  for (const stamp of stamps) assert.match(stamp, ISO, `${what}: ${stamp} is not ISO-8601 UTC`);
  assert.equal(new Set(stamps.map(stamp => stamp.includes("."))).size <= 1, true, `${what}: mixed timestamp precision`);
}

export function forgeContract(name: string, makeForge: MakeForge): void {
  const scenario = (title: string, body: (forge: Forge, seed: ContractSeed) => void) =>
    test(`${name}: ${title}`, () => {
      const seed = contractSeed();
      const harness = makeForge(seed);
      try {
        body(harness.forge, seed);
      } finally {
        harness.close?.();
      }
    });

  scenario("lists open items carrying any label, once each", forge => {
    assert.deepEqual(numbers(forge.listOpenWithAnyLabel(["needs-human"])), [7, 8], "closed and unknown items are not open");
    assert.deepEqual(numbers(forge.listOpenWithAnyLabel(["factory:blocked", "ready-for-agent"])), [7, 12]);
    assert.deepEqual(numbers(forge.listOpenWithAnyLabel(["needs-human", "factory:blocked"])), [7, 8], "item 7 carries both labels and is listed once");
    assert.deepEqual(forge.listOpenWithAnyLabel(["no-such-label"]), []);
    assert.deepEqual(forge.listOpenWithAnyLabel([]), []);
    const [seven] = forge.listOpenWithAnyLabel(["factory:blocked"]);
    assert.deepEqual([seven!.number, seven!.state, [...seven!.labels].sort(), seven!.isChange],
      [7, "open", ["factory:blocked", "needs-human"], false]);
  });

  scenario("reads items with their kind, state and labels", (forge, seed) => {
    for (const expected of seed.items) {
      const item = forge.item(expected.number);
      assert.equal(item.number, expected.number);
      assert.equal(item.state, expected.state, `state of #${expected.number}`);
      assert.deepEqual([...item.labels].sort(), [...expected.labels].sort(), `labels of #${expected.number}`);
      assert.equal(item.isChange, expected.isChange, `kind of #${expected.number}`);
    }
    // An unrecognised host state must never read as closed.
    assert.equal(forge.item(10).state, "unknown");
    assert.throws(() => forge.item(404));
  });

  scenario("a tolerant lookup reports unreadable items as ok:false", forge => {
    assert.deepEqual(forge.lookup(404), { ok: false });
    const open = forge.lookup(7);
    assert.equal(open.ok, true);
    assert.equal(open.item?.state, "open");
    assert.deepEqual([...open.item!.labels].sort(), ["factory:blocked", "needs-human"]);
    assert.deepEqual(forge.lookup(9).item?.state, "closed");
    assert.deepEqual(forge.lookup(10).item?.state, "unknown");
  });

  scenario("notes come oldest first, without system notes", (forge, seed) => {
    const expected = seed.items[0]!.notes.filter(note => !note.system);
    const notes = forge.notes(7);
    assert.deepEqual(notes.map(note => [note.id, note.body, note.author]), expected.map(note => [note.id, note.body, note.author]));
    assert.deepEqual(notes.map(note => instant(note.createdAt)), expected.map(note => instant(note.createdAt)));
    assertOneIsoShape(notes.map(note => note.createdAt), "notes");
    assert.deepEqual(forge.notes(9), []);
    assert.throws(() => forge.notes(404));
  });

  scenario("label events keep direction, label and time", (forge, seed) => {
    const expected = seed.items[0]!.labelEvents;
    const events = forge.labelEvents(7);
    assert.deepEqual(events.map(event => [event.id, event.kind, event.label]), expected.map(event => [event.id, event.kind, event.label]));
    assert.deepEqual(events.map(event => instant(event.at)), expected.map(event => instant(event.at)));
    assertOneIsoShape(events.map(event => event.at), "label events");
    assert.deepEqual(forge.labelEvents(9), []);
    assert.throws(() => forge.labelEvents(404));
  });

  scenario("a Change reports the facts the host knows", (forge, seed) => {
    const eight = forge.changeFacts(8);
    assert.equal(eight.head, seed.items[1]!.change!.head);
    assert.equal(eight.base, "main");
    assert.equal(typeof eight.mergeable, "string", "the host's own word, not normalised");
    assert.notEqual(eight.mergeable, "");
    const twelve = forge.changeFacts(12);
    assert.deepEqual([twelve.head, twelve.base], ["d".repeat(40), "release"]);
    assert.equal("mergeable" in twelve, false, "a fact the host does not know yet is absent, not invented");
    assert.throws(() => forge.changeFacts(7), "an Issue has no Change facts");
    assert.throws(() => forge.changeFacts(404));
  });

  scenario("createLabel is idempotent", forge => {
    forge.apply(7, { type: "createLabel", label: "factory:resume-pending" });
    forge.apply(7, { type: "createLabel", label: "factory:resume-pending" });
    forge.apply(7, { type: "createLabel", label: "needs-human" }); // already exists in the repository
    forge.apply(7, { type: "addLabel", label: "factory:resume-pending" });
    assert.ok(forge.item(7).labels.includes("factory:resume-pending"));
  });

  scenario("effects land on the named item and show up through the port", forge => {
    const before = { notes: forge.notes(7), events: forge.labelEvents(7) };
    const otherBefore = { item: forge.item(8), notes: forge.notes(8), events: forge.labelEvents(8) };
    forge.apply(7, { type: "createLabel", label: "factory:resume-pending" });
    forge.apply(7, { type: "addLabel", label: "factory:resume-pending" });
    forge.apply(7, { type: "removeLabel", label: "needs-human" });
    forge.apply(7, { type: "comment", body: "hello\nworld" });

    assert.deepEqual([...forge.item(7).labels].sort(), ["factory:blocked", "factory:resume-pending"]);
    const events = forge.labelEvents(7);
    assert.deepEqual(events.slice(before.events.length).map(event => [event.kind, event.label]),
      [["added", "factory:resume-pending"], ["removed", "needs-human"]]);
    const ids = events.map(event => event.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "events stay oldest first");
    assert.equal(new Set(ids).size, ids.length, "event ids are unique");
    const stamps = events.map(event => instant(event.at));
    assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b), "events never go back in time");
    assertOneIsoShape(events.map(event => event.at), "label events after writes");

    const notes = forge.notes(7);
    assert.equal(notes.length, before.notes.length + 1);
    const posted = notes.at(-1)!;
    assert.equal(posted.body, "hello\nworld");
    assert.equal(posted.author, CONTRACT_ACTOR);
    assert.ok(instant(posted.createdAt) >= instant(before.notes.at(-1)!.createdAt), "the new note is the newest");
    assertOneIsoShape(notes.map(note => note.createdAt), "notes after writes");

    assert.deepEqual(forge.item(8), otherBefore.item, "another item is untouched");
    assert.deepEqual(forge.notes(8), otherBefore.notes);
    assert.deepEqual(forge.labelEvents(8), otherBefore.events);
  });

  scenario("effects work on a Change", forge => {
    forge.apply(8, { type: "createLabel", label: "factory:resume-pending" });
    forge.apply(8, { type: "addLabel", label: "factory:resume-pending" });
    forge.apply(8, { type: "comment", body: "on the change" });
    assert.ok(forge.item(8).labels.includes("factory:resume-pending"));
    assert.equal(forge.notes(8).at(-1)!.body, "on the change");
    assert.ok(forge.labelEvents(8).some(event => event.kind === "added" && event.label === "factory:resume-pending"));
  });

  scenario("an effect on an item that does not exist fails and writes nothing", forge => {
    assert.throws(() => forge.apply(404, { type: "comment", body: "x" }));
    assert.throws(() => forge.apply(404, { type: "addLabel", label: "needs-human" }));
    assert.throws(() => forge.apply(404, { type: "removeLabel", label: "needs-human" }));
    assert.deepEqual(numbers(forge.listOpenWithAnyLabel(["needs-human"])), [7, 8]);
  });

  scenario("reads leave the host unchanged", forge => {
    const first = [forge.item(7), forge.notes(7), forge.labelEvents(7), forge.changeFacts(8)];
    const second = [forge.item(7), forge.notes(7), forge.labelEvents(7), forge.changeFacts(8)];
    assert.deepEqual(second, first);
  });
}
