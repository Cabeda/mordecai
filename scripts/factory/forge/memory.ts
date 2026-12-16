import type { ChangeFacts, Forge, ForgeEffect, LabelEvent, Note, WorkItem } from "./model.ts";

/**
 * An in-memory forge: the reference semantics every host adapter must match.
 *
 * It holds state the way a tracker does (items, notes, label events) and
 * applies effects the way GitHub and GitLab do: an added label records an
 * event, removing an absent label fails, and every write gets a fresh id and
 * a later timestamp. Simulations run workflows against it; contract tests
 * check real adapters against it.
 */
export interface MemoryItem extends WorkItem {
  notes: Note[];
  labelEvents: LabelEvent[];
  change?: ChangeFacts;
}

export interface MemoryForgeOptions {
  /** The identity effects are written as (the role the sweep runs under). */
  actor: string;
  /** Returns increasing ISO-8601 timestamps. */
  now: () => string;
  /** Throw on the Nth `apply` call (1-based) to inject a crash mid-plan. */
  crashOnApply?: number;
}

export class MemoryForgeCrash extends Error {}

export interface MemoryForge extends Forge {
  readonly items: Map<number, MemoryItem>;
  readonly labels: Set<string>;
  /** Effects applied so far, in order. */
  readonly applied: Array<{ number: number; effect: ForgeEffect }>;
}

export function memoryForge(items: MemoryItem[], options: MemoryForgeOptions): MemoryForge {
  const state = new Map(items.map(item => [item.number, structuredClone(item)]));
  const labels = new Set(items.flatMap(item => item.labels));
  const applied: Array<{ number: number; effect: ForgeEffect }> = [];
  let nextId = Math.max(0, ...items.flatMap(item => [
    ...item.notes.map(note => note.id ?? 0), ...item.labelEvents.map(event => event.id),
  ])) + 1;
  let calls = 0;
  const find = (number: number): MemoryItem => {
    const item = state.get(number);
    if (!item) throw new Error(`memory forge: no item #${number}`);
    return item;
  };
  const view = (item: MemoryItem): WorkItem =>
    ({ number: item.number, state: item.state, labels: [...item.labels], isChange: item.isChange });

  return {
    kind: "memory",
    items: state,
    labels,
    applied,
    listOpenWithAnyLabel(wanted) {
      return [...state.values()]
        .filter(item => item.state === "open" && item.labels.some(label => wanted.includes(label)))
        .map(view);
    },
    item: number => view(find(number)),
    notes: number => structuredClone(find(number).notes),
    labelEvents: number => structuredClone(find(number).labelEvents),
    changeFacts(number) {
      const item = find(number);
      if (!item.isChange || !item.change) throw new Error(`memory forge: #${number} has no Change facts`);
      return { ...item.change };
    },
    apply(number, effect) {
      calls += 1;
      if (options.crashOnApply === calls) throw new MemoryForgeCrash(`injected crash on effect ${calls}`);
      const item = find(number);
      switch (effect.type) {
        case "createLabel":
          labels.add(effect.label);
          break;
        case "addLabel":
          labels.add(effect.label);
          if (!item.labels.includes(effect.label)) {
            item.labels.push(effect.label);
            item.labelEvents.push({ id: nextId++, kind: "added", label: effect.label, at: options.now() });
          }
          break;
        case "removeLabel":
          // Both hosts reject removing a label the item does not carry.
          if (!item.labels.includes(effect.label)) throw new Error(`memory forge: #${number} lacks ${effect.label}`);
          item.labels = item.labels.filter(label => label !== effect.label);
          item.labelEvents.push({ id: nextId++, kind: "removed", label: effect.label, at: options.now() });
          break;
        case "comment":
          item.notes.push({ id: nextId++, body: effect.body, author: options.actor, createdAt: options.now() });
          break;
      }
      applied.push({ number, effect });
    },
  };
}
