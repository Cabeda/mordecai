/**
 * Mordecai's forge-neutral vocabulary.
 *
 * Workflow logic (the planners) reads and writes only these shapes. A forge
 * adapter (GitHub today, GitLab next) is the one place that knows a host's
 * REST payloads: it translates them into this model on the way in and turns
 * planned effects into host API calls on the way out. Nothing here may name a
 * host-specific field.
 *
 * Adapter rules:
 * - Map every host state explicitly. A state the adapter does not recognise
 *   is `"unknown"`, never `"closed"`: workflows resume work on a closed
 *   blocker, so guessing closed fails open.
 * - Timestamps are ISO-8601 strings in one format per host, compared
 *   lexicographically. Do not mix formats inside one observation.
 * - Drop host system notes (GitLab's "added ~label" notes and similar).
 *
 * Known GitHub-shaped assumption, to lift with the GitLab adapter: an item is
 * addressed by one number, as GitHub shares numbers between Issues and pull
 * requests. GitLab numbers Issues and merge requests separately.
 */

/** A host state the adapter recognised; `unknown` otherwise. */
export type ItemState = "open" | "closed" | "unknown";

/** An Issue or a Change (pull/merge request) on the tracker. */
export interface WorkItem {
  number: number;
  state: ItemState;
  labels: string[];
  /** True when the item is a Change, not a plain Issue. */
  isChange: boolean;
}

/** A human or bot comment (GitHub) or note (GitLab) on a work item, oldest first. */
export interface Note {
  /** Host comment id; ledgers compare ids to order notes inside a window. */
  id?: number;
  body: string;
  author: string;
  createdAt: string;
}

/** One label being added to or removed from a work item, oldest first. */
export interface LabelEvent {
  /** Host event id; markers embed it so a hold is named stably. */
  id: number;
  kind: "added" | "removed";
  label: string;
  at: string;
}

/**
 * Facts about a Change that a notice may quote. All optional: best effort.
 * `mergeable` is the host's own word and is shown to the owner verbatim.
 */
export interface ChangeFacts {
  head?: string;
  base?: string;
  mergeable?: string;
}

/** The Issue another item is parked on. */
export interface BlockerItem {
  state: ItemState;
  labels: string[];
}

/**
 * A blocker read. `ok: false` when the host could not return it (deleted, no
 * access). `ok: true` without an item when the host answered with nothing,
 * which workflows treat like a blocker of unknown state.
 */
export interface BlockerLookup {
  ok: boolean;
  item?: BlockerItem;
}

/**
 * Everything the decisions planner reads about one held work item, already
 * translated by an adapter. The planner never sees host payloads.
 */
export interface DecisionObservation {
  item: WorkItem;
  notes: Note[];
  labelEvents: LabelEvent[];
  blocker?: BlockerLookup;
  change?: ChangeFacts;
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
 * The tracker operations the decisions sweep needs. Grows one workflow at a
 * time; a method lands here only when a caller has moved behind it.
 */
export interface Forge {
  /** Open work items carrying any of the labels, de-duplicated, in host order. */
  listOpenWithAnyLabel(labels: string[]): WorkItem[];
  /** Throws when the host cannot return the item. */
  item(number: number): WorkItem;
  /** Never throws: an unreadable blocker is `{ ok: false }`. */
  blocker(number: number): BlockerLookup;
  notes(number: number): Note[];
  labelEvents(number: number): LabelEvent[];
  /** Throws when the host cannot return the Change. */
  changeFacts(number: number): ChangeFacts;
  /** `createLabel` is repository-wide: adapters ignore `number` for it. */
  apply(number: number, effect: ForgeEffect): void;
}
