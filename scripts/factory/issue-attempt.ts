import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig, resolveRole } from "./config.mjs";
import { issueBranch } from "./trusted-handoff.ts";
import { isFactoryCommand, loginKey } from "./verdict-ledger.ts";

const marker = /^<!-- factory:issue-attempt:([1-9]\d*):([1-9]\d*):([1-9]\d*) -->$/;
const releasedMarker = /^<!-- factory:issue-attempt-released:([1-9]\d*):([1-9]\d*):([1-9]\d*) -->$/;
export const ATTEMPT_LEDGER_ACTOR = "github-actions[bot]";

export interface Reservation {
  issue: number;
  runId: string;
  attempt: string;
}

/**
 * An attempt-ledger marker, or null. The ledger is trusted by author only: on a
 * public repo anyone can post a marker, and a forged one must not convince a
 * later step that this run's attempt was reserved.
 */
const isLedgerActor = (login?: string) =>
  // gh --json reports the bot bare ("github-actions"); REST reports
  // "github-actions[bot]". loginKey maps both to the [bot] form.
  login !== undefined && loginKey(login) === ATTEMPT_LEDGER_ACTOR;

export function parseAttempt(body: string | undefined, author?: { login?: string }): Reservation | null {
  if (!isLedgerActor(author?.login)) return null;
  const parsed = marker.exec(body ?? "");
  if (!parsed) return null;
  return { issue: Number(parsed[1]), runId: parsed[2], attempt: parsed[3] };
}

export interface AttemptComment {
  id: number;
  body?: string;
  user?: { login?: string };
}

/** The attempt ledger's view of forge-neutral notes (the ledger predates the forge port). */
export function attemptHistory(notes: ReadonlyArray<{ id?: number; body: string; author: string }>): AttemptComment[] {
  return notes.map(note => ({ id: note.id ?? 0, body: note.body, user: { login: note.author } }));
}

export function buildBudgetPin(body?: string): string | undefined {
  return /^<!-- factory:technical-retry:\d+:[a-f0-9]{40}:[a-f0-9]{16} -->\r?\n<!-- factory:budget-build:([a-f0-9]{40}) -->/.exec(body ?? "")?.[1];
}

export function attemptWindowStart(history: AttemptComment[], owner: string, recoveryWriter?: string): number {
  return history.reduce((id, comment) =>
    (comment.user?.login?.toLowerCase() === owner.toLowerCase() && isFactoryCommand(comment.body, "/factory resume")) ||
    (recoveryWriter && comment.user?.login && loginKey(comment.user.login) === loginKey(recoveryWriter) && buildBudgetPin(comment.body))
      ? Math.max(id, comment.id) : id, 0);
}

export function issueAttemptsUsed(issue: string, history: AttemptComment[], after: number): number {
  return outstandingAttempts(history).filter(comment =>
    comment.id > after && String(parseAttempt(comment.body, comment.user)?.issue) === issue).length;
}

function outstandingAttempts(history: AttemptComment[]): AttemptComment[] {
  const released = new Set(history.filter(comment => isLedgerActor(comment.user?.login))
    .map(comment => releasedMarker.exec(comment.body ?? "")?.slice(1).join(":"))
    .filter(Boolean));
  return history.filter(comment => {
    const attempt = parseAttempt(comment.body, comment.user);
    return attempt !== null && !released.has(`${attempt.issue}:${attempt.runId}:${attempt.attempt}`);
  });
}

export function issueBudget(
  issue: string,
  record: string,
  owner: string,
  limits: { attemptsPerTask: number; issuesPerDay: number },
  history: AttemptComment[],
  today: AttemptComment[],
  recoveryWriter?: string,
): string | null {
  const match = (comment: AttemptComment) =>
    isLedgerActor(comment.user?.login) ? marker.exec(comment.body ?? "") : null;
  const resume = attemptWindowStart(history, owner, recoveryWriter);
  if (history.some((comment) => match(comment)?.[0] === record)) return "Attempt already reserved";
  if (issueAttemptsUsed(issue, history, resume) >= limits.attemptsPerTask) {
    return "Issue attempt budget exhausted";
  }
  if (outstandingAttempts(today).length >= limits.issuesPerDay) return "Daily issue budget exhausted";
  return null;
}

function runIssueLedger(releaseUnused: boolean): void {
  const { ISSUE = "", GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT } = process.env;
  issueBranch(ISSUE);
  const record = `<!-- factory:issue-attempt:${ISSUE}:${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT} -->`;
  if (!GITHUB_REPOSITORY || !GITHUB_OUTPUT || !marker.test(record)) throw new Error("Missing attempt context");
  const path = `repos/${GITHUB_REPOSITORY}/issues`;
  const gh = (...args: string[]) => execFileSync("gh", ["api", ...args], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  });
  const comments = (endpoint: string): AttemptComment[] => JSON.parse(gh("--paginate", "--slurp", endpoint)).flat();
  const issueEndpoint = `${path}/${ISSUE}/comments`;
  const history = comments(`${issueEndpoint}?per_page=100`);
  if (releaseUnused) {
    // Only the terminal no-work job calls this. Keep the reservation as
    // evidence and settle only the exact attempt belonging to this run.
    const release = `<!-- factory:issue-attempt-released:${ISSUE}:${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT} -->`;
    const ledger = history.filter(comment => isLedgerActor(comment.user?.login));
    if (ledger.some(comment => comment.body === record) && !ledger.some(comment => comment.body === release)) {
      gh("--method", "POST", issueEndpoint, "-f", `body=${release}`);
    }
    return;
  }
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const config = loadConfig();
  const { owner, limits } = config;
  const reason = issueBudget(ISSUE, record, owner, limits,
    history,
    comments(`${path}/comments?per_page=100&since=${day.toISOString()}`), resolveRole(config, "janitor").login);
  if (reason) {
    console.log(reason);
    appendFileSync(GITHUB_OUTPUT, "run=false\n");
    return;
  }
  gh("--method", "POST", issueEndpoint, "-f", `body=${record}`);
  appendFileSync(GITHUB_OUTPUT, "run=true\n");
}

export function settleUnusedAttempt(): void {
  runIssueLedger(true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) runIssueLedger(false);
