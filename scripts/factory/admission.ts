/**
 * Admission control for the factory queue.
 *
 * The trigger is the label, so labelling ten issues used to start ten agent runs
 * at once and starve the runners. This decides, from what a restarted process
 * can read, whether *this* issue is the one that should run now:
 *
 *   - its FIFO rank among ready issues is below the free slots
 *     (cap minus actionable Changes), so the oldest go first with no starvation
 *     and up to the cap may run at once, and
 *   - it does not already have an open Change.
 *
 * "Actionable" excludes drafts and Changes waiting on a human, so a queue of
 * things the human has not looked at cannot stop the factory from working.
 *
 * Usage: node scripts/factory/admission.ts --issue <n> [--max <n>] [--force]
 *        node scripts/factory/admission.ts --release <n> | --verify <n>
 * Prints `run` or `skip: <reason>`; with GITHUB_OUTPUT set, writes `run=` too.
 * Exit 0 either way: a skip is a decision, not a failure.
 */
import { loadConfig } from "./config.mjs";
import { issueHasOwnerOffer } from "./issue-authority.ts";
import { parseAttempt, type Reservation } from "./issue-attempt.ts";
import { loginKey } from "./verdict-ledger.ts";
import { deriveState, transition } from "./delivery-state.ts";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export interface IssueRef {
  number: number;
  createdAt: string;
  labels: string[];
  /** Newest lease-claim timestamp (ISO) for this issue, if one was ever written. */
  leaseAt?: string;
  /** Run id that wrote the newest lease: the fencing token for the claim. */
  leaseRun?: string;
  /**
   * Attempt reservations this Issue carries, as `<runId>:<attempt>`. The budget
   * is attempt-scoped while the lease is run-scoped, so a re-run must prove its
   * own attempt was reserved — attempt 1's marker says nothing about attempt 2.
   */
  reservations?: string[];
}

export interface OpenChange {
  number: number;
  headRefName: string;
  labels: string[];
  isDraft: boolean;
  updatedAt: string;
}

export interface AdmissionInput {
  candidate: number;
  issues: IssueRef[];
  openChanges: OpenChange[];
  maxInFlight: number;
  /**
   * A Change counts against the cap only while it is being worked: one that has
   * sat untouched for longer is stuck, running nothing, and must not block new
   * work — otherwise a queue of stuck Changes deadlocks the factory.
   */
  activeHours: number;
  now: string;
  /** Label names from the repo's own vocabulary; the defaults are this repo's. */
  waitingOnHuman?: string[];
  /**
   * Manual/heartbeat dispatch: skip the FIFO rank rule only. Cap, leases,
   * ready/blocked state and the exclusive risk lane still apply.
   */
  force?: boolean;
  /** Lease TTL in hours; a live lease excludes its issue and consumes a slot. */
  leaseTtlHours?: number;
  /** Labels marking the exclusive risk lane (schema/trust changes): one at a time. */
  riskLabels?: string[];
  /**
   * This workflow run's id (GITHUB_RUN_ID). A live lease written by this same
   * run (a re-run attempt resuming its own claim) does not self-block and
   * does not consume a slot against its own candidate.
   */
  liveRunToken?: string;
}

/** A lease is a Claim comment marker: run id (fencing token) + claim time. */
export const LEASE_MARKER = /<!-- factory:lease:([^:\s]+):([^\s]+?) -->/;
export const DEFAULT_LEASE_TTL_HOURS = 2;

export function leaseMarker(runId: string, at: string): string {
  return `<!-- factory:lease:${runId}:${at} -->`;
}

/**
 * A lease freed by the run that produced no work (#57). Age is read from the
 * marker itself, so an epoch stamp sits outside every TTL: the comment is the
 * newest claim (it wins `newestLease`) and no longer live, without trusting
 * the local clock. Fenced by `--release` to the run that holds the lease.
 */
export const RELEASED_AT = "1970-01-01T00:00:00.000Z";

export function releaseMarker(): string {
  return leaseMarker("released", RELEASED_AT);
}

export function parseLease(body: string): { runId: string; at: string } | null {
  const match = LEASE_MARKER.exec(body);
  return match ? { runId: match[1], at: match[2] } : null;
}

/** Live lease timestamp for an issue, if its newest claim is within the TTL. */
export function liveLeaseAt(
  issue: IssueRef,
  now: string,
  leaseTtlHours: number = DEFAULT_LEASE_TTL_HOURS,
): string | undefined {
  if (!issue.leaseAt) return undefined;
  const age = Date.parse(now) - Date.parse(issue.leaseAt);
  return Number.isFinite(age) && age >= 0 && age <= leaseTtlHours * 3_600_000 ? issue.leaseAt : undefined;
}

function isRisk(issue: IssueRef, riskLabels: readonly string[]): boolean {
  return riskLabels.length > 0 && issue.labels.some((l) => riskLabels.includes(l));
}

/**
 * The risk-lane occupant: another risk-labelled issue with an actionable
 * Change or a live lease. Returns its number, or null when the lane is free.
 */
function riskLaneBusy(input: Omit<AdmissionInput, "candidate">, exclude: number): number | null {
  const riskLabels = input.riskLabels ?? [];
  if (!riskLabels.length) return null;
  const byNumber = new Map(input.issues.map((i) => [i.number, i]));
  for (const change of input.openChanges) {
    if (!isActionable(change, input.now, input.activeHours, input.waitingOnHuman)) continue;
    const match = /^factory\/(\d+)-/.exec(change.headRefName);
    const owner = match ? byNumber.get(Number(match[1])) : undefined;
    if (owner && owner.number !== exclude && isRisk(owner, riskLabels)) return owner.number;
  }
  for (const issue of input.issues) {
    if (issue.number !== exclude && isRisk(issue, riskLabels) &&
        liveLeaseAt(issue, input.now, input.leaseTtlHours)) return issue.number;
  }
  return null;
}

export type Admission = { run: boolean; reason: string };

/** Labels that mean "a human owes this a decision", not "the machine must work". */
export const DEFAULT_WAITING_ON_HUMAN = ["needs-human", "factory:blocked"];
export const DEFAULT_READY_LABEL = "ready-for-agent";

/** The full waiting-on-human set for one deployment (custom blocked label included). */
export function waitingOnHumanLabels(blockedLabel = process.env.FACTORY_BLOCKED_LABEL || "factory:blocked"): string[] {
  return ["needs-human", "ready-for-human", "wayfinder:grilling", blockedLabel];
}

const AGENT_BRANCH = /^(factory|opencode)\//;

export function isActionable(
  change: OpenChange,
  now: string,
  activeHours: number,
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
): boolean {
  if (change.isDraft) return false;
  if (!AGENT_BRANCH.test(change.headRefName)) return false;
  if (change.labels.some((label) => waitingOnHuman.includes(label))) return false;
  const age = Date.parse(now) - Date.parse(change.updatedAt);
  return Number.isFinite(age) && age <= activeHours * 3_600_000;
}

/** The open Change an issue already has, if any: `factory/<issue>-<slug>`. */
export function changeForIssue(issue: number, changes: OpenChange[]): OpenChange | undefined {
  const prefix = `factory/${issue}-`;
  return changes.find((c) => c.headRefName.startsWith(prefix));
}

/**
 * The oldest Issue admission would consider: not waiting on a human, and not
 * already carrying a Change. The dispatcher and the admission check must share
 * this predicate, or the heartbeat offers an Issue admission then refuses and
 * the one admission calls "next" is never dispatched.
 */
/** Ready issues oldest-first: not waiting on a human, no open Change yet. */
export function readyIssues(
  issues: IssueRef[],
  openChanges: OpenChange[],
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
  opts?: { now?: string; leaseTtlHours?: number; liveRunToken?: string },
): IssueRef[] {
  const waiting = new Set(waitingOnHuman);
  return issues
    .filter((i) => !i.labels.some((l) => waiting.has(l)))
    .filter((i) => !changeForIssue(i.number, openChanges))
    .filter((i) => !opts?.now || !liveLeaseAt(i, opts.now, opts.leaseTtlHours) ||
      (i.leaseRun !== undefined && i.leaseRun === opts.liveRunToken))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number);
}

/** Live leases among ready issues: each is an implementation already running. */
export function liveLeaseCount(issues: IssueRef[], now: string, leaseTtlHours?: number): number {
  return issues.filter((i) => liveLeaseAt(i, now, leaseTtlHours)).length;
}

export function nextReadyIssue(
  issues: IssueRef[],
  openChanges: OpenChange[],
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
): IssueRef | null {
  return readyIssues(issues, openChanges, waitingOnHuman)[0] ?? null;
}

export function actionableCount(
  openChanges: OpenChange[],
  now: string,
  activeHours: number,
  waitingOnHuman: readonly string[] = DEFAULT_WAITING_ON_HUMAN,
): number {
  return openChanges.filter((c) => isActionable(c, now, activeHours, waitingOnHuman)).length;
}

/**
 * The issues admissible right now: the oldest ready issues within the free
 * slots, where a slot is cap minus actionable Changes minus live leases.
 * Rank is the reservation for simultaneous batches; a lease is the durable
 * reservation once written (TTL expiry frees it after a crash). The risk
 * lane admits at most one risk-labelled issue across leases, Changes and
 * this pick.
 */
/**
 * A live lease occupies a slot only while its Issue has no actionable Change.
 * Delivery leaves the lease live beside the Change it published, so counting
 * both would charge the same Issue twice and idle a free slot until the TTL.
 * The run's own lease is the resumption path, never a second occupant.
 */
function leaseOccupiesSlot(
  input: Omit<AdmissionInput, "candidate">,
  issue: IssueRef,
): boolean {
  if (liveLeaseAt(issue, input.now, input.leaseTtlHours) === undefined) return false;
  if (issue.leaseRun !== undefined && issue.leaseRun === input.liveRunToken) return false;
  return changeForIssue(issue.number, input.openChanges) === undefined;
}

export function pickReadyIssues(input: Omit<AdmissionInput, "candidate">): IssueRef[] {
  const waitingOnHuman = input.waitingOnHuman;
  const ownLeased = (i: IssueRef) =>
    liveLeaseAt(i, input.now, input.leaseTtlHours) !== undefined &&
    i.leaseRun !== undefined && i.leaseRun === input.liveRunToken;
  // Own live leases do not occupy slots against the picker either: the same
  // run resuming its claim must be pickable (picked ⟹ admitted).
  const occupied = actionableCount(input.openChanges, input.now, input.activeHours, waitingOnHuman)
    + input.issues.filter((i) => leaseOccupiesSlot(input, i)).length;
  const slots = input.maxInFlight - occupied;
  if (slots <= 0) return [];
  const ready = readyIssues(input.issues, input.openChanges, waitingOnHuman, {
    now: input.now, leaseTtlHours: input.leaseTtlHours, liveRunToken: input.liveRunToken,
  });
  const riskBusy = riskLaneBusy(input, -1);
  const picked: IssueRef[] = [];
  for (const issue of ready) {
    if (picked.length >= slots) break;
    // An own-leased risk issue is not lane-blocked by itself.
    const laneBusy = ownLeased(issue) ? riskLaneBusy(input, issue.number) : riskBusy;
    if (isRisk(issue, input.riskLabels ?? []) &&
        (laneBusy !== null || picked.some((p) => isRisk(p, input.riskLabels ?? [])))) continue;
    picked.push(issue);
  }
  return picked;
}

export function decideAdmission(input: AdmissionInput): Admission {
  if (!input.issues.some((issue) => issue.number === input.candidate &&
      !issue.labels.some((label) => (input.waitingOnHuman ?? DEFAULT_WAITING_ON_HUMAN).includes(label)))) {
    return { run: false, reason: "issue is closed, unoffered or waiting on a human" };
  }
  const already = changeForIssue(input.candidate, input.openChanges);
  if (already) return { run: false, reason: `already has Change #${already.number}` };

  const waiting = input.waitingOnHuman ?? DEFAULT_WAITING_ON_HUMAN;
  const candidate = input.issues.find((issue) => issue.number === input.candidate);
  if (!candidate) return { run: false, reason: "no ready issue matches this offer" };
  if (candidate.labels.some((label) => waiting.includes(label))) {
    return { run: false, reason: "issue is waiting on a human" };
  }

  // A live lease on the candidate means another run claimed it within the TTL.
  // Not force-bypassed: duplicate protection is safety, not scheduling. The
  // claim is written after admission, so this run's own lease never self-blocks
  // within one attempt; a re-run attempt of the SAME workflow run resumes its
  // own claim (run id matches) instead of stalling until TTL expiry.
  const ownLease = liveLeaseAt(candidate, input.now, input.leaseTtlHours) !== undefined &&
    candidate.leaseRun !== undefined && candidate.leaseRun === input.liveRunToken;
  if (liveLeaseAt(candidate, input.now, input.leaseTtlHours) && !ownLease) {
    return { run: false, reason: `issue #${candidate.number} is leased by run ${candidate.leaseRun ?? "?"}` };
  }

  const inFlight = actionableCount(input.openChanges, input.now, input.activeHours, input.waitingOnHuman);
  const leased = input.issues.filter((i) => leaseOccupiesSlot(input, i)).length;
  const capReason = leased > 0
    ? `${inFlight} actionable Change(s) + ${leased} live lease(s) open (cap ${input.maxInFlight})`
    : `${inFlight} actionable Change(s) open (cap ${input.maxInFlight})`;
  if (!input.force) {
    if (inFlight + leased >= input.maxInFlight) return { run: false, reason: capReason };
    const ready = readyIssues(input.issues, input.openChanges, input.waitingOnHuman, {
      now: input.now, leaseTtlHours: input.leaseTtlHours, liveRunToken: input.liveRunToken,
    });
    const rank = ready.findIndex((issue) => issue.number === input.candidate);
    if (rank < 0) return { run: false, reason: "no ready issue" };
    if (isRisk(candidate, input.riskLabels ?? [])) {
      const busy = riskLaneBusy(input, candidate.number);
      if (busy !== null) return { run: false, reason: `risk lane busy: issue #${busy} in flight` };
      const olderRisk = ready.slice(0, rank).find((i) => isRisk(i, input.riskLabels ?? []));
      if (olderRisk) {
        return { run: false, reason: `older risk issue #${olderRisk.number} goes first (exclusive lane)` };
      }
    }
    const slots = input.maxInFlight - inFlight - leased;
    // Effective rank counts only issues the picker would actually take ahead
    // of the candidate: lane-blocked risk issues (lane busy, or a risk issue
    // already ahead) are skipped by pickReadyIssues without consuming a slot,
    // so they must not consume one here either. Keeps the invariant
    // picked-by-heartbeat ⟹ admitted-by-label.
    const anyRiskBusy = riskLaneBusy(input, -1) !== null;
    let effectiveRank = 0;
    let firstBlocking = ready[0];
    let seenRisk = false;
    for (const ahead of ready.slice(0, rank)) {
      const laneBlocked = isRisk(ahead, input.riskLabels ?? []) && (anyRiskBusy || seenRisk);
      if (isRisk(ahead, input.riskLabels ?? [])) seenRisk = true;
      if (!laneBlocked) {
        if (effectiveRank === 0) firstBlocking = ahead;
        effectiveRank++;
      }
    }
    if (effectiveRank >= slots) {
      return { run: false, reason: `older issue #${firstBlocking.number} goes first (rank ${effectiveRank + 1}, ${slots} free slot(s))` };
    }
  } else {
    // Force skips FIFO rank only — never the cap, leases, or the exclusive
    // risk lane. The heartbeat dispatches with --force, so this branch is
    // the automatic path: a forced second schema change must still refuse
    // while the lane is busy. (Owner override of the lane is a separate,
    // deliberate decision, not a dispatch-mode side effect.)
    if (inFlight + leased >= input.maxInFlight) return { run: false, reason: capReason };
    if (isRisk(candidate, input.riskLabels ?? [])) {
      const busy = riskLaneBusy(input, candidate.number);
      if (busy !== null) return { run: false, reason: `risk lane busy: issue #${busy} in flight` };
    }
  }
  return { run: true, reason: input.force ? "ready issue, under the cap" : "ready issue within the free slots, under the cap" };
}

function gh<T>(args: string[]): T {
  // The picker/recheck jobs run from a workspace root that is not itself a
  // git checkout (runtime + candidate are subdirectories), so gh must get
  // the repository from the environment, not git remote detection.
  const repo = process.env.GITHUB_REPOSITORY;
  const env = repo && !process.env.GH_REPO ? { ...process.env, GH_REPO: repo } : process.env;
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env })) as T;
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * Newest trusted lease claim among an issue's comments. Trust is by author:
 * only comments from the identities that write claims count — on a public
 * repo anyone can post a marker, and an untrusted (possibly future-dated)
 * marker must neither consume a slot nor mask a genuine lease underneath.
 * Selection is by server-side comment time; malformed timestamps are skipped.
 */
export function newestLease(
  comments: Array<{ body: string; createdAt: string; author?: { login: string } }>,
  trustedLogins?: ReadonlySet<string>,
): { runId: string; at: string } | null {
  let best: { runId: string; at: string; commentedAt: number } | null = null;
  // gh reports bot logins bare ("github-actions") in --json author fields
  // while REST reports "github-actions[bot]": compare suffix-insensitively.
  const trusted = trustedLogins ? new Set([...trustedLogins].map(loginKey)) : undefined;
  for (const comment of comments) {
    if (trusted && !(comment.author && trusted.has(loginKey(comment.author.login)))) continue;
    const lease = parseLease(comment.body);
    if (!lease || !Number.isFinite(Date.parse(lease.at))) continue;
    const commentedAt = Date.parse(comment.createdAt);
    if (!best || commentedAt > best.commentedAt) best = { ...lease, commentedAt };
  }
  return best ? { runId: best.runId, at: best.at } : null;
}

function fetchQueue(readyLabel: string, trustedLeaseLogins?: ReadonlySet<string>): { issues: IssueRef[]; openChanges: OpenChange[] } {
  type RawIssue = Omit<IssueRef, "labels" | "leaseAt" | "leaseRun"> & {
    labels: Array<{ name: string }>;
    comments: Array<{ body: string; createdAt: string; author?: { login: string } }>;
  };
  type RawChange = Omit<OpenChange, "labels"> & { labels: Array<{ name: string }> };
  // Oldest-first search: the FIFO snapshot must include the oldest ready
  // issues even past the limit (gh lists newest-first by default).
  const issues = gh<RawIssue[]>([
    "issue", "list", "--state", "open", "--label", readyLabel,
    "--search", "sort:created-asc",
    "--limit", "500", "--json", "number,createdAt,labels,comments",
  ]).map((i) => {
    const lease = newestLease(i.comments ?? [], trustedLeaseLogins);
    const reservations = (i.comments ?? [])
      .map((c) => parseAttempt(c.body, c.author))
      .filter((r): r is Reservation => r !== null && r.issue === i.number)
      .map((r) => `${r.runId}:${r.attempt}`);
    return {
      number: i.number, createdAt: i.createdAt,
      labels: i.labels.map((l) => l.name),
      leaseAt: lease?.at, leaseRun: lease?.runId,
      reservations,
    };
  });
  const openChanges = gh<RawChange[]>([
    "pr", "list", "--state", "open", "--limit", "100", "--json", "number,headRefName,labels,isDraft,updatedAt",
  ]).map((p) => ({ ...p, labels: p.labels.map((l) => l.name) }));
  return { issues, openChanges };
}

function main(args: string[]): number {
  const positive = (value: string | undefined, fallback: number) =>
    value && Number(value) > 0 ? Number(value) : fallback;
  const maxInFlight = positive(flag(args, "--max") ?? process.env.FACTORY_MAX_IN_FLIGHT, loadConfig().limits.concurrentChanges);
  const activeHours = positive(flag(args, "--active-hours") ?? process.env.FACTORY_ACTIVE_HOURS, 2);
  const readyLabel = process.env.FACTORY_READY_LABEL || DEFAULT_READY_LABEL;
  const blockedLabel = process.env.FACTORY_BLOCKED_LABEL || "factory:blocked";
  const waitingOnHuman = waitingOnHumanLabels(blockedLabel);
  // Lease claims are written by the admit job's GITHUB_TOKEN
  // (github-actions[bot]) or, in App-token templates, a configured identity.
  const trustedLeaseLogins = new Set<string>([
    "github-actions[bot]",
    ...Object.values(loadConfig().identities ?? {}).map((v) => (v as { login?: string }).login).filter(Boolean) as string[],
  ]);
  const queue = fetchQueue(readyLabel, trustedLeaseLogins);
  const { openChanges } = queue;
  const now = new Date().toISOString();
  const leaseTtlHours = positive(process.env.FACTORY_LEASE_TTL_HOURS, DEFAULT_LEASE_TTL_HOURS);
  const configRiskLabels = loadConfig().limits?.riskLabels;
  const riskLabels: string[] = process.env.FACTORY_RISK_LABELS
    ? process.env.FACTORY_RISK_LABELS.split(",").map((s) => s.trim()).filter(Boolean)
    : Array.isArray(configRiskLabels) ? configRiskLabels.map(String) : [];

  // Claim: write this run's lease after admission said run. The claim is the
  // fencing token: another run's live lease fails the step (exit 65) so the
  // work jobs downstream stay gated off — never a green wave-through.
  // Fencing token = run id; own-lease refresh (re-run attempt) exits 0 below.
  if (args.includes("--claim")) {
    const target = Number(flag(args, "--claim") ?? process.env.ISSUE_NUMBER ?? "");
    if (!Number.isInteger(target) || target <= 0) {
      console.error("admission: --claim <number> is required");
      return 64;
    }
    const runId = process.env.GITHUB_RUN_ID || "manual";
    const existing = queue.issues.find((i) => i.number === target);
    const claimed = transition(
      deriveState({
        liveLease: existing && liveLeaseAt(existing, now, leaseTtlHours)
          ? { runId: existing.leaseRun ?? "", at: existing.leaseAt ?? now } : null,
        reservation: existing?.reservations
          ?.map((r) => { const [rRun, rAttempt] = r.split(":"); return { runId: rRun, attempt: rAttempt }; })
          .find((r) => r.runId === runId) ?? null,
      }),
      { type: "ClaimRequested", runId, at: now },
    );
    if (claimed.rejection) {
      console.error(claimed.rejection);
      return 65;
    }
    // Own live lease (re-run attempt): fall through and refresh the timestamp.
    const claimArgs = ["issue", "comment", String(target), "--body",
      `${leaseMarker(runId, now)}\nfactory: claiming`];
    if (process.env.GITHUB_REPOSITORY) claimArgs.push("--repo", process.env.GITHUB_REPOSITORY);
    execFileSync("gh", claimArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    console.log(`leased issue #${target} to run ${runId}`);
    return 0;
  }
  // Release: a run that took a lease and produced no work frees the Issue in
  // the same run (#57), so the next dispatch is not refused until the TTL
  // expires. Fenced like the claim: only the run holding the lease may free it.
  if (args.includes("--release")) {
    const target = Number(flag(args, "--release") ?? process.env.ISSUE_NUMBER ?? "");
    if (!Number.isInteger(target) || target <= 0) {
      console.error("admission: --release <number> is required");
      return 64;
    }
    const runId = process.env.GITHUB_RUN_ID || "manual";
    const existing = queue.issues.find((i) => i.number === target);
    const live = existing && liveLeaseAt(existing, now, leaseTtlHours);
    const state = deriveState({
      liveLease: live ? { runId: existing.leaseRun ?? "", at: existing.leaseAt ?? now } : null,
      reservation: existing?.reservations
        ?.map((r) => { const [rRun, rAttempt] = r.split(":"); return { runId: rRun, attempt: rAttempt }; })
        .find((r) => r.runId === runId) ?? null,
    });
    const released = transition(state, { type: "ReleaseRequested", runId });
    if (!released.effects.some((e) => e.type === "ReleaseLease")) {
      if (state.kind === "leased" || state.kind === "working") {
        console.log(`lease on #${target} belongs to run ${state.runId}; not releasing`);
      } else {
        console.log(`no live lease on #${target}; nothing to release`);
      }
      return 0;
    }
    const releaseArgs = ["issue", "comment", String(target), "--body",
      `${releaseMarker()}\nfactory: released`];
    if (process.env.GITHUB_REPOSITORY) releaseArgs.push("--repo", process.env.GITHUB_REPOSITORY);
    execFileSync("gh", releaseArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    console.log(`released issue #${target} (run ${runId})`);
    return 0;
  }
  // Verify: does THIS run's attempt hold the Issue? The claim is written only
  // after admission passed and the attempt was reserved, but the budget is
  // attempt-scoped while the claim is run-scoped: a re-run (same run id, new
  // attempt) may find attempt 1's live claim and have its own reservation
  // refused. So the fence is claim AND reservation for this run + attempt —
  // otherwise the agent runs unbudgeted and its work is discarded downstream.
  if (args.includes("--verify")) {
    const target = Number(flag(args, "--verify") ?? process.env.ISSUE_NUMBER ?? "");
    if (!Number.isInteger(target) || target <= 0) {
      console.error("admission: --verify <number> is required");
      return 64;
    }
    const runId = process.env.GITHUB_RUN_ID || "manual";
    const attempt = process.env.GITHUB_RUN_ATTEMPT || "1";
    const existing = queue.issues.find((i) => i.number === target);
    const live = existing && liveLeaseAt(existing, now, leaseTtlHours);
    const reserved = existing?.reservations?.includes(`${runId}:${attempt}`) ?? false;
    const verified = transition(
      deriveState({
        liveLease: live ? { runId: existing.leaseRun ?? "", at: existing.leaseAt ?? now } : null,
        reservation: existing?.reservations
          ?.map((r) => { const [rRun, rAttempt] = r.split(":"); return { runId: rRun, attempt: rAttempt }; })
          .find((r) => r.runId === runId && r.attempt === attempt)
          ?? existing?.reservations
            ?.map((r) => { const [rRun, rAttempt] = r.split(":"); return { runId: rRun, attempt: rAttempt }; })
            .find((r) => r.runId === (existing.leaseRun ?? "")) ?? null,
      }),
      { type: "ClaimVerified", runId, attempt, reserved },
    );
    // Backstop beyond the machine: no rejection, and the working state is
    // this run holding its own attempt — never a holder-derived leftover.
    const ours = !verified.rejection && verified.state.kind === "working"
      && verified.state.runId === runId && verified.state.attempt === attempt;
    const reason = ours ? "this run holds the claim and its reservation" : (verified.rejection ?? "no live claim");
    console.log(ours ? "run" : `skip: ${reason}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${ours}\n`);
    return 0;
  }
  const repo = process.env.GITHUB_REPOSITORY;
  const pilot = process.env.FACTORY_PILOT_ISSUE;
  const owner = loadConfig().owner;
  const issues = queue.issues.filter((issue) =>
    (!pilot || String(issue.number) === pilot) &&
    (process.env.FACTORY_OWNER_OFFERS_ONLY !== "true" || (repo && issueHasOwnerOffer(repo, String(issue.number), owner))));

  // The dispatcher asks "which Issue next?"; it must get the same answer the
  // admission check will accept, or the heartbeat offers one it then refuses.
  if (args.includes("--pick")) {
    const picked = pickReadyIssues({
      issues, openChanges, maxInFlight, activeHours, waitingOnHuman,
      now, leaseTtlHours, riskLabels,
      liveRunToken: process.env.GITHUB_RUN_ID || undefined,
    });
    console.log(picked.map((issue) => String(issue.number)).join("\n"));
    return 0;
  }

  const issue = Number(flag(args, "--issue") ?? process.env.ISSUE_NUMBER ?? "");
  if (!Number.isInteger(issue) || issue <= 0) {
    console.error("admission: --issue <number> is required (or --pick)");
    return 64;
  }

  const decision = decideAdmission({
    candidate: issue,
    issues,
    openChanges,
    maxInFlight,
    activeHours,
    waitingOnHuman,
    now,
    leaseTtlHours,
    riskLabels,
    liveRunToken: process.env.GITHUB_RUN_ID || undefined,
    force: args.includes("--force"),
  });

  console.log(decision.run ? "run" : `skip: ${decision.reason}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `run=${decision.run}\nreason=${decision.reason}\n`);
  }
  return 0;
}

if (process.argv[1]?.endsWith("admission.ts")) process.exitCode = main(process.argv.slice(2));
