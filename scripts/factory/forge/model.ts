/**
 * Mordecai's forge-neutral vocabulary.
 *
 * Code behind the port (so far the decisions sweep and its planner) reads and
 * writes only these shapes. A forge
 * adapter (GitHub today, GitLab next) is the one place that knows a host's
 * REST payloads: it translates them into this model on the way in and turns
 * planned effects into host API calls on the way out. Nothing here may name a
 * host-specific field.
 *
 * Adapter rules:
 * - Map every host state explicitly. A state the adapter does not recognise
 *   is `"unknown"`, never `"closed"`: callers treat closed as finished, so
 *   guessing closed would let them act on an item whose state nobody knows.
 * - Timestamps are ISO-8601 strings in one format per host, compared
 *   lexicographically. Do not mix formats inside one observation.
 * - Drop host system notes (GitLab's "added ~label" notes and similar).
 *
 * Known GitHub-shaped assumptions:
 * - an item is addressed by one number, as GitHub shares numbers between
 *   Issues and pull requests; GitLab numbers Issues and merge requests
 *   separately. The port keeps the one-number methods so existing callers do
 *   not change; `WorkItem.ref` carries the unambiguous address, and an
 *   adapter whose host has two number spaces must refuse a number it cannot
 *   place (see `forge/gitlab.ts`) instead of guessing;
 * - the port is synchronous, because today's adapter shells out to the `gh`
 *   CLI. An adapter over an async HTTP client needs a Promise-based port,
 *   which is cheapest to introduce while the port has a single caller. The
 *   GitLab adapter also shells out (`glab`), so it stays synchronous too.
 */

/** A host state the adapter recognised; `unknown` otherwise. */
export type ItemState = "open" | "closed" | "unknown";

/**
 * The host-neutral address of a work item: its kind plus the number the host
 * assigns within that kind. On GitHub every item is one number space, so the
 * kind is informational; on GitLab `issue 5` and `change 5` are two items.
 */
export interface ItemRef {
  kind: "issue" | "change";
  number: number;
}

/** An Issue or a Change (pull/merge request) on the tracker. */
export interface WorkItem {
  /** The number callers pass back to the port's methods. */
  number: number;
  state: ItemState;
  labels: string[];
  /** True when the item is a Change, not a plain Issue. */
  isChange: boolean;
  /**
   * The unambiguous address, for hosts that number Issues and Changes
   * separately. Optional: adapters over one shared number space may omit it,
   * and callers must not require it. When present, `ref.kind` is
   * `isChange ? "change" : "issue"`, and `ref.number` is the host's own number
   * within that kind; it equals `number` unless the adapter deliberately
   * re-numbers one kind to keep a single number space (GitLab `changeOffset`).
   */
  ref?: ItemRef;
}

/** A human or bot comment (GitHub) or note (GitLab) on a work item, oldest first. */
export interface Note {
  /** Host comment id; ids order notes and are stable across reads. */
  id?: number;
  body: string;
  author: string;
  createdAt: string;
}

/** One label being added to or removed from a work item, oldest first. */
export interface LabelEvent {
  /** Host event id, stable across reads. */
  id: number;
  kind: "added" | "removed";
  label: string;
  at: string;
}

/**
 * Facts about a Change. All optional: hosts may not know them yet.
 * `mergeable` is the host's own word, not normalised.
 */
export interface ChangeFacts {
  head?: string;
  base?: string;
  mergeable?: string;
}

/** The state and labels of a work item, as a tolerant lookup reports them. */
export interface ItemSummary {
  state: ItemState;
  labels: string[];
}

/**
 * A tolerant item read. `ok: false` when the host could not return it
 * (deleted, no access). `ok: true` without an item when the host answered
 * with nothing; callers treat that like an item of unknown state.
 */
export interface ItemLookup {
  ok: boolean;
  item?: ItemSummary;
}

/**
 * Tracker mutations a plan may request. Adapters apply them in order.
 * `createLabel` ensures a repository label exists; an adapter may also update
 * an existing label's metadata (GitHub's `--force` resets its colour).
 */
export type ForgeEffect =
  | { type: "createLabel"; label: string }
  | { type: "addLabel"; label: string }
  | { type: "removeLabel"; label: string }
  | { type: "comment"; body: string };

/**
 * The tracker operations callers behind the port need. Grows one caller at a
 * time; a method lands here only when a caller has moved behind it.
 */
export interface Forge {
  /**
   * Open work items carrying any of the labels, de-duplicated, in host order.
   * Throws when two listed items would share one number (two number spaces).
   */
  listOpenWithAnyLabel(labels: string[]): WorkItem[];
  /** Throws when the host cannot return the item, or the number names two. */
  item(number: number): WorkItem;
  /** Never throws: an unreadable or ambiguous item is `{ ok: false }`. */
  lookup(number: number): ItemLookup;
  notes(number: number): Note[];
  labelEvents(number: number): LabelEvent[];
  /** Throws when the host cannot return the Change. */
  changeFacts(number: number): ChangeFacts;
  /** `createLabel` is repository-wide: adapters ignore `number` for it. */
  apply(number: number, effect: ForgeEffect): void;
}
