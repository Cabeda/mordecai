import type { BlockerLookup, ChangeFacts, Forge, ForgeEffect, LabelEvent, Note, WorkItem } from "./model.ts";

/**
 * An in-memory forge: the reference semantics host adapters are checked against.
 *
 * It is the strictest common behaviour of the hosts, so a plan that passes
 * here does not depend on one host's leniency:
 * - adding a label the repository does not have fails (GitHub's `issue edit
 *   --add-label` does; GitLab would create it),
 * - removing a label the item does not carry fails (GitHub's DELETE returns
 *   404; GitLab's `remove_labels` ignores it),
 * - every item write that changes something (a note, an added or removed
 *   label) gets a fresh id and a timestamp no earlier than any before it
 *   (GitHub ties at one-second resolution), and label changes record a label
 *   event, as both hosts do; adding a label the item already carries is a
 *   no-op, as on GitHub,
 * - a comment needs a non-blank body, and an item that does not exist cannot
 *   be read or written.
 *
 * Crash injection covers both failure orders a real job sees: the write never
 * reached the host (`crashBeforeApply`), or it landed and the client still
 * failed (`crashAfterApply`).
 */
export interface MemoryItem extends WorkItem {
  notes: Note[];
  labelEvents: LabelEvent[];
  change?: ChangeFacts;
}

export interface MemoryForgeOptions {
  /** The identity effects are written as (the role the sweep runs under). */
  actor: string;
  /** Returns non-decreasing ISO-8601 timestamps; ties are allowed, as on GitHub. */
  now: () => string;
  /** Repository labels that exist up front, besides those already on items. */
  labels?: string[];
  /** Throw on the Nth `apply` call (1-based), before the write lands. */
  crashBeforeApply?: number;
  /** Throw on the Nth `apply` call (1-based), after the write lands. */
  crashAfterApply?: number;
}

export class MemoryForgeCrash extends Error {}

export interface MemoryForge extends Forge {
  readonly items: Map<number, MemoryItem>;
  /** Effects that landed, in order. */
  readonly applied: Array<{ number: number; effect: ForgeEffect }>;
}

export function memoryForge(items: MemoryItem[], options: MemoryForgeOptions): MemoryForge {
  const state = new Map(items.map(item => [item.number, structuredClone(item)]));
  const labels = new Set([...(options.labels ?? []), ...items.flatMap(item => item.labels)]);
  const applied: Array<{ number: number; effect: ForgeEffect }> = [];
  let nextId = Math.max(0, ...items.flatMap(item => [
    ...item.notes.map(note => note.id ?? 0), ...item.labelEvents.map(event => event.id),
  ])) + 1;
  // Hosts stamp each write no earlier than everything already there (GitHub
  // can tie at one-second resolution); an earlier stamp would silently invert
  // the planners' `createdAt > since` checks.
  let latest = items.flatMap(item => [...item.notes.map(note => note.createdAt), ...item.labelEvents.map(event => event.at)])
    .reduce((max, at) => (at > max ? at : max), "");
  const stamp = (): string => {
    const at = options.now();
    if (at < latest) throw new Error(`memory forge: clock returned ${at}, earlier than ${latest}`);
    latest = at;
    return at;
  };
  let calls = 0;
  const find = (number: number): MemoryItem => {
    const item = state.get(number);
    if (!item) throw new Error(`memory forge: no item #${number}`);
    return item;
  };
  const view = (item: MemoryItem): WorkItem =>
    ({ number: item.number, state: item.state, labels: [...item.labels], isChange: item.isChange });

  return {
    items: state,
    applied,
    listOpenWithAnyLabel(wanted) {
      return [...state.values()]
        .filter(item => item.state === "open" && item.labels.some(label => wanted.includes(label)))
        .map(view);
    },
    item: number => view(find(number)),
    blocker(number): BlockerLookup {
      const item = state.get(number);
      if (!item) return { ok: false };
      return { ok: true, item: { state: item.state, labels: [...item.labels] } };
    },
    notes: number => structuredClone(find(number).notes),
    labelEvents: number => structuredClone(find(number).labelEvents),
    changeFacts(number) {
      const item = find(number);
      if (!item.isChange || !item.change) throw new Error(`memory forge: #${number} has no Change facts`);
      return { ...item.change };
    },
    apply(number, effect) {
      calls += 1;
      if (options.crashBeforeApply === calls) throw new MemoryForgeCrash(`injected crash before effect ${calls}`);
      // Labels belong to the repository: creating one needs no item, as on GitHub.
      if (effect.type === "createLabel") {
        labels.add(effect.label);
        applied.push({ number, effect });
        if (options.crashAfterApply === calls) throw new MemoryForgeCrash(`injected crash after effect ${calls}`);
        return;
      }
      const item = find(number);
      switch (effect.type) {
        case "addLabel":
          if (!labels.has(effect.label)) throw new Error(`memory forge: label ${effect.label} does not exist`);
          if (!item.labels.includes(effect.label)) {
            // Stamp first: a rejected clock must leave the item untouched.
            const event: LabelEvent = { id: nextId, kind: "added", label: effect.label, at: stamp() };
            nextId += 1;
            item.labels.push(effect.label);
            item.labelEvents.push(event);
          }
          break;
        case "removeLabel": {
          if (!item.labels.includes(effect.label)) throw new Error(`memory forge: #${number} lacks ${effect.label}`);
          const event: LabelEvent = { id: nextId, kind: "removed", label: effect.label, at: stamp() };
          nextId += 1;
          item.labels = item.labels.filter(label => label !== effect.label);
          item.labelEvents.push(event);
          break;
        }
        case "comment":
          if (!effect.body.trim()) throw new Error(`memory forge: #${number} comment body is blank`);
          {
            const createdAt = stamp();
            item.notes.push({ id: nextId, body: effect.body, author: options.actor, createdAt });
            nextId += 1;
          }
          break;
      }
      applied.push({ number, effect });
      if (options.crashAfterApply === calls) throw new MemoryForgeCrash(`injected crash after effect ${calls}`);
    },
  };
}
