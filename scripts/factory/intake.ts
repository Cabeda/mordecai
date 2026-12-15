import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blockedLabel as deploymentBlockedLabel, loadConfig, readyLabel as deploymentReadyLabel, triageMode } from "./config.mjs";
import { TRIAGE_READY } from "./triage.ts";

type Issue = {
  state?: string;
  body?: string | null;
  pull_request?: unknown;
  user?: { login?: string; type?: string };
  labels?: Array<{ name: string }>;
};

export function intakeDecision(
  issue: Issue, owner: string, readyLabel: string, blockedLabel: string,
): "queue" | "already-ready" | "held" | "untrusted" | "needs-spec" {
  if (
    !owner || issue.state !== "open" || issue.pull_request ||
    issue.user?.type !== "User" || issue.user.login?.toLowerCase() !== owner.toLowerCase()
  ) return "untrusted";

  const labels = new Set(issue.labels?.map(({ name }) => name));
  if (["needs-human", "ready-for-human", "wayfinder:grilling", "wayfinder:map",
    "factory:explored", "security", "github_actions", blockedLabel].some((label) => labels.has(label))) {
    return "held";
  }
  if (labels.has(readyLabel)) return "already-ready";

  // The trusted owner may use either a conventional acceptance section or a
  // Wayfinder testing section. This is a completeness check, not a model prompt.
  let body = issue.body ?? "";
  let previousBody: string;
  do {
    previousBody = body;
    body = body.replace(/<!--[\s\S]*?-->/g, "");
  } while (body !== previousBody);
  const spec = body.match(/^#{1,6}\s+(?:acceptance(?: criteria)?|testing decisions|verification)\s*:?[^\S\n]*\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/im);
  if (!spec?.[1]?.split("\n").some((line) => /[\p{L}\p{N}].{9,}/u.test(line.trim()))) {
    return "needs-spec";
  }
  return "queue";
}

function main() {
  const { GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_OUTPUT, FACTORY_PAUSED } = process.env;
  if (FACTORY_PAUSED === "true") return;
  if (!GITHUB_EVENT_PATH || !GITHUB_REPOSITORY || !GITHUB_OUTPUT) throw new Error("Missing GitHub issue context");
  const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8"));
  const number: unknown = event.issue?.number;
  if (event.action !== "opened" || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return;

  const config = loadConfig();
  const mode = triageMode(config);
  if (mode === "off") return;
  if (event.sender?.type !== "User" || event.sender?.login?.toLowerCase() !== config.owner?.toLowerCase()) return;

  const readyLabel = deploymentReadyLabel();
  const blockedLabel = deploymentBlockedLabel();
  // Re-read mutable labels, status and description instead of authorizing a
  // stale snapshot. A failed read or write never enables implementation.
  const issue = JSON.parse(execFileSync("gh", [
    "api", `repos/${GITHUB_REPOSITORY}/issues/${number}`,
  ], { encoding: "utf8" })) as Issue;
  const decision = intakeDecision(issue, config.owner, readyLabel, blockedLabel);
  console.log(`Issue #${number}: ${decision}`);
  if (decision !== "queue") return;
  if (mode === "advise") {
    // Advise level: assess on the record and wait for the owner's agreement;
    // the triage publisher applies the label only after `/factory agree`.
    execFileSync("gh", ["api", `repos/${GITHUB_REPOSITORY}/issues/${number}/comments`,
      "--method", "POST", "-f", `body=${TRIAGE_READY}\nSpec complete. Comment \`/factory agree\` to offer this Issue to the factory.`, "--silent"], { stdio: "inherit" });
    return;
  }

  execFileSync("gh", [
    "api", `repos/${GITHUB_REPOSITORY}/issues/${number}/labels`,
    "--method", "POST", "-f", `labels[]=${readyLabel}`, "--silent",
  ], {
    stdio: "inherit",
  });
  // Labels written with GITHUB_TOKEN don't emit another workflow run.
  // This same run continues through the ordinary admission and delivery jobs.
  appendFileSync(GITHUB_OUTPUT, "queued=true\n");
}

// Realpath both sides: consumers invoke this through the scripts/factory
// symlink into .factory-runtime, where argv[1] is the link path and
// import.meta.url is the real file — the naive comparison never fires.
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) main();
