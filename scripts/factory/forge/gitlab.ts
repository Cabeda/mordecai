import { spawnSync } from "node:child_process";
import type {
  ChangeFacts, Forge, ForgeEffect, ItemLookup, ItemRef, ItemState, LabelEvent, Note, WorkItem,
} from "./model.ts";

/**
 * The GitLab adapter over the `glab` CLI (`glab api`), synchronous like the
 * GitHub adapter. Only this file reads GitLab REST payloads.
 *
 * Number spaces. GitLab numbers Issues and merge requests separately: Issue
 * #5 and merge request !5 are two items, and in a mature project most numbers
 * name both. The port still addresses an item by one number, and callers
 * must not change, so the adapter must make that number unambiguous without
 * ever guessing. It offers two schemes; a lookup can act on only the item the
 * number denotes, or it throws:
 *
 * - probe (default): the number is the host's own number. Every method that
 *   takes a number first reads both `issues/N` and `merge_requests/N`. Only
 *   an HTTP 404 means "absent"; any other failure aborts, so a flaky read
 *   can never turn into a guess. When exactly one exists it is the item.
 *   When both exist the number is ambiguous and the method throws
 *   (`lookup` reports `{ ok: false }`, as for any unreadable item).
 *   Zero configuration and fail-closed, but in a busy project it refuses
 *   most numbers, so it suits a trial run, not production.
 * - changeOffset (opt-in, `options.changeOffset`): an Issue keeps its
 *   number `n` (it must be below the offset, else the adapter throws) and a
 *   merge request `!m` is exposed as `m + changeOffset`. The mapping is
 *   injective by construction, needs no extra reads, and cannot misplace
 *   a number. The offset becomes part of every persisted number, so never
 *   change it for a project that already has factory markers.
 *
 * Either way each listed `WorkItem` carries `ref` (kind plus the host's own
 * number), so a future ref-aware port need not parse the encoded number.
 * A listing in which two items would share one number throws.
 *
 * States: `opened` is open; `closed` is closed; a merge request that is
 * `merged` is closed (finished); `locked` (a merge in flight, which may still
 * fall back to `opened`) is `unknown`, because neither "act on it" nor
 * "finished" is safe; anything else is `unknown`.
 *
 * Other host facts: Issue and merge request labels are plain names; system
 * notes (`system: true`, e.g. "added ~label") are dropped; label events come
 * from `resource_label_events` (an event whose label was deleted is dropped);
 * timestamps are normalised to `Date#toISOString` (UTC, milliseconds, `Z`)
 * whatever offset the host used; a merge request's `sha`, `target_branch` and
 * `detailed_merge_status` become `head`, `base` and `mergeable`. Lists are
 * read page by page (`per_page=100&page=N`) so every call is a plain argv
 * and the adapter owns the stop condition. Set `GITLAB_HOST` for a
 * self-managed instance; `glab` reads it, as it reads its own credentials.
 */

/** GitLab REST payload shapes, as `glab api` returns them. */
export interface GitLabIssue {
  iid: number;
  state: string;
  labels?: Array<string | { name: string }>;
}
export interface GitLabMergeRequest extends GitLabIssue {
  sha?: string | null;
  target_branch?: string | null;
  detailed_merge_status?: string | null;
}
export interface GitLabNote {
  id?: number;
  body: string;
  author?: { username?: string } | null;
  created_at: string;
  system?: boolean;
}
export interface GitLabLabelEvent {
  id: number;
  action: string;
  label?: { name?: string } | null;
  created_at: string;
}

type Kind = ItemRef["kind"];
const collection = (kind: Kind): string => (kind === "issue" ? "issues" : "merge_requests");

/** One timestamp format per host: UTC with milliseconds, so lexicographic order is time order. */
export function isoTimestamp(value: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new Error(`gitlab: unreadable timestamp ${JSON.stringify(value)}`);
  return new Date(time).toISOString();
}

export function fromGitLabState(kind: Kind, state: string | undefined): ItemState {
  if (state === "opened") return "open";
  if (state === "closed") return "closed";
  if (kind === "change" && state === "merged") return "closed";
  return "unknown"; // includes `locked`: a merge in flight can still fall back to `opened`
}

const labelName = (label: string | { name: string }): string => (typeof label === "string" ? label : label.name);

/** `number` is what callers pass back; `iid` is the host's own number within the kind. */
export function fromGitLabItem(payload: GitLabIssue, kind: Kind, number: number = payload.iid): WorkItem {
  return {
    number,
    state: fromGitLabState(kind, payload.state),
    labels: (payload.labels ?? []).map(labelName),
    isChange: kind === "change",
    ref: { kind, number: payload.iid },
  };
}

export function fromGitLabNotes(notes: GitLabNote[]): Note[] {
  return notes.filter(note => !note.system).map(note => ({
    ...(note.id !== undefined ? { id: note.id } : {}),
    body: note.body,
    author: note.author?.username ?? "",
    createdAt: isoTimestamp(note.created_at),
  }));
}

export function fromGitLabLabelEvents(events: GitLabLabelEvent[]): LabelEvent[] {
  return events.flatMap((event): LabelEvent[] => {
    const label = event.label?.name;
    if (!label || (event.action !== "add" && event.action !== "remove")) return [];
    return [{ id: event.id, kind: event.action === "add" ? "added" : "removed", label, at: isoTimestamp(event.created_at) }];
  }).sort((a, b) => a.id - b.id);
}

export function fromGitLabMergeRequest(mr: GitLabMergeRequest): ChangeFacts {
  return {
    ...(mr.sha != null ? { head: String(mr.sha) } : {}),
    ...(mr.target_branch != null ? { base: mr.target_branch } : {}),
    ...(mr.detailed_merge_status != null ? { mergeable: mr.detailed_merge_status } : {}),
  };
}

export type GlabRunner = (...args: string[]) => string;

/** A failed `glab` run. `httpStatus` is parsed from glab's `(HTTP 404)` suffix. */
export class GlabError extends Error {
  readonly httpStatus: number | undefined;
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

/** The status of a failed call, from a `GlabError` or any error whose message ends `(HTTP nnn)`. */
export function httpStatusOf(error: unknown): number | undefined {
  if (error instanceof GlabError && error.httpStatus !== undefined) return error.httpStatus;
  const match = /\(HTTP (\d{3})\)/.exec(error instanceof Error ? error.message : String(error));
  return match ? Number(match[1]) : undefined;
}

/** Runs `glab` with an argv array, never a shell. */
export function glabRunner(env: NodeJS.ProcessEnv = process.env): GlabRunner {
  return (...args) => {
    const run = spawnSync("glab", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env, shell: false });
    const endpoint = args.find(arg => arg.startsWith("projects/")) ?? args[0] ?? "";
    if (run.error) throw new GlabError(`glab ${endpoint}: ${run.error.message}`);
    if (run.status !== 0) {
      const detail = (run.stderr || run.stdout || "").trim();
      const status = /\(HTTP (\d{3})\)/.exec(detail)?.[1];
      throw new GlabError(`glab ${endpoint} exited ${run.status}: ${detail}`, status ? Number(status) : undefined);
    }
    return run.stdout.trim();
  };
}

export interface GitLabForgeOptions {
  /** Expose merge request `!m` as `m + changeOffset`. See the file header. */
  changeOffset?: number;
  /** Where `CI_PROJECT_PATH` is read from when no project is given. */
  env?: NodeJS.ProcessEnv;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 1000;
const MIN_OFFSET = 10_000;

/**
 * `project` is the path (`group/name`) or numeric id; it defaults to
 * `CI_PROJECT_PATH`. Command shapes are `glab api [--method M] <endpoint>
 * [--raw-field k=v]...`, issued as argv.
 */
export function gitLabForge(
  project: string | undefined,
  glab: GlabRunner = glabRunner(),
  options: GitLabForgeOptions = {},
): Forge {
  const path = (project ?? (options.env ?? process.env).CI_PROJECT_PATH ?? "").trim();
  if (!path) throw new Error("gitlab: no project; pass one or set CI_PROJECT_PATH");
  const offset = options.changeOffset;
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < MIN_OFFSET)) {
    throw new Error(`gitlab: changeOffset must be an integer of at least ${MIN_OFFSET}`);
  }
  const base = `projects/${encodeURIComponent(path)}`;

  const one = (endpoint: string): unknown => {
    const out = glab("api", endpoint);
    if (!out) throw new Error(`gitlab: empty answer for ${endpoint}`);
    return JSON.parse(out);
  };
  const all = <T>(endpoint: string): T[] => {
    const rows: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const out = glab("api", `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`);
      const chunk = out ? (JSON.parse(out) as T[]) : [];
      if (!Array.isArray(chunk)) throw new Error(`gitlab: ${endpoint} did not return a list`);
      rows.push(...chunk);
      if (chunk.length < PAGE_SIZE) return rows;
    }
    throw new Error(`gitlab: ${endpoint} has more than ${MAX_PAGES} pages`);
  };
  const positive = (number: number): number => {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error(`gitlab: ${number} is not a positive item number`);
    return number;
  };

  /** The number callers see for a host item. */
  const expose = (kind: Kind, iid: number): number => {
    if (offset === undefined) return iid;
    if (kind === "change") return iid + offset;
    if (iid >= offset) throw new Error(`gitlab: Issue #${iid} is not below changeOffset ${offset}; its number would collide with a merge request`);
    return iid;
  };
  const fromPayload = (payload: GitLabIssue, kind: Kind): WorkItem => fromGitLabItem(payload, kind, expose(kind, payload.iid));
  const ambiguous = (number: number): Error =>
    new Error(`gitlab: ${number} is both Issue #${number} and merge request !${number} in ${path}; the one-number port cannot tell them apart (use changeOffset)`);

  const probe = (kind: Kind, iid: number): GitLabIssue | undefined => {
    try {
      const payload = one(`${base}/${collection(kind)}/${iid}`) as GitLabIssue;
      if (payload.iid !== iid) throw new Error(`gitlab: asked for ${kind} ${iid}, host answered ${payload.iid}`);
      return payload;
    } catch (error) {
      if (httpStatusOf(error) === 404) return undefined; // only "not found" means absent
      throw error;
    }
  };

  /** Place a number: kind, host number and, where it was read, the payload. */
  const place = (number: number): { kind: Kind; iid: number; payload?: GitLabIssue } => {
    positive(number);
    if (offset !== undefined) {
      if (number === offset) throw new Error(`gitlab: ${number} equals changeOffset and names no item`);
      return number > offset ? { kind: "change", iid: number - offset } : { kind: "issue", iid: number };
    }
    const issue = probe("issue", number);
    const change = probe("change", number);
    if (issue && change) throw ambiguous(number);
    if (issue) return { kind: "issue", iid: number, payload: issue };
    if (change) return { kind: "change", iid: number, payload: change };
    throw new Error(`gitlab: no Issue or merge request numbered ${number} in ${path}`);
  };
  const read = (number: number): { kind: Kind; payload: GitLabIssue } => {
    const placed = place(number);
    return { kind: placed.kind, payload: placed.payload ?? (one(`${base}/${collection(placed.kind)}/${placed.iid}`) as GitLabIssue) };
  };
  const labelArg = (label: string): string => {
    // `add_labels` and `remove_labels` are comma-separated lists on the host.
    if (!label.trim() || label.includes(",")) throw new Error(`gitlab: label ${JSON.stringify(label)} cannot be sent as one label`);
    return label;
  };

  return {
    listOpenWithAnyLabel(labels) {
      const found = new Map<string, WorkItem>();
      for (const label of labels) {
        for (const kind of ["issue", "change"] as const) {
          for (const payload of all<GitLabIssue>(`${base}/${collection(kind)}?state=opened&labels=${encodeURIComponent(label)}`)) {
            found.set(`${kind}:${payload.iid}`, fromPayload(payload, kind));
          }
        }
      }
      const items = [...found.values()];
      const seen = new Set<number>();
      for (const item of items) {
        if (seen.has(item.number)) throw ambiguous(item.number);
        seen.add(item.number);
      }
      return items;
    },
    item(number) {
      const { kind, payload } = read(number);
      return fromPayload(payload, kind);
    },
    lookup(number): ItemLookup {
      // Tolerant: a failed or ambiguous read is `ok: false`, never a guess.
      try {
        const { kind, payload } = read(number);
        const item = fromPayload(payload, kind);
        return { ok: true, item: { state: item.state, labels: item.labels } };
      } catch {
        return { ok: false };
      }
    },
    notes(number) {
      const { kind, iid } = place(number);
      return fromGitLabNotes(all<GitLabNote>(`${base}/${collection(kind)}/${iid}/notes?sort=asc&order_by=created_at`));
    },
    labelEvents(number) {
      const { kind, iid } = place(number);
      return fromGitLabLabelEvents(all<GitLabLabelEvent>(`${base}/${collection(kind)}/${iid}/resource_label_events`));
    },
    changeFacts(number) {
      const { kind, payload } = read(number);
      if (kind !== "change") throw new Error(`gitlab: ${number} is an Issue, not a merge request`);
      return fromGitLabMergeRequest(payload as GitLabMergeRequest);
    },
    apply(number, effect: ForgeEffect) {
      if (effect.type === "createLabel") {
        try {
          // `409` is "already exists": creation is idempotent. Unlike GitHub's `--force`, colour is left as is.
          glab("api", "--method", "POST", `${base}/labels`, "--raw-field", `name=${labelArg(effect.label)}`, "--raw-field", "color=#d4c5f9");
        } catch (error) {
          if (httpStatusOf(error) !== 409) throw error;
        }
        return;
      }
      const { kind, iid } = place(number);
      const item = `${base}/${collection(kind)}/${iid}`;
      switch (effect.type) {
        case "addLabel":
          glab("api", "--method", "PUT", item, "--raw-field", `add_labels=${labelArg(effect.label)}`);
          return;
        case "removeLabel":
          glab("api", "--method", "PUT", item, "--raw-field", `remove_labels=${labelArg(effect.label)}`);
          return;
        case "comment":
          glab("api", "--method", "POST", `${item}/notes`, "--raw-field", `body=${effect.body}`);
          return;
      }
    },
  };
}
