import { hasOwnerMergeNotice } from "./owner-merge.ts";
import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { blockedLabel, loadConfig, readyLabel as deploymentReadyLabel, resolveRole } from "./config.mjs";
import { blockNotice, failureFingerprint, latestBlockedBy, latestBlockReport, reportedBlockKind, runtimePin } from "./block-report.ts";
import { waitingOnHumanLabels } from "./admission.ts";
import { attemptWindowStart, buildBudgetPin, issueAttemptsUsed } from "./issue-attempt.ts";
import { isFactoryCommand, loginKey } from "./verdict-ledger.ts";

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

function main(): void {
  const config = loadConfig();
  const { owner } = config;
  const publishers = [owner, "github-actions[bot]", "convocarados-factory[bot]",
    ...Object.keys(config.roles).map(role => resolveRole(config, role).login)];
  const writerSet = new Set(publishers);
  const recoveryWriter = resolveRole(config, "janitor").login;
  const revision = runtimePin();
  const repo = process.env.GITHUB_REPOSITORY ?? "Cabeda/Convocados";
  const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8" }).trim();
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
  const blocked = new Map<number, { number: number; state: string; labels: Array<{ name: string }>; pull_request?: object }>();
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
    const held = issue.labels.some(label => heldLabels.includes(label.name));
    const pending = issue.labels.some(label => label.name === pendingLabel);
    const removeLabel = (label: string) => gh("api", "--method", "DELETE", `repos/${repo}/issues/${issue.number}/labels/${encodeURIComponent(label)}`);
    if (complete) {
      // Only the successful wake step completes this durable handoff. A new
      // hold is left for its own decision rather than being acknowledged here.
      if (pending && !held) removeLabel(pendingLabel);
      continue;
    }
    const comments = get(`issues/${issue.number}/comments?per_page=100`);
    const events = get(`issues/${issue.number}/events?per_page=100`);
    const lastBlock = events.filter((event: { event: string; label?: { name: string } }) =>
      event.event === "labeled" && heldLabels.includes(event.label?.name ?? "")).at(-1);
    const since = lastBlock?.created_at ?? "";
    const decision = comments.findLast((comment: { body: string; created_at: string; user: { login: string } }) =>
      comment.user.login === owner && isFactoryCommand(comment.body, "/factory resume") && comment.created_at > since);
    // Parked on an unrelated blocker: the factory resumes it on its own once
    // the blocker Issue closes. No owner command, no decision block. A marker
    // belongs to the current hold iff no hold has ended after it: the park job
    // comments BEFORE it labels, so the current label event postdates its own
    // marker, while a stale marker predates the removal that ended its park.
    // And `--pick`/`--pending` are read-only modes: pick only targets the
    // Change; the write-capable decide run posts the ack and clears the hold,
    // wake reads the ack back.
    const unblocked = comments.some((comment: { body: string; created_at: string; user: { login: string } }) =>
      publishers.includes(comment.user.login) && comment.body.includes("<!-- factory:unblocked:") && comment.created_at > since);
    const lastRemoval = events.filter((event: { event: string; label?: { name: string } }) =>
      event.event === "unlabeled" && heldLabels.includes(event.label?.name ?? "")).at(-1)?.created_at ?? "";
    let parked = false;
    // Derive the blocker before the eligibility gate: a crash anywhere in
    // the unblock sequence (pending added, ack failed, one hold removed)
    // leaves states the old `held && !pending` gate skipped forever. The
    // branch is eligible while held, while pending carries an ack, or while
    // the blocker is closed; its ack/removal steps are deduped, so
    // re-entering just completes the interrupted handoff.
    let blocker = held ? latestBlockedBy(comments
      .filter((comment: { created_at: string }) => !lastRemoval || comment.created_at > lastRemoval)
      .map((comment: { body: string; user: { login: string } }) => ({ body: comment.body, author: comment.user.login })),
      writerSet) : null;
    if (!blocker && held && unblocked) {
      // A crash between the two hold removals leaves the first removal as
      // `lastRemoval`, filtering out both the park marker and the ack. The
      // trusted ack itself names the blocker; derive it from there (writer
      // filtered, after the current hold began) and recheck it closed below.
      const acks = comments
        .filter((comment: { body: string; user: { login: string }; created_at: string }) =>
          writerSet.has(comment.user.login) && comment.created_at > since)
        .flatMap((comment: { body: string }) => [...comment.body.matchAll(/<!-- factory:unblocked:(\d+) -->/g)].map(match => Number(match[1])));
      blocker = acks.at(-1) ?? null;
    }
    // The blocker Issue can be deleted after the park marker was posted:
    // gh then exits non-zero and execFileSync throws. Isolate the failure to
    // the blocker-dependent branch instead of aborting the whole sweep: an
    // unreachable blocker is never treated as closed (no auto-resume), but
    // an explicit owner resume on this Change still falls through below.
    let blockerIssue: { state?: string; labels?: Array<{ name: string }> } | undefined;
    let blockerUnreachable = false;
    if (blocker) {
      try {
        blockerIssue = get(`issues/${blocker}`)[0];
      } catch {
        blockerUnreachable = true;
        console.error(`decisions: blocker #${blocker} for issue #${issue.number} unreachable; skipping blocker handling`);
      }
    }
    if (held && blocker && (!pending || unblocked || blockerIssue?.state === "closed")) {
        parked = true;
        if (blockerIssue?.state === "closed") {
          if (pick) { targets.push(issue.number); continue; }
          if (!pendingOnly) {
            // Same durable handoff as an owner resume: wake re-reads this
            // Change by its pending label after the holds are gone.
            if (target && !pending) {
              gh("label", "create", pendingLabel, "--repo", repo, "--color", "d4c5f9", "--force");
              gh("issue", "edit", String(issue.number), "--repo", repo, "--add-label", pendingLabel);
            }
            const ack = `<!-- factory:unblocked:${blocker} -->`;
            // Scope the dedupe to the current hold: an ack from an earlier
            // park/unblock cycle for the same blocker number predates `since`,
            // and reusing it would skip the new ack so `--pending` never
            // reads the resume back.
            if (!comments.some((comment: { body: string; user: { login: string }; created_at: string }) =>
              writerSet.has(comment.user.login) && comment.body.includes(ack) && comment.created_at > since)) {
              gh("issue", "comment", String(issue.number), "--repo", repo, "--body", `${ack}\nBlocker #${blocker} is closed. Resuming this work with a renewed attempt budget.`);
            }
            for (const label of heldLabels) {
              if (issue.labels.some((current) => current.name === label)) removeLabel(label);
            }
            resumed = true;
          }
          continue;
        }
        if (blockerUnreachable && !decision) continue;
        // An open blocker is a parked wait, not an unclassified hold: the park
        // comment already said what is owed (auto-resume, or the owner when
        // escalated). Falling through would post a contradicting generic
        // decision notice and let `--pick` target work that cannot move. An
        // explicit owner resume still falls through and clears the holds.
        if (blockerIssue?.state === "open" && !decision) {
          // A blocker queued at park time may since have become unpickable —
          // gained a waiting label admission skips, or lost the ready label.
          // Re-check pickability here and escalate once (deduped by the reason
          // fingerprint) instead of waiting forever beneath a stale
          // "Queued for the factory" comment.
          const blockerLabels = (blockerIssue.labels ?? []).map((current: { name: string }) => current.name);
          const waiting = waitingOnHumanLabels().filter(label => blockerLabels.includes(label));
          const readyLabel = deploymentReadyLabel();
          const reasons = [...waiting];
          if (!blockerLabels.includes(readyLabel)) reasons.push("missing-ready-label");
          if (reasons.length > 0 && !issue.labels.some(label => label.name === "needs-human")) {
            if (pick) { targets.push(issue.number); continue; }
            if (!pendingOnly) {
              const marker = `<!-- factory:blocker-waiting:${blocker}:${failureFingerprint(reasons.slice().sort().join(","))} -->`;
              if (!comments.some((comment: { body: string; user: { login: string } }) =>
                writerSet.has(comment.user.login) && comment.body.includes(marker))) {
                const why = waiting.length > 0
                  ? `now carries ${waiting.map(label => `\`${label}\``).join(", ")}, so the picker will not take it even though it is offered`
                  : `no longer carries \`${readyLabel}\`, so the picker will not offer it`;
                gh("issue", "comment", String(issue.number), "--repo", repo, "--body",
                  `${marker}\n@${owner} blocker #${blocker} ${why}. Clear the hold or fix it yourself; until then this Change cannot move.`);
              }
              gh("issue", "edit", String(issue.number), "--repo", repo, "--add-label", "needs-human");
            }
          }
          continue;
        }
    }
    const marker = `<!-- factory:decision:${lastBlock?.id ?? issue.number} -->`;
    let notified = comments.some((comment: { body: string; user: { login: string } }) =>
      writerSet.has(comment.user.login) && comment.body.includes(marker));
    if (!notified && issue.pull_request && lastBlock?.label?.name === "needs-human") {
      const [pr] = get(`pulls/${issue.number}`);
      notified = hasOwnerMergeNotice(pr.head.sha, comments.map((comment: { body: string; created_at?: string; user: { login: string } }) =>
        ({ author: comment.user.login, body: comment.body, createdAt: comment.created_at })), owner,
        { repo, number: issue.number, key: process.env.FACTORY_APP_KEY ?? "" });
    }
    const recoveryComments = comments.filter((comment: { user: { login: string } }) =>
      loginKey(comment.user.login) === loginKey(recoveryWriter));
    const holdId = lastBlock?.id;
    const recoveryPrefix = `<!-- factory:technical-retry:${holdId}:`;
    const alreadyScheduled = Boolean(holdId && recoveryComments.some((comment: { body: string; created_at: string }) =>
      comment.created_at >= since && comment.body.startsWith(recoveryPrefix)));
    if (pendingOnly) {
      resumed ||= (pending && !held && (!!decision || alreadyScheduled)) || (!held && unblocked);
      continue;
    }
    const reports = comments.map((comment: { body: string; created_at: string; user: { login: string } }) =>
      ({ body: comment.body, author: comment.user.login, createdAt: comment.created_at }));
    const retryReport = holdId && held && !parked && !issue.pull_request &&
      !issue.labels.some(label => ["needs-human", "ready-for-human", "wayfinder:grilling"].includes(label.name)) &&
      issue.labels.some(label => label.name === deploymentReadyLabel())
      ? latestBlockReport(reports, since, publishers) : undefined;
    const technical = retryReport?.body.startsWith("<!-- factory:block:technical -->");
    const diagnosis = technical
      ? /^<!-- factory:block:technical -->\r?\n<!-- factory:diagnosis:(unknown|[a-f0-9]{40}):([a-f0-9]{16}) -->/.exec(retryReport!.body)
      : null;
    // Legacy reports predate runner diagnoses. Compare the trusted report up
    // to the handoff prose or per-run URL to avoid retrying identical failures.
    const fingerprint = diagnosis?.[2] ?? failureFingerprint(retryReport?.body.split("**Blocked.**").at(-1)?.split("\nRun:")[0] ?? "");
    const windowStart = technical ? attemptWindowStart(comments, owner, recoveryWriter) : 0;
    const priorRetries = recoveryComments.filter((comment: { id: number; body: string }) =>
      comment.id >= windowStart && /^<!-- factory:technical-retry:\d+:/.test(comment.body));
    const scheduled = priorRetries.filter((comment: { id: number }) => comment.id > windowStart).length;
    const used = Math.max(issueAttemptsUsed(String(issue.number), comments, windowStart), scheduled);
    const repeated = priorRetries.some((comment: { body: string }) =>
      comment.body.split("\n")[0]?.endsWith(`:${revision}:${fingerprint} -->`));
    const buildChanged = !!diagnosis && diagnosis[1] !== "unknown" && revision !== "unknown" && diagnosis[1] !== revision;
    const renew = buildChanged && used >= config.limits.attemptsPerTask &&
      !recoveryComments.some((comment: { body: string }) => buildBudgetPin(comment.body) === revision);
    const retry = technical && (alreadyScheduled || renew || (used < config.limits.attemptsPerTask && !repeated));
    const escalation = `<!-- factory:technical-escalation:${holdId}:${revision} -->`;
    const escalate = technical && !pending && !retry &&
      !recoveryComments.some((comment: { body: string }) => comment.body.startsWith(escalation));
    if (pick) {
      if (decision || pending || (held && !notified) || retry || escalate) targets.push(issue.number);
      continue;
    }
    if (decision) {
      // Persist before clearing any hold: API/dispatch failures remain visible
      // to the backup picker even after the issue is no longer blocked.
      if (target && !pending) {
        gh("label", "create", pendingLabel, "--repo", repo, "--color", "d4c5f9", "--force");
        gh("issue", "edit", String(issue.number), "--repo", repo, "--add-label", pendingLabel);
      }
      const ack = `<!-- factory:resuming:${lastBlock?.id ?? issue.number} -->`;
      if (!comments.some((comment: { body: string; user: { login: string } }) =>
        writerSet.has(comment.user.login) && comment.body.includes(ack))) {
        gh("issue", "comment", String(issue.number), "--repo", repo, "--body", `${ack}\nOwner decision received. Resuming this work with a renewed attempt budget.`);
      }
      for (const label of heldLabels) {
        if (issue.labels.some((current) => current.name === label)) {
          removeLabel(label);
        }
      }
      resumed = true;
      continue;
    }
    if (retry && held) {
      if (!pending) {
        gh("label", "create", pendingLabel, "--repo", repo, "--color", "d4c5f9", "--force");
        gh("issue", "edit", String(issue.number), "--repo", repo, "--add-label", pendingLabel);
      }
      if (!alreadyScheduled) {
        const marker = `${recoveryPrefix}${revision}:${fingerprint} -->`;
        const renewal = renew ? `\n<!-- factory:budget-build:${revision} -->` : "";
        gh("issue", "comment", String(issue.number), "--repo", repo, "--body",
          `${marker}${renewal}\nRetrying technical failure ${fingerprint} on runtime ${revision}. ${used}/${config.limits.attemptsPerTask} attempts used.`);
      }
      removeLabel(blockedLabel());
      resumed = true;
      continue;
    }
    // A prior dispatch can fail after the hold has been cleared. Keep its
    // marker and pending label so the scheduled wake can recover it. An
    // `unblocked` ack is the same durable handoff: a duplicate decide run
    // (the two holds label in two events) must not strip the pending label
    // between the first decide and its wake.
    if (pending && !held && (alreadyScheduled || unblocked)) continue;
    if (pending && !unblocked) removeLabel(pendingLabel); // A newer block invalidated the old handoff.
    if (escalate) {
      const why = repeated ? "the same failure recurred on this runtime" : "the attempt budget is exhausted";
      gh("issue", "comment", String(issue.number), "--repo", repo, "--body",
        `${escalation}\nTechnical recovery is waiting: ${why}. Failure ${fingerprint}, ${used}/${config.limits.attemptsPerTask} attempts used. Reassess after the cause changes or an owner resume.`);
    }
    if (held && !notified) {
      const kind = reportedBlockKind(comments.map((comment: { body: string; created_at: string; user: { login: string } }) =>
        ({ body: comment.body, author: comment.user.login, createdAt: comment.created_at })), since, publishers);
      // A block that does not say which head it is about goes stale silently:
      // bases move dozens of commits a day here. Name the head when we can.
      let facts = "";
      if (issue.pull_request) {
        try {
          const [pr] = get(`pulls/${issue.number}`);
          facts = `head ${String(pr.head?.sha ?? "?").slice(0, 7)} into ${pr.base?.ref ?? "?"}, mergeable=${pr.mergeable ?? "unknown"}`;
        } catch { facts = ""; }
      }
      gh("issue", "comment", String(issue.number), "--repo", repo, "--body", `${marker}\n${blockNotice(kind, owner, undefined, facts)}`);
    }
  }
  const output = pick ? `targets=${JSON.stringify(targets.sort((a, b) => a - b))}` : `resumed=${resumed}`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${output}\n`);
  else console.log(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
