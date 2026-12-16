import { hasOwnerMergeNotice } from "./owner-merge.ts";
import { blockNotice, failureFingerprint, latestBlockedBy, latestBlockReport, reportedBlockKind } from "./block-report.ts";
import { attemptWindowStart, buildBudgetPin, issueAttemptsUsed } from "./issue-attempt.ts";
import { isFactoryCommand, loginKey } from "./verdict-ledger.ts";
import type {
  BlockerItem, DecisionObservation, ForgeEffect, LabelEvent, Note, WorkItem,
} from "./forge/model.ts";

/** One forge-neutral snapshot of a held work item; see `forge/model.ts`. */
export type Observation = DecisionObservation;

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
  observation: Observation;
  item: WorkItem;
  notes: Note[];
  held: boolean;
  pending: boolean;
  lastBlock?: LabelEvent;
  since: string;
  lastRemoval: string;
  decision: boolean;
  unblocked: boolean;
  blocker: number | null;
  blockerItem?: BlockerItem;
  blockerUnreachable: boolean;
  parked: boolean;
  marker: string;
  notified: boolean;
  ownerMergeEligible: boolean;
  recoveryNotes: Note[];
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

export type DecisionEffect = ForgeEffect;

export interface DecisionPlan {
  targets: number[];
  resumed: boolean;
  effects: DecisionEffect[];
}

/** Pure derivation of the decision state from one forge-neutral snapshot. */
export function observeDecision(observation: Observation, context: PlanContext): ObservedDecision {
  const { item, notes, labelEvents } = observation;
  const held = item.labels.some(label => context.heldLabels.includes(label));
  const pending = item.labels.includes(context.pendingLabel);
  const lastBlock = labelEvents.filter(event =>
    event.kind === "added" && context.heldLabels.includes(event.label)).at(-1);
  const since = lastBlock?.at ?? "";
  const decision = notes.some(note =>
    note.author === context.owner && isFactoryCommand(note.body, "/factory resume") && note.createdAt > since);
  const unblocked = notes.some(note =>
    context.publishers.includes(note.author) && /<!-- factory:unblocked:\d+ -->/.test(note.body) && note.createdAt > since);
  const lastRemoval = labelEvents.filter(event =>
    event.kind === "removed" && context.heldLabels.includes(event.label)).at(-1)?.at ?? "";

  let blocker = held ? latestBlockedBy(
    notes
      .filter(note => !lastRemoval || note.createdAt > lastRemoval)
      .map(note => ({ body: note.body, author: note.author })),
    new Set(context.writers),
  ) : null;
  if (!blocker && held && unblocked) {
    const acks = notes
      .filter(note => context.writers.has(note.author) && note.createdAt > since)
      .flatMap(note => [...note.body.matchAll(/<!-- factory:unblocked:(\d+) -->/g)].map(match => Number(match[1])));
    blocker = acks.at(-1) ?? null;
  }
  const blockerUnreachable = Boolean(blocker && observation.blocker && !observation.blocker.ok);
  const blockerItem = blocker && observation.blocker?.ok ? observation.blocker.item : undefined;
  const parked = Boolean(held && blocker && (!pending || unblocked || blockerItem?.state === "closed"));

  const marker = `<!-- factory:decision:${lastBlock?.id ?? item.number} -->`;
  let notified = notes.some(note =>
    context.writers.has(note.author) && note.body.includes(marker));
  const ownerMergeEligible = !notified && item.isChange && lastBlock?.label === "needs-human";
  if (ownerMergeEligible && observation.change) {
    notified = hasOwnerMergeNotice(observation.change.head ?? "",
      notes.map(note => ({ author: note.author, body: note.body, createdAt: note.createdAt })),
      context.owner, { repo: context.repo, number: item.number, key: context.appKey });
  }

  const recoveryNotes = notes.filter(note => loginKey(note.author) === loginKey(context.recoveryWriter));
  const holdId = lastBlock?.id;
  const recoveryPrefix = `<!-- factory:technical-retry:${holdId}:`;
  const alreadyScheduled = Boolean(holdId && recoveryNotes.some(note =>
    note.createdAt >= since && note.body.startsWith(recoveryPrefix)));

  const reports = notes.map(note => ({ body: note.body, author: note.author, createdAt: note.createdAt }));
  const retryReport = holdId && held && !parked && !item.isChange &&
    !item.labels.some(label => ["needs-human", "ready-for-human", "wayfinder:grilling"].includes(label)) &&
    item.labels.includes(context.readyLabel)
    ? latestBlockReport(reports, since, context.publishers) : undefined;
  const technical = Boolean(retryReport?.body.startsWith("<!-- factory:block:technical -->"));
  const diagnosis = technical && retryReport?.body
    ? /^<!-- factory:block:technical -->\r?\n<!-- factory:diagnosis:(unknown|[a-f0-9]{40}):([a-f0-9]{16}) -->/.exec(retryReport.body)
    : null;
  const fingerprint = diagnosis?.[2] ?? failureFingerprint(retryReport?.body.split("**Blocked.**").at(-1)?.split("\nRun:")[0] ?? "");
  // The attempt ledger helpers predate the port and still read `user.login`.
  const attemptComments = notes.map(note => ({ id: note.id ?? 0, body: note.body, user: { login: note.author } }));
  const windowStart = technical ? attemptWindowStart(attemptComments, context.owner, context.recoveryWriter) : 0;
  const priorRetries = recoveryNotes
    .filter(note => typeof note.id === "number" && note.id >= windowStart && /^<!-- factory:technical-retry:\d+:/.test(note.body))
    .map(note => ({ id: note.id as number, body: note.body }));
  const scheduled = priorRetries.filter(note => note.id > windowStart).length;
  const used = Math.max(issueAttemptsUsed(String(item.number), attemptComments, windowStart), scheduled);
  const repeated = priorRetries.some(note =>
    note.body.split("\n")[0]?.endsWith(`:${context.revision}:${fingerprint} -->`));
  const buildChanged = Boolean(diagnosis && diagnosis[1] !== "unknown" && context.revision !== "unknown" && diagnosis[1] !== context.revision);
  const renew = buildChanged && used >= context.attemptsPerTask &&
    !recoveryNotes.some(note => buildBudgetPin(note.body) === context.revision);
  const retry = technical && (alreadyScheduled || renew || (used < context.attemptsPerTask && !repeated));
  const escalation = `<!-- factory:technical-escalation:${holdId}:${context.revision} -->`;
  const escalate = technical && !pending && !retry &&
    !recoveryNotes.some(note => note.body.startsWith(escalation));

  return {
    observation, item, notes, held, pending, lastBlock, since, lastRemoval, decision, unblocked,
    blocker, blockerItem, blockerUnreachable, parked, marker, notified, ownerMergeEligible,
    recoveryNotes, holdId, recoveryPrefix, alreadyScheduled, technical, retryReport, diagnosis,
    fingerprint, windowStart, priorRetries, scheduled, used, repeated, buildChanged, renew, retry,
    escalation, escalate,
  };
}

const pendingLabelEffect = (label: string): DecisionEffect[] => [
  { type: "createLabel", label },
  { type: "addLabel", label },
];

/** Pure transition: turn an observed state into a plan of forge effects. */
export function planDecision(observed: ObservedDecision, context: PlanContext, mode: DecisionMode): DecisionPlan {
  const effects: DecisionEffect[] = [];
  const targets: number[] = [];
  let resumed = false;
  const item = observed.item;
  const pick = mode === "pick";
  const pendingOnly = mode === "pending";
  const complete = mode === "complete";

  if (complete) {
    if (observed.pending && !observed.held) effects.push({ type: "removeLabel", label: context.pendingLabel });
    return { targets, resumed, effects };
  }

  if (observed.held && observed.blocker !== null &&
      (!observed.pending || observed.unblocked || observed.blockerItem?.state === "closed")) {
    if (observed.blockerItem?.state === "closed") {
      if (pick) {
        targets.push(item.number);
        return { targets, resumed, effects };
      }
      if (!pendingOnly) {
        if (context.targeted && !observed.pending) effects.push(...pendingLabelEffect(context.pendingLabel));
        const ack = `<!-- factory:unblocked:${observed.blocker} -->`;
        if (!observed.notes.some(note =>
          context.writers.has(note.author) && note.body.includes(ack) && note.createdAt > observed.since)) {
          effects.push({
            type: "comment",
            body: `${ack}\nBlocker #${observed.blocker} is closed. Resuming this work with a renewed attempt budget.`,
          });
        }
        for (const label of context.heldLabels) {
          if (item.labels.includes(label)) effects.push({ type: "removeLabel", label });
        }
        resumed = true;
      }
      return { targets, resumed, effects };
    }
    if (observed.blockerUnreachable && !observed.decision) return { targets, resumed, effects };
    if (observed.blockerItem?.state === "open" && !observed.decision) {
      const blockerLabels = observed.blockerItem.labels;
      const waiting = context.waitingLabels.filter(label => blockerLabels.includes(label));
      const reasons = [...waiting];
      if (!blockerLabels.includes(context.readyLabel)) reasons.push("missing-ready-label");
      if (reasons.length > 0 && !item.labels.includes("needs-human")) {
        if (pick) {
          targets.push(item.number);
          return { targets, resumed, effects };
        }
        if (!pendingOnly) {
          const marker = `<!-- factory:blocker-waiting:${observed.blocker}:${failureFingerprint(reasons.slice().sort().join(","))} -->`;
          if (!observed.notes.some(note =>
            context.writers.has(note.author) && note.body.includes(marker))) {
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
      targets.push(item.number);
    }
    return { targets, resumed, effects };
  }

  if (observed.decision) {
    if (context.targeted && !observed.pending) effects.push(...pendingLabelEffect(context.pendingLabel));
    const ack = `<!-- factory:resuming:${observed.lastBlock?.id ?? item.number} -->`;
    if (!observed.notes.some(note =>
      context.writers.has(note.author) && note.body.includes(ack))) {
      effects.push({
        type: "comment",
        body: `${ack}\nOwner decision received. Resuming this work with a renewed attempt budget.`,
      });
    }
    for (const label of context.heldLabels) {
      if (item.labels.includes(label)) effects.push({ type: "removeLabel", label });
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
      observed.notes.map(note => ({ body: note.body, author: note.author, createdAt: note.createdAt })),
      observed.since, context.publishers);
    let facts = "";
    if (item.isChange && observed.observation.change) {
      const change = observed.observation.change;
      facts = `head ${(change.head ?? "?").slice(0, 7)} into ${change.base ?? "?"}, mergeable=${change.mergeable ?? "unknown"}`;
    }
    effects.push({ type: "comment", body: `${observed.marker}\n${blockNotice(kind, context.owner, undefined, facts)}` });
  }
  return { targets, resumed, effects };
}
