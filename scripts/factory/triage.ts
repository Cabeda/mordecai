import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { blockedLabel as deploymentBlockedLabel, loadConfig, readyLabel as deploymentReadyLabel, resolveRole, triageMode } from "./config.mjs";
import { isFactoryCommand, loginKey } from "./verdict-ledger.ts";

/**
 * The deterministic publisher half of backlog triage. Agents assess (see the
 * sweeper prompt) and post one marker comment per Issue:
 *   <!-- factory:triage:ready -->    spec complete, not shipped, no open choice
 *   <!-- factory:triage:decision --> a genuine owner choice, with a question
 * This script — never the model — applies the ready label, and only under
 * the configured autonomy level (`triageMode`): off never offers; advise
 * offers only after the owner agrees on the Issue (`/factory agree`); handle
 * offers on the assessment alone. A decision assessment is never offered.
 */

export const TRIAGE_READY = "<!-- factory:triage:ready -->";
export const TRIAGE_DECISION = "<!-- factory:triage:decision -->";
export const AGREE = "/factory agree";

export interface TriageComment { author?: string | null; body?: string | null }
export interface TriageIssue { labels?: Array<{ name: string }> }

const HELD = ["needs-human", "ready-for-human", "wayfinder:grilling", "wayfinder:map",
  "factory:explored", "security", "github_actions"];

export function triageAction(
  mode: "off" | "advise" | "handle",
  issue: TriageIssue,
  comments: TriageComment[],
  owner: string,
  publishers: string[],
  readyLabel: string,
  blockedLabel: string,
): "offer" | "wait-agree" | "wait-assessment" | "decision" | "skip" {
  if (mode === "off") return "skip";
  const labels = new Set((issue.labels ?? []).map((label) => label.name));
  if ([readyLabel, blockedLabel, ...HELD].some((label) => labels.has(label))) return "skip";
  const trusted = new Set(publishers.map(loginKey));
  let assessment: "ready" | "decision" | null = null;
  let assessedAt = -1;
  comments.forEach((comment, index) => {
    if (!trusted.has(loginKey(comment.author ?? ""))) return;
    if (comment.body?.includes(TRIAGE_READY)) { assessment = "ready"; assessedAt = index; }
    else if (comment.body?.includes(TRIAGE_DECISION)) { assessment = "decision"; assessedAt = index; }
  });
  if (!assessment) return "wait-assessment";
  if (assessment === "decision") return "decision";
  if (mode === "handle") return "offer";
  const agreed = comments.some((comment, index) =>
    index > assessedAt && loginKey(comment.author ?? "") === loginKey(owner) && isFactoryCommand(comment.body, AGREE));
  return agreed ? "offer" : "wait-agree";
}

function main(): void {
  const config = loadConfig();
  const mode = triageMode(config);
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  if (!repo) throw new Error("Missing GITHUB_REPOSITORY");
  if (mode === "off") { console.log("triage: off"); return; }
  const readyLabel = deploymentReadyLabel();
  const blockedLabel = deploymentBlockedLabel();
  const publishers = [config.owner, "github-actions[bot]",
    ...Object.keys(config.roles).map((role: string) => resolveRole(config, role).login)];
  const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 << 20 }).trim();
  const issues = JSON.parse(gh("api", `repos/${repo}/issues?state=open&per_page=100`, "--paginate", "--slurp"))
    .flat().filter((issue: { pull_request?: unknown }) => !issue.pull_request);
  let offered = 0;
  for (const issue of issues) {
    const preliminary = triageAction(mode, issue, [], config.owner, publishers, readyLabel, blockedLabel);
    if (preliminary === "skip") continue;
    const comments = JSON.parse(gh("api", `repos/${repo}/issues/${issue.number}/comments?per_page=100`, "--paginate", "--slurp"))
      .flat().map((comment: { user?: { login?: string }; body?: string }) => ({ author: comment.user?.login, body: comment.body }));
    const action = triageAction(mode, issue, comments, config.owner, publishers, readyLabel, blockedLabel);
    console.log(`#${issue.number}: ${action}`);
    if (action !== "offer") continue;
    gh("api", `repos/${repo}/issues/${issue.number}/labels`, "--method", "POST", "-f", `labels[]=${readyLabel}`, "--silent");
    offered += 1;
  }
  console.log(`triage: offered=${offered} mode=${mode}`);
}

// Realpath both sides: consumers invoke this through the scripts/factory
// symlink into .factory-runtime, where argv[1] is the link path.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
