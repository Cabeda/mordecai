import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.mjs";
import { issueBranch } from "./trusted-handoff.ts";

interface IssueEvent {
  event: string;
  actor?: { login?: string };
  label?: { name?: string };
}

export function ownerOffered(events: IssueEvent[], owner: string): boolean {
  const latest = events.findLast(({ event, label }: IssueEvent) =>
    (event === "labeled" || event === "unlabeled") && label?.name === "ready-for-agent");
  return latest?.event === "labeled" && latest.actor?.login?.toLowerCase() === owner.toLowerCase();
}

export function issueHasOwnerOffer(repository: string, issue: string, owner: string): boolean {
  issueBranch(issue);
  const events = JSON.parse(execFileSync("gh", [
    "api", "--paginate", "--slurp", `repos/${repository}/issues/${issue}/events`,
  ], { encoding: "utf8" })).flat() as IssueEvent[];
  return ownerOffered(events, owner);
}

function main(): void {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  if (!issueHasOwnerOffer(repository, process.env.ISSUE ?? "", loadConfig().owner)) {
    throw new Error("The current offer must come from the configured owner");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
