import type {
  BlockerLookup, ChangeFacts, DecisionObservation, Forge, ForgeEffect, LabelEvent, Note, WorkItem,
} from "./model.ts";

/** GitHub REST payload shapes, as `gh api` returns them. Only this adapter reads them. */
export interface GitHubIssue {
  number: number;
  state: string;
  labels: Array<{ name: string }>;
  pull_request?: object;
}
export interface GitHubComment {
  id?: number;
  body: string;
  user: { login: string };
  created_at: string;
}
export interface GitHubIssueEvent {
  id: number;
  event: string;
  label?: { name: string };
  created_at: string;
}
export interface GitHubPull {
  head?: { sha?: string };
  base?: { ref?: string };
  mergeable?: string | boolean | null;
}
export interface GitHubBlockerFetch {
  ok: boolean;
  issue?: { state?: string; labels?: Array<{ name: string }> };
}

const knownState = (state: string | undefined): "open" | "closed" | undefined =>
  state === "open" || state === "closed" ? state : undefined;

export function fromGitHubIssue(issue: GitHubIssue): WorkItem {
  return {
    number: issue.number,
    state: knownState(issue.state) ?? "unknown",
    labels: issue.labels.map(label => label.name),
    isChange: Boolean(issue.pull_request),
  };
}

export function fromGitHubComment(comment: GitHubComment): Note {
  return {
    ...(comment.id !== undefined ? { id: comment.id } : {}),
    body: comment.body,
    author: comment.user.login,
    createdAt: comment.created_at,
  };
}

/**
 * Keeps only label events. GitHub's issue timeline also carries `closed`,
 * `referenced`, `assigned`…; no workflow reads those.
 */
export function fromGitHubEvents(events: GitHubIssueEvent[]): LabelEvent[] {
  return events.flatMap((event): LabelEvent[] => {
    const label = event.label?.name;
    if (!label || (event.event !== "labeled" && event.event !== "unlabeled")) return [];
    return [{ id: event.id, kind: event.event === "labeled" ? "added" : "removed", label, at: event.created_at }];
  });
}

export function fromGitHubPull(pull: GitHubPull): ChangeFacts {
  return {
    ...(pull.head?.sha != null ? { head: String(pull.head.sha) } : {}),
    ...(pull.base?.ref != null ? { base: pull.base.ref } : {}),
    // REST sends a boolean (or null while computing); GraphQL a word. Both print.
    ...(pull.mergeable != null ? { mergeable: String(pull.mergeable) } : {}),
  };
}

export function fromGitHubBlocker(fetch: GitHubBlockerFetch): BlockerLookup {
  if (!fetch.ok) return { ok: false };
  if (!fetch.issue) return { ok: true };
  return {
    ok: true,
    item: { state: knownState(fetch.issue.state) ?? "unknown", labels: (fetch.issue.labels ?? []).map(label => label.name) },
  };
}

export type GhRunner = (...args: string[]) => string;

/** One decision-sweep read, as GitHub returned it. Fixtures and replays use this shape. */
export interface GitHubSnapshot {
  issue: GitHubIssue;
  comments: GitHubComment[];
  events: GitHubIssueEvent[];
  blocker?: GitHubBlockerFetch;
  pull?: GitHubPull;
}

/** The same translation the live adapter applies, over one captured snapshot. */
export function fromGitHubSnapshot(snapshot: GitHubSnapshot): DecisionObservation {
  return {
    item: fromGitHubIssue(snapshot.issue),
    notes: snapshot.comments.map(fromGitHubComment),
    labelEvents: fromGitHubEvents(snapshot.events),
    ...(snapshot.blocker ? { blocker: fromGitHubBlocker(snapshot.blocker) } : {}),
    ...(snapshot.pull ? { change: fromGitHubPull(snapshot.pull) } : {}),
  };
}

/** The GitHub adapter over the `gh` CLI. Command shapes are unchanged from the pre-port sweep. */
export function gitHubForge(repo: string, gh: GhRunner): Forge {
  const get = (endpoint: string) => JSON.parse(gh("api", `repos/${repo}/${endpoint}`, "--paginate", "--slurp")).flat();
  return {
    listOpenWithAnyLabel(labels) {
      const found = new Map<number, WorkItem>();
      for (const label of labels) {
        for (const issue of get(`issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`) as GitHubIssue[]) {
          found.set(issue.number, fromGitHubIssue(issue));
        }
      }
      return [...found.values()];
    },
    item(number) {
      return fromGitHubIssue(get(`issues/${number}`)[0] as GitHubIssue);
    },
    blocker(number) {
      // Same read as `item`, but the planner's tolerant blocker translation:
      // an unrecognised state stays unknown, missing labels are none.
      let fetch: GitHubBlockerFetch;
      try {
        fetch = { ok: true, issue: get(`issues/${number}`)[0] };
      } catch {
        fetch = { ok: false };
      }
      return fromGitHubBlocker(fetch);
    },
    notes(number) {
      return (get(`issues/${number}/comments?per_page=100`) as GitHubComment[]).map(fromGitHubComment);
    },
    labelEvents(number) {
      return fromGitHubEvents(get(`issues/${number}/events?per_page=100`) as GitHubIssueEvent[]);
    },
    changeFacts(number) {
      return fromGitHubPull(get(`pulls/${number}`)[0] as GitHubPull);
    },
    apply(number, effect: ForgeEffect) {
      switch (effect.type) {
        case "createLabel":
          // An upsert: `--force` also resets an existing label's colour.
          gh("label", "create", effect.label, "--repo", repo, "--color", "d4c5f9", "--force");
          return;
        case "addLabel":
          gh("issue", "edit", String(number), "--repo", repo, "--add-label", effect.label);
          return;
        case "removeLabel":
          gh("api", "--method", "DELETE", `repos/${repo}/issues/${number}/labels/${encodeURIComponent(effect.label)}`);
          return;
        case "comment":
          gh("issue", "comment", String(number), "--repo", repo, "--body", effect.body);
          return;
      }
    },
  };
}
