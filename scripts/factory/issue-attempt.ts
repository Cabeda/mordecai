import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.mjs";
import { issueBranch } from "./trusted-handoff.ts";
import { loginKey } from "./verdict-ledger.ts";

const marker = /^<!-- factory:issue-attempt:([1-9]\d*):([1-9]\d*):([1-9]\d*) -->$/;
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

export function issueBudget(
  issue: string,
  record: string,
  owner: string,
  limits: { attemptsPerTask: number; issuesPerDay: number },
  history: AttemptComment[],
  today: AttemptComment[],
): string | null {
  const match = (comment: AttemptComment) =>
    isLedgerActor(comment.user?.login) ? marker.exec(comment.body ?? "") : null;
  const resume = history.reduce((id, comment) =>
    comment.user?.login?.toLowerCase() === owner.toLowerCase() &&
    comment.body?.trim() === "/factory resume" ? Math.max(id, comment.id) : id, 0);
  if (history.some((comment) => match(comment)?.[0] === record)) return "Attempt already reserved";
  if (history.filter((comment) => comment.id > resume && match(comment)?.[1] === issue).length >= limits.attemptsPerTask) {
    return "Issue attempt budget exhausted";
  }
  if (today.filter(match).length >= limits.issuesPerDay) return "Daily issue budget exhausted";
  return null;
}

function main(): void {
  const { ISSUE = "", GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT } = process.env;
  issueBranch(ISSUE);
  const record = `<!-- factory:issue-attempt:${ISSUE}:${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT} -->`;
  if (!GITHUB_REPOSITORY || !GITHUB_OUTPUT || !marker.test(record)) throw new Error("Missing attempt context");
  const path = `repos/${GITHUB_REPOSITORY}/issues`;
  const gh = (...args: string[]) => execFileSync("gh", ["api", ...args], { encoding: "utf8" });
  const comments = (endpoint: string): AttemptComment[] => JSON.parse(gh("--paginate", "--slurp", endpoint)).flat();
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const { owner, limits } = loadConfig();
  const reason = issueBudget(ISSUE, record, owner, limits,
    comments(`${path}/${ISSUE}/comments?per_page=100`),
    comments(`${path}/comments?per_page=100&since=${day.toISOString()}`));
  if (reason) {
    console.log(reason);
    appendFileSync(GITHUB_OUTPUT, "run=false\n");
    return;
  }
  gh("--method", "POST", `${path}/${ISSUE}/comments`, "-f", `body=${record}`);
  appendFileSync(GITHUB_OUTPUT, "run=true\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
