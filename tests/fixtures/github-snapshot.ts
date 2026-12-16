// A captured decision-sweep read in GitHub's REST shapes, translated with the
// live adapter's own functions. Planner tests use it to feed real-looking
// GitHub fixtures through the adapter without a `gh` stub.
import type { Observation } from "../../scripts/factory/decision-plan.ts";
import {
  fromGitHubLookup, fromGitHubComment, fromGitHubEvents, fromGitHubIssue, fromGitHubPull,
  type GitHubLookupFetch, type GitHubComment, type GitHubIssue, type GitHubIssueEvent, type GitHubPull,
} from "../../scripts/factory/forge/github.ts";

export interface GitHubSnapshot {
  issue: GitHubIssue;
  comments: GitHubComment[];
  events: GitHubIssueEvent[];
  blocker?: GitHubLookupFetch;
  pull?: GitHubPull;
}

export function fromGitHubSnapshot(snapshot: GitHubSnapshot): Observation {
  return {
    item: fromGitHubIssue(snapshot.issue),
    notes: snapshot.comments.map(fromGitHubComment),
    labelEvents: fromGitHubEvents(snapshot.events),
    ...(snapshot.blocker ? { blocker: fromGitHubLookup(snapshot.blocker) } : {}),
    ...(snapshot.pull ? { change: fromGitHubPull(snapshot.pull) } : {}),
  };
}
