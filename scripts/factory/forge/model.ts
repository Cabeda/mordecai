/**
 * Mordecai's forge-neutral vocabulary.
 *
 * Workflow logic (the planners) reads and writes only these shapes. A forge
 * adapter (GitHub today, GitLab next) is the one place that knows a host's
 * REST payloads: it translates them into this model on the way in and turns
 * planned effects into host API calls on the way out. Nothing here may name a
 * host-specific field.
 */

/** An Issue or a Change (pull/merge request) on the tracker. */
export interface WorkItem {
  number: number;
  state: "open" | "closed";
  labels: string[];
  /** True when the item is a Change, not a plain Issue. */
  isChange: boolean;
}

/** A comment (GitHub) or note (GitLab) on a work item, oldest first. */
export interface Note {
  /** Host comment id; ledgers compare ids to order notes inside a window. */
  id?: number;
  body: string;
  author: string;
  /** ISO-8601 timestamp; compared lexicographically like the host sends it. */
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

/** Facts about a Change that a notice may quote. All optional: best effort. */
export interface ChangeFacts {
  head?: string;
  base?: string;
  mergeable?: string;
}

/** The Issue another item is parked on. `state` is absent when unknown. */
export interface BlockerItem {
  state?: "open" | "closed";
  labels: string[];
}

/** A blocker read: `ok: false` when the host could not return it (deleted, no access). */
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

/** Tracker mutations a plan may request. Adapters apply them in order. */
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
  readonly kind: string;
  /** Open work items carrying any of the labels, de-duplicated, in host order. */
  listOpenWithAnyLabel(labels: string[]): WorkItem[];
  /** Throws when the host cannot return the item. */
  item(number: number): WorkItem;
  notes(number: number): Note[];
  labelEvents(number: number): LabelEvent[];
  /** Throws when the host cannot return the Change. */
  changeFacts(number: number): ChangeFacts;
  apply(number: number, effect: ForgeEffect): void;
}
