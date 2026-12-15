import { hasOwnerMergeNotice } from "./owner-merge.ts";
import { blockNotice, failureFingerprint, latestBlockedBy, latestBlockReport, reportedBlockKind } from "./block-report.ts";
import { attemptWindowStart, buildBudgetPin, issueAttemptsUsed } from "./issue-attempt.ts";
import { isFactoryCommand, loginKey } from "./verdict-ledger.ts";

export interface DecisionComment {
  id?: number;
  body: string;
  user: { login: string };
  created_at: string;
}
export interface DecisionEvent {
  id: number;
  event: string;
  label?: { name: string };
  created_at: string;
}
export interface DecisionIssue {
  number: number;
  state: string;
  labels: Array<{ name: string }>;
  pull_request?: object;
}
export interface DecisionPull {
  head?: { sha?: string };
  base?: { ref?: string };
  mergeable?: string;
}
export interface DecisionBlockerIssue {
  state?: string;
  labels?: Array<{ name: string }>;
}
export interface DecisionBlockerFetch {
  ok: boolean;
  issue?: DecisionBlockerIssue;
}

export interface RawObservation {
  issue: DecisionIssue;
  comments: DecisionComment[];
  events: DecisionEvent[];
  blocker?: DecisionBlockerFetch;
  pull?: DecisionPull;
}

export interface PlanContext {
  owner: string;
  publishers: string[];
  writers: ReadonlySet<string>;
  recoveryWriter: string;
  revision: string;
  heldLabels: string[];
  blockedLabel: string;
  pendingLabel: string;
  trackedLabels: string[];
  readyLabel: string;
  waitingLabels: string[];
  attemptsPerTask: number;
  repo: string;
  appKey: string;
  targeted: boolean;
}

export type DecisionMode = "write" | "pick" | "pending" | "complete";

export interface ObservedDecision {
  raw: RawObservation;
  issue: DecisionIssue;
  comments: DecisionComment[];
  held: boolean;
  pending: boolean;
  lastBlock?: DecisionEvent;
  since: string;
  lastRemoval: string;
  decision: boolean;
  unblocked: boolean;
  blocker: number | null;
  blockerIssue?: DecisionBlockerIssue;
  blockerUnreachable: boolean;
  parked: boolean;
  marker: string;
  notified: boolean;
  ownerMergeEligible: boolean;
  recoveryComments: Array<DecisionComment & { id?: number }>;
  holdId?: number;
  recoveryPrefix: string;
  alreadyScheduled: boolean;
  technical: boolean;
  retryReport?: { body: string; author: string; createdAt: string };
  diagnosis: RegExpExecArray | null;
  fingerprint: string;
  windowStart: number;
  priorRetries: Array<{ id: number; body: string }>;
  scheduled: number;
  used: number;
  repeated: boolean;
  buildChanged: boolean;
  renew: boolean;
  retry: boolean;
  escalation: string;
  escalate: boolean;
}

export type DecisionEffect =
  | { type: "createLabel"; label: string }
  | { type: "addLabel"; label: string }
  | { type: "removeLabel"; label: string }
  | { type: "comment"; body: string };

export interface DecisionPlan {
  targets: number[];
  resumed: boolean;
  effects: DecisionEffect[];
}

/** Pure derivation of the decision state from one observed GitHub snapshot. */
export function observeDecision(raw: RawObservation, context: PlanContext): ObservedDecision {
  const { issue, comments, events } = raw;
  const held = issue.labels.some(label => context.heldLabels.includes(label.name));
  const pending = issue.labels.some(label => label.name === context.pendingLabel);
  const lastBlock = events.filter(event =>
    event.event === "labeled" && context.heldLabels.includes(event.label?.name ?? "")).at(-1);
  const since = lastBlock?.created_at ?? "";
  const decision = comments.some(comment =>
    comment.user.login === context.owner && isFactoryCommand(comment.body, "/factory resume") && comment.created_at > since);
  const unblocked = comments.some(comment =>
    context.publishers.includes(comment.user.login) && /<!-- factory:unblocked:\d+ -->/.test(comment.body) && comment.created_at > since);
  const lastRemoval = events.filter(event =>
    event.event === "unlabeled" && context.heldLabels.includes(event.label?.name ?? "")).at(-1)?.created_at ?? "";

  let blocker = held ? latestBlockedBy(
    comments
      .filter(comment => !lastRemoval || comment.created_at > lastRemoval)
      .map(comment => ({ body: comment.body, author: comment.user.login })),
    new Set(context.writers),
  ) : null;
  if (!blocker && held && unblocked) {
    const acks = comments
      .filter(comment => context.writers.has(comment.user.login) && comment.created_at > since)
      .flatMap(comment => [...comment.body.matchAll(/<!-- factory:unblocked:(\d+) -->/g)].map(match => Number(match[1])));
    blocker = acks.at(-1) ?? null;
  }
  const blockerUnreachable = Boolean(blocker && raw.blocker && !raw.blocker.ok);
  const blockerIssue = blocker && raw.blocker?.ok ? raw.blocker.issue : undefined;
  const parked = Boolean(held && blocker && (!pending || unblocked || blockerIssue?.state === "closed"));

  const marker = `<!-- factory:decision:${lastBlock?.id ?? issue.number} -->`;
  let notified = comments.some(comment =>
    context.writers.has(comment.user.login) && comment.body.includes(marker));
  const ownerMergeEligible = !notified && Boolean(issue.pull_request) && lastBlock?.label?.name === "needs-human";
  if (ownerMergeEligible && raw.pull) {
    notified = hasOwnerMergeNotice(String(raw.pull.head?.sha ?? ""),
      comments.map(comment => ({ author: comment.user.login, body: comment.body, createdAt: comment.created_at })),
      context.owner, { repo: context.repo, number: issue.number, key: context.appKey });
  }

  const recoveryComments = comments.filter(comment => loginKey(comment.user.login) === loginKey(context.recoveryWriter));
  const holdId = lastBlock?.id;
  const recoveryPrefix = `<!-- factory:technical-retry:${holdId}:`;
  const alreadyScheduled = Boolean(holdId && recoveryComments.some(comment =>
    comment.created_at >= since && comment.body.startsWith(recoveryPrefix)));

  const reports = comments.map(comment => ({ body: comment.body, author: comment.user.login, createdAt: comment.created_at }));
  const retryReport = holdId && held && !parked && !issue.pull_request &&
    !issue.labels.some(label => ["needs-human", "ready-for-human", "wayfinder:grilling"].includes(label.name)) &&
    issue.labels.some(label => label.name === context.readyLabel)
    ? latestBlockReport(reports, since, context.publishers) : undefined;
  const technical = Boolean(retryReport?.body.startsWith("<!-- factory:block:technical -->"));
  const diagnosis = technical && retryReport?.body
    ? /^<!-- factory:block:technical -->\r?\n<!-- factory:diagnosis:(unknown|[a-f0-9]{40}):([a-f0-9]{16}) -->/.exec(retryReport.body)
    : null;
  const fingerprint = diagnosis?.[2] ?? failureFingerprint(retryReport?.body.split("**Blocked.**").at(-1)?.split("\nRun:")[0] ?? "");
  const attemptComments = comments.map(comment => ({ id: comment.id ?? 0, body: comment.body, user: comment.user }));
  const windowStart = technical ? attemptWindowStart(attemptComments, context.owner, context.recoveryWriter) : 0;
  const priorRetries = recoveryComments
    .filter(comment => typeof comment.id === "number" && comment.id >= windowStart && /^<!-- factory:technical-retry:\d+:/.test(comment.body))
    .map(comment => ({ id: comment.id as number, body: comment.body }));
  const scheduled = priorRetries.filter(comment => comment.id > windowStart).length;
  const used = Math.max(issueAttemptsUsed(String(issue.number), attemptComments, windowStart), scheduled);
  const repeated = priorRetries.some(comment =>
    comment.body.split("\n")[0]?.endsWith(`:${context.revision}:${fingerprint} -->`));
  const buildChanged = Boolean(diagnosis && diagnosis[1] !== "unknown" && context.revision !== "unknown" && diagnosis[1] !== context.revision);
  const renew = buildChanged && used >= context.attemptsPerTask &&
    !recoveryComments.some(comment => buildBudgetPin(comment.body) === context.revision);
  const retry = technical && (alreadyScheduled || renew || (used < context.attemptsPerTask && !repeated));
  const escalation = `<!-- factory:technical-escalation:${holdId}:${context.revision} -->`;
  const escalate = technical && !pending && !retry &&
    !recoveryComments.some(comment => comment.body.startsWith(escalation));

  return {
    raw, issue, comments, held, pending, lastBlock, since, lastRemoval, decision, unblocked,
    blocker, blockerIssue, blockerUnreachable, parked, marker, notified, ownerMergeEligible,
    recoveryComments, holdId, recoveryPrefix, alreadyScheduled, technical, retryReport, diagnosis,
    fingerprint, windowStart, priorRetries, scheduled, used, repeated, buildChanged, renew, retry,
    escalation, escalate,
  };
}

const pendingLabelEffect = (label: string): DecisionEffect[] => [
  { type: "createLabel", label },
  { type: "addLabel", label },
];

/** Pure transition: turn an observed state into a plan of GitHub effects. */
export function planDecision(observed: ObservedDecision, context: PlanContext, mode: DecisionMode): DecisionPlan {
  const effects: DecisionEffect[] = [];
  const targets: number[] = [];
  let resumed = false;
  const issue = observed.issue;
  const pick = mode === "pick";
  const pendingOnly = mode === "pending";
  const complete = mode === "complete";

  if (complete) {
    if (observed.pending && !observed.held) effects.push({ type: "removeLabel", label: context.pendingLabel });
    return { targets, resumed, effects };
  }

  if (observed.held && observed.blocker !== null &&
      (!observed.pending || observed.unblocked || observed.blockerIssue?.state === "closed")) {
    if (observed.blockerIssue?.state === "closed") {
      if (pick) {
        targets.push(issue.number);
        return { targets, resumed, effects };
      }
      if (!pendingOnly) {
        if (context.targeted && !observed.pending) effects.push(...pendingLabelEffect(context.pendingLabel));
        const ack = `<!-- factory:unblocked:${observed.blocker} -->`;
        if (!observed.comments.some(comment =>
          context.writers.has(comment.user.login) && comment.body.includes(ack) && comment.created_at > observed.since)) {
          effects.push({
            type: "comment",
            body: `${ack}\nBlocker #${observed.blocker} is closed. Resuming this work with a renewed attempt budget.`,
          });
        }
        for (const label of context.heldLabels) {
          if (issue.labels.some(current => current.name === label)) effects.push({ type: "removeLabel", label });
        }
        resumed = true;
      }
      return { targets, resumed, effects };
    }
    if (observed.blockerUnreachable && !observed.decision) return { targets, resumed, effects };
    if (observed.blockerIssue?.state === "open" && !observed.decision) {
      const blockerLabels = (observed.blockerIssue.labels ?? []).map(current => current.name);
      const waiting = context.waitingLabels.filter(label => blockerLabels.includes(label));
      const reasons = [...waiting];
      if (!blockerLabels.includes(context.readyLabel)) reasons.push("missing-ready-label");
      if (reasons.length > 0 && !issue.labels.some(label => label.name === "needs-human")) {
        if (pick) {
          targets.push(issue.number);
          return { targets, resumed, effects };
        }
        if (!pendingOnly) {
          const marker = `<!-- factory:blocker-waiting:${observed.blocker}:${failureFingerprint(reasons.slice().sort().join(","))} -->`;
          if (!observed.comments.some(comment =>
            context.writers.has(comment.user.login) && comment.body.includes(marker))) {
            const why = waiting.length > 0
              ? `now carries ${waiting.map(label => `\`${label}\``).join(", ")}, so the picker will not take it even though it is offered`
              : `no longer carries \`${context.readyLabel}\`, so the picker will not offer it`;
            effects.push({
              type: "comment",
              body: `${marker}\n@${context.owner} blocker #${observed.blocker} ${why}. Clear the hold or fix it yourself; until then this Change cannot move.`,
            });
          }
          effects.push({ type: "addLabel", label: "needs-human" });
        }
      }
      return { targets, resumed, effects };
    }
  }

  if (pendingOnly) {
    resumed ||= (observed.pending && !observed.held && (observed.decision || observed.alreadyScheduled)) ||
      (!observed.held && observed.unblocked);
    return { targets, resumed, effects };
  }

  if (pick) {
    if (observed.decision || observed.pending || (observed.held && !observed.notified) || observed.retry || observed.escalate) {
      targets.push(issue.number);
    }
    return { targets, resumed, effects };
  }

  if (observed.decision) {
    if (context.targeted && !observed.pending) effects.push(...pendingLabelEffect(context.pendingLabel));
    const ack = `<!-- factory:resuming:${observed.lastBlock?.id ?? issue.number} -->`;
    if (!observed.comments.some(comment =>
      context.writers.has(comment.user.login) && comment.body.includes(ack))) {
      effects.push({
        type: "comment",
        body: `${ack}\nOwner decision received. Resuming this work with a renewed attempt budget.`,
      });
    }
    for (const label of context.heldLabels) {
      if (issue.labels.some(current => current.name === label)) effects.push({ type: "removeLabel", label });
    }
    resumed = true;
    return { targets, resumed, effects };
  }

  if (observed.retry && observed.held) {
    if (!observed.pending) effects.push(...pendingLabelEffect(context.pendingLabel));
    if (!observed.alreadyScheduled) {
      const marker = `${observed.recoveryPrefix}${context.revision}:${observed.fingerprint} -->`;
      const renewal = observed.renew ? `\n<!-- factory:budget-build:${context.revision} -->` : "";
      effects.push({
        type: "comment",
        body: `${marker}${renewal}\nRetrying technical failure ${observed.fingerprint} on runtime ${context.revision}. ${observed.used}/${context.attemptsPerTask} attempts used.`,
      });
    }
    effects.push({ type: "removeLabel", label: context.blockedLabel });
    resumed = true;
    return { targets, resumed, effects };
  }

  if (observed.pending && !observed.held && (observed.alreadyScheduled || observed.unblocked)) {
    return { targets, resumed, effects };
  }
  if (observed.pending && !observed.unblocked) effects.push({ type: "removeLabel", label: context.pendingLabel });
  if (observed.escalate) {
    const why = observed.repeated ? "the same failure recurred on this runtime" : "the attempt budget is exhausted";
    effects.push({
      type: "comment",
      body: `${observed.escalation}\nTechnical recovery is waiting: ${why}. Failure ${observed.fingerprint}, ${observed.used}/${context.attemptsPerTask} attempts used. Reassess after the cause changes or an owner resume.`,
    });
  }
  if (observed.held && !observed.notified) {
    const kind = reportedBlockKind(
      observed.comments.map(comment => ({ body: comment.body, author: comment.user.login, createdAt: comment.created_at })),
      observed.since, context.publishers);
    let facts = "";
    if (issue.pull_request && observed.raw.pull) {
      const pull = observed.raw.pull;
      facts = `head ${String(pull.head?.sha ?? "?").slice(0, 7)} into ${pull.base?.ref ?? "?"}, mergeable=${pull.mergeable ?? "unknown"}`;
    }
    effects.push({ type: "comment", body: `${observed.marker}\n${blockNotice(kind, context.owner, undefined, facts)}` });
  }
  return { targets, resumed, effects };
}
