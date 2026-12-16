import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { blockedLabel, loadConfig, readyLabel as deploymentReadyLabel, resolveRole } from "./config.mjs";
import { runtimePin } from "./block-report.ts";
import { waitingOnHumanLabels } from "./admission.ts";
import { isFactoryCommand, loginKey } from "./verdict-ledger.ts";
import {
  observeDecision, planDecision,
  type DecisionBlockerFetch, type DecisionComment, type DecisionEffect, type DecisionEvent,
  type DecisionIssue, type DecisionMode, type DecisionPull, type PlanContext,
} from "./decision-plan.ts";

interface Comment { body?: string; author?: { login?: string } }
// The decide job posts the unblock ack as its role identity (janitor → the
// login factory.json names), never under a literal this file could drift
// from. Derive the set from config, like the publishers list in main().
let unblockPublishersCache: Set<string> | null = null;
function unblockPublishers(): Set<string> {
  if (!unblockPublishersCache) {
    const config = loadConfig();
    unblockPublishersCache = new Set([
      "github-actions[bot]",
      ...Object.keys(config.roles).map(role => resolveRole(config, role).login),
    ]);
  }
  return unblockPublishersCache;
}

/**
 * An authenticated owner command explicitly renews the bounded repair budget.
 * So does a publisher's unblock ack: when the Issue a Change was parked on
 * closes, the decisions sweep resumes it without the owner, and the rounds
 * spent before parking must not count against the resumed work.
 */
export function activeAttempts<T extends Comment>(comments: T[], owner: string): T[] {
  const publishers = new Set([...unblockPublishers()].map(loginKey));
  const resumed = comments.findLastIndex((comment: T) =>
    (comment.author?.login === owner && isFactoryCommand(comment.body, "/factory resume")) ||
    (publishers.has(loginKey(comment.author?.login ?? "")) && (comment.body ?? "").includes("<!-- factory:unblocked:")));
  return comments.slice(resumed + 1);
}

/**
 * Identities allowed to write the ledger markers: the owner and the App's role
 * logins. A marker from anyone else is prose, not a budget mutation — a public
 * repository lets any commenter post the literal, and an unscoped count made
 * the round budget both forgeable and refundable from outside the factory.
 */
export function ledgerWriters(owner: string): Set<string> {
  // The historical installation login still appears on pre-migration
  // refunds/claims; keeping it avoids resetting a live budget on upgrade.
  return new Set([owner, "convocarados-factory[bot]", ...unblockPublishers()]);
}

/**
 * Net Attempts against a budget: substantive attempts minus mechanical refunds.
 *
 * A round that dies before producing a reply (provider outage, step limit,
 * missing runner file) spent no judgement, so it must not spend the budget
 * either — #2233 burned all ten rounds on one head that way. The push job
 * posts `factory:attempt-refund` when it retries such a round; the refund is
 * capped in the workflow (three per window), so this cannot loop forever.
 */
const normLogin = loginKey;

export function netAttempts<T extends Comment>(
  comments: T[],
  owner: string,
  marker: string,
  writers: ReadonlySet<string> = ledgerWriters(owner),
): number {
  const normWriters = new Set([...writers].map(normLogin));
  const active = activeAttempts(comments, owner).filter((c) => normWriters.has(normLogin(c.author?.login ?? "")));
  const spent = active.filter((c) => (c.body ?? "").includes(marker)).length;
  const refunded = active.filter((c) => (c.body ?? "").includes("factory:attempt-refund")).length;
  return Math.max(0, spent - refunded);
}

/** The writer-filtered refund count, for the workflow's own three-refund cap. */
export function refundCount<T extends Comment>(
  comments: T[],
  owner: string,
  writers: ReadonlySet<string> = ledgerWriters(owner),
): number {
  const normWriters = new Set([...writers].map(normLogin));
  return activeAttempts(comments, owner)
    .filter((c) => normWriters.has(normLogin(c.author?.login ?? "")) && (c.body ?? "").includes("factory:attempt-refund"))
    .length;
}

function executeEffect(effect: DecisionEffect, gh: (...args: string[]) => string, repo: string, issue: number): void {
  switch (effect.type) {
    case "createLabel":
      gh("label", "create", effect.label, "--repo", repo, "--color", "d4c5f9", "--force");
      return;
    case "addLabel":
      gh("issue", "edit", String(issue), "--repo", repo, "--add-label", effect.label);
      return;
    case "removeLabel":
      gh("api", "--method", "DELETE", `repos/${repo}/issues/${issue}/labels/${encodeURIComponent(effect.label)}`);
      return;
    case "comment":
      gh("issue", "comment", String(issue), "--repo", repo, "--body", effect.body);
      return;
  }
}

export function main(): void {
  const config = loadConfig();
  const { owner } = config;
  const publishers = [owner, "github-actions[bot]", "convocarados-factory[bot]",
    ...Object.keys(config.roles).map(role => resolveRole(config, role).login)];
  const writerSet = new Set(publishers);
  const recoveryWriter = resolveRole(config, "janitor").login;
  const revision = runtimePin();
  const repo = process.env.GITHUB_REPOSITORY ?? "Cabeda/Convocados";
  const gh = (...args: string[]) => execFileSync("gh", args, {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  }).trim();
  const get = (endpoint: string) => JSON.parse(gh("api", `repos/${repo}/${endpoint}`, "--paginate", "--slurp")).flat();
  const target = process.env.FACTORY_DECISION_TARGET ?? "";
  if (target && !/^[1-9]\d*$/.test(target)) throw new Error("FACTORY_DECISION_TARGET must be a positive issue number");
  const pick = process.argv.includes("--pick");
  const pendingOnly = process.argv.includes("--pending");
  const complete = process.argv.includes("--complete");
  if (complete && !target) throw new Error("Completing a resume requires FACTORY_DECISION_TARGET");
  const heldLabels = [...new Set([blockedLabel(), "needs-human"])];
  const pendingLabel = "factory:resume-pending";
  const trackedLabels = [...heldLabels, pendingLabel];
  const mode: DecisionMode = complete ? "complete" : pendingOnly ? "pending" : pick ? "pick" : "write";
  const context: PlanContext = {
    owner, publishers, writers: writerSet, recoveryWriter, revision, heldLabels,
    blockedLabel: blockedLabel(), pendingLabel, trackedLabels,
    readyLabel: deploymentReadyLabel(), waitingLabels: waitingOnHumanLabels(),
    attemptsPerTask: config.limits.attemptsPerTask, repo,
    appKey: process.env.FACTORY_APP_KEY ?? "", targeted: Boolean(target),
  };

  type RawIssue = DecisionIssue;
  const blocked = new Map<number, RawIssue>();
  if (target) {
    const [issue] = get(`issues/${target}`);
    if (issue.state === "open" && issue.labels.some((label: { name: string }) => trackedLabels.includes(label.name))) {
      blocked.set(issue.number, issue);
    }
  } else {
    for (const label of trackedLabels) {
      for (const issue of get(`issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`)) blocked.set(issue.number, issue);
    }
  }

  const targets: number[] = [];
  let resumed = false;
  for (const issue of blocked.values()) {
    // Completion only needs the already-fetched issue labels and one DELETE;
    // it must not depend on comments/events/blocker/pulls reads.
    if (mode === "complete") {
      const held = issue.labels.some(label => heldLabels.includes(label.name));
      const pending = issue.labels.some(label => label.name === pendingLabel);
      if (pending && !held) gh("api", "--method", "DELETE", `repos/${repo}/issues/${issue.number}/labels/${encodeURIComponent(pendingLabel)}`);
      continue;
    }
    const comments = get(`issues/${issue.number}/comments?per_page=100`) as DecisionComment[];
    const events = get(`issues/${issue.number}/events?per_page=100`) as DecisionEvent[];
    const base = observeDecision({ issue, comments, events }, context);
    let blocker: DecisionBlockerFetch | undefined;
    if (base.blocker !== null) {
      try {
        blocker = { ok: true, issue: get(`issues/${base.blocker}`)[0] };
      } catch {
        blocker = { ok: false };
        console.error(`decisions: blocker #${base.blocker} for issue #${issue.number} unreachable; skipping blocker handling`);
      }
    }
    const withoutPull = observeDecision({ issue, comments, events, blocker }, context);
    // The blocker resume/escalation branch returns before any pull check.
    const blockerShortCircuits = Boolean(withoutPull.held && withoutPull.blocker !== null &&
      (!withoutPull.pending || withoutPull.unblocked || withoutPull.blockerIssue?.state === "closed") &&
      (withoutPull.blockerIssue?.state === "closed" ||
        (withoutPull.blockerUnreachable && !withoutPull.decision) ||
        (withoutPull.blockerIssue?.state === "open" && !withoutPull.decision)));
    let pull: DecisionPull | undefined;
    if (issue.pull_request && mode !== "pending" && withoutPull.ownerMergeEligible && !withoutPull.decision && !blockerShortCircuits) {
      try {
        pull = get(`pulls/${issue.number}`)[0] as DecisionPull;
      } catch {
        // Unavailable PR metadata must not abort the sweep: treat the notice
        // as unrecognized and post the facts-free notice/pick target.
      }
    }
    let observed = observeDecision({ issue, comments, events, blocker, pull }, context);
    let decision = planDecision(observed, context, mode);
    // Fetch PR facts lazily, only when the plan actually posts the held notice.
    if (issue.pull_request &&
        decision.effects.some(effect => effect.type === "comment" && effect.body.startsWith(`${observed.marker}\n`))) {
      try {
        pull = get(`pulls/${issue.number}`)[0] as DecisionPull;
        observed = observeDecision({ issue, comments, events, blocker, pull }, context);
        decision = planDecision(observed, context, mode);
      } catch {
        // Facts are optional context; keep the plan without them.
      }
    }
    for (const effect of decision.effects) executeEffect(effect, gh, repo, issue.number);
    targets.push(...decision.targets);
    resumed ||= decision.resumed;
  }
  const output = mode === "pick" ? `targets=${JSON.stringify(targets.sort((a, b) => a - b))}` : `resumed=${resumed}`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${output}\n`);
  else console.log(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
