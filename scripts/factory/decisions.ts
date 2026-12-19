import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { blockedLabel, legacyLogins, loadConfig, readyLabel as deploymentReadyLabel, resolveRole } from "./config.mjs";
import { runtimePin } from "./block-report.ts";
import { waitingOnHumanLabels } from "./admission.ts";
import { isFactoryCommand, loginKey } from "./verdict-ledger.ts";
import {
  observeDecision, planDecision,
  type DecisionMode, type Observation, type PlanContext,
} from "./decision-plan.ts";
import type { ChangeFacts, Forge, ItemLookup, WorkItem } from "./forge/model.ts";
import { gitHubForge } from "./forge/github.ts";
import { requireRepository } from "./repository.mjs";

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
  // A historical installation login (identities.<id>.legacyLogins) may still
  // appear on pre-migration refunds/claims; keeping it avoids resetting a live
  // budget on upgrade. None by default.
  return new Set([owner, ...legacyLogins(loadConfig()), ...unblockPublishers()]);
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

/**
 * One decisions sweep. The forge defaults to the GitHub adapter; tests and
 * future hosts pass their own, so the sweep itself never names a host API.
 * `argv` and `env` default to the process's and carry the mode flags, target,
 * repository, labels and config overrides. One gap remains: the owner-merge
 * check in owner-merge.ts resolves the merger's login from the process.
 */
export function main(injected?: Forge, argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): string {
  const config = loadConfig(undefined, env);
  const { owner } = config;
  const publishers = [owner, "github-actions[bot]", ...legacyLogins(config),
    ...Object.keys(config.roles).map(role => resolveRole(config, role).login)];
  const writerSet = new Set(publishers);
  const recoveryWriter = resolveRole(config, "janitor").login;
  const revision = runtimePin(env.FACTORY_RUNTIME_SHA || env.RUNTIME_SHA || "");
  const repo = requireRepository(env);
  const forge: Forge = injected ?? gitHubForge(repo, (...args: string[]) => execFileSync("gh", args, {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env,
  }).trim());
  const target = env.FACTORY_DECISION_TARGET ?? "";
  if (target && !/^[1-9]\d*$/.test(target)) throw new Error("FACTORY_DECISION_TARGET must be a positive issue number");
  const pick = argv.includes("--pick");
  const pendingOnly = argv.includes("--pending");
  const complete = argv.includes("--complete");
  if (complete && !target) throw new Error("Completing a resume requires FACTORY_DECISION_TARGET");
  const heldLabels = [...new Set([blockedLabel(env), "needs-human"])];
  const pendingLabel = "factory:resume-pending";
  const trackedLabels = [...heldLabels, pendingLabel];
  const mode: DecisionMode = complete ? "complete" : pendingOnly ? "pending" : pick ? "pick" : "write";
  const context: PlanContext = {
    owner, publishers, writers: writerSet, recoveryWriter, revision, heldLabels,
    blockedLabel: blockedLabel(env), pendingLabel, trackedLabels,
    readyLabel: deploymentReadyLabel(env), waitingLabels: waitingOnHumanLabels(blockedLabel(env)),
    attemptsPerTask: config.limits.attemptsPerTask, repo,
    appKey: env.FACTORY_APP_KEY ?? "", targeted: Boolean(target),
  };

  const blocked = new Map<number, WorkItem>();
  if (target) {
    const item = forge.item(Number(target));
    if (item.state === "open" && item.labels.some(label => trackedLabels.includes(label))) {
      blocked.set(item.number, item);
    }
  } else {
    for (const item of forge.listOpenWithAnyLabel(trackedLabels)) blocked.set(item.number, item);
  }

  const targets: number[] = [];
  let resumed = false;
  for (const item of blocked.values()) {
    // Completion only needs the already-fetched item labels and one removal;
    // it must not depend on notes/events/blocker/change reads.
    if (mode === "complete") {
      const held = item.labels.some(label => heldLabels.includes(label));
      const pending = item.labels.includes(pendingLabel);
      if (pending && !held) forge.apply(item.number, { type: "removeLabel", label: pendingLabel });
      continue;
    }
    const notes = forge.notes(item.number);
    const labelEvents = forge.labelEvents(item.number);
    const snapshot = (extra: Partial<Observation> = {}): Observation => ({ item, notes, labelEvents, ...extra });
    const base = observeDecision(snapshot(), context);
    let blocker: ItemLookup | undefined;
    if (base.blocker !== null) {
      blocker = forge.lookup(base.blocker);
      if (!blocker.ok) {
        console.error(`decisions: blocker #${base.blocker} for issue #${item.number} unreachable; skipping blocker handling`);
      }
    }
    const withoutChange = observeDecision(snapshot({ blocker }), context);
    // The blocker resume/escalation branch returns before any Change check.
    const blockerShortCircuits = Boolean(withoutChange.held && withoutChange.blocker !== null &&
      (!withoutChange.pending || withoutChange.unblocked || withoutChange.blockerItem?.state === "closed") &&
      (withoutChange.blockerItem?.state === "closed" ||
        (withoutChange.blockerUnreachable && !withoutChange.decision) ||
        (withoutChange.blockerItem?.state === "open" && !withoutChange.decision)));
    let change: ChangeFacts | undefined;
    if (item.isChange && mode !== "pending" && withoutChange.ownerMergeEligible && !withoutChange.decision && !blockerShortCircuits) {
      try {
        change = forge.changeFacts(item.number);
      } catch {
        // Unavailable Change metadata must not abort the sweep: treat the notice
        // as unrecognized and post the facts-free notice/pick target.
      }
    }
    let observed = observeDecision(snapshot({ blocker, change }), context);
    let decision = planDecision(observed, context, mode);
    // Fetch Change facts lazily, only when the plan actually posts the held notice.
    if (item.isChange &&
        decision.effects.some(effect => effect.type === "comment" && effect.body.startsWith(`${observed.marker}\n`))) {
      try {
        change = forge.changeFacts(item.number);
        observed = observeDecision(snapshot({ blocker, change }), context);
        decision = planDecision(observed, context, mode);
      } catch {
        // Facts are optional context; keep the plan without them.
      }
    }
    for (const effect of decision.effects) forge.apply(item.number, effect);
    targets.push(...decision.targets);
    resumed ||= decision.resumed;
  }
  const output = mode === "pick" ? `targets=${JSON.stringify(targets.sort((a, b) => a - b))}` : `resumed=${resumed}`;
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${output}\n`);
  else console.log(output);
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
