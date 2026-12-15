import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DEFAULT_READY_LABEL } from "./admission.ts";
import { blockedLabel } from "./config.mjs";

interface Issue {
  number: number;
  labels: Array<{ name: string }>;
  pull_request?: object;
}

interface Pull {
  number: number;
  head: { ref: string; repo: { full_name: string } | null };
}

const routes = {
  "Hold to diagnose": "Check the latest hold evidence and recover technical work.",
  "Open factory PR": "Continue with the existing PR through repair and review.",
  "Human-routed": "Check the recorded decision, protected change or human assignment.",
  "Offered to factory": "Evaluate with admission on the next wake.",
  "Planning map": "Refine the plan or assess its implementation issues.",
  "Expert finding": "Check the evidence and decide whether to offer implementation.",
  "Needs triage": "Review acceptance, dependencies and shipped behavior.",
} as const;

type Route = keyof typeof routes;
interface BacklogRow { number: number; route: Route; change?: number }
type ReadGitHub = (args: string[]) => string;
const validRepo = /^[\w.-]+\/[\w.-]+$/;

function pages<T>(read: ReadGitHub, repo: string, collection: "issues" | "pulls"): T[] {
  const response: unknown = JSON.parse(read([
    "api", `repos/${repo}/${collection}?state=open&per_page=100`, "--paginate", "--slurp",
  ]));
  if (!Array.isArray(response) || !response.length || !response.every(Array.isArray)) {
    throw new Error(`Invalid open ${collection === "issues" ? "issue" : "pull request"} inventory`);
  }
  return response.flat() as T[];
}

function routeIssue(issue: Issue, ready: string, blocked: string, change?: number): Route {
  const labels = new Set(issue.labels.map(label => label.name));
  if (labels.has(blocked)) return "Hold to diagnose";
  if (change) return "Open factory PR";
  if (["needs-human", "ready-for-human", "wayfinder:grilling", "security", "github_actions"].some(label => labels.has(label))) {
    return "Human-routed";
  }
  if (labels.has("wayfinder:map")) return "Planning map";
  if (labels.has(ready)) return "Offered to factory";
  return labels.has("factory:explored") ? "Expert finding" : "Needs triage";
}

export function collectBacklog(repo: string, ready: string, blocked: string, read: ReadGitHub): BacklogRow[] {
  if (!validRepo.test(repo)) throw new Error("Invalid GitHub repository");
  const issues = pages<Issue>(read, repo, "issues").filter(issue => !issue.pull_request);
  const pulls = pages<Pull>(read, repo, "pulls");
  const changes = new Map<number, number>();
  for (const pull of pulls) {
    if (pull.head.repo?.full_name.toLowerCase() !== repo.toLowerCase()) continue;
    const match = /^factory\/([1-9]\d*)-/.exec(pull.head.ref);
    if (match) changes.set(Number(match[1]), pull.number);
  }
  return issues.sort((a, b) => a.number - b.number).map(issue => {
    const change = changes.get(issue.number);
    return { number: issue.number, route: routeIssue(issue, ready, blocked, change), change };
  });
}

export function renderBacklog(repo: string, rows: BacklogRow[]): string {
  const base = `https://github.com/${repo}`;
  return [
    "### Open issue backlog",
    "",
    `${rows.length} open issues scanned. Routes reflect current GitHub state.`,
    "",
    "| Route | Count | Next action |",
    "| --- | ---: | --- |",
    ...Object.entries(routes).map(([route, next]) =>
      `| ${route} | ${rows.filter(row => row.route === route).length} | ${next} |`),
    "",
    "<details><summary>Issues by route</summary>",
    "",
    "| Issue | Route | Open factory PR |",
    "| --- | --- | --- |",
    ...rows.map(row => `| [#${row.number}](${base}/issues/${row.number}) | ${row.route} | ${row.change ? `[#${row.change}](${base}/pull/${row.change})` : "—"} |`),
    "",
    "</details>",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const read: ReadGitHub = args => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const repo = process.env.GITHUB_REPOSITORY ?? read(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
  const ready = process.env.FACTORY_READY_LABEL || DEFAULT_READY_LABEL;
  const blocked = blockedLabel();
  console.log(renderBacklog(repo, collectBacklog(repo, ready, blocked, read)));
}
