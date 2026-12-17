import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyHandoff, stageHandoff } from "./trusted-handoff.ts";

const slug = /^[A-Za-z0-9][A-Za-z0-9_-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const positive = /^[1-9]\d{0,14}$/;
const sha = /^[a-f0-9]{40}$/;

export function verifyOwnerBundle(dir: string, repo: string, issue: string, base: string, head: string, currentBase: string) {
  if (base !== currentBase) throw new Error("The default branch has moved. Request a fresh factory run.");
  const candidate = classifyHandoff(dir, repo, issue, base);
  if (candidate.head !== head || candidate.protectedPaths.length === 0) {
    throw new Error("The artifact does not match the validated protected candidate");
  }
  return candidate;
}

export function publicationNotice(paths: string[], command: string): string {
  const files = paths.map(file => `    ${JSON.stringify(file).replaceAll("@", "\\u0040")}`).join("\n");
  const list = files.length <= 8_000 ? files : "Run the command to inspect the complete diff and protected paths.";
  return [
    "**Owner publication required.** The offline gate passed for a candidate that changes protected paths.",
    "Review the candidate and decide whether to open a draft PR. The command displays the diff. Add `--apply` after reviewing it.",
    "The handoff artifact is retained for 30 days. If it expires or the base advances, request a fresh factory run.",
    list,
    `    ${command}`,
  ].filter(Boolean).join("\n\n");
}

/** Wrong arguments. `reason` is empty when the count is wrong (the usage block says it all) and names the argument when a value is. */
export class PublishUsageError extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason ? `Usage: ${reason}` : "Usage");
    this.name = "PublishUsageError";
    this.reason = reason;
  }
}

export function publishBundle(args: string[]): void {
  const [repo, run, attempt, issue, base, head, apply] = args;
  if (args.length !== 6 && args.length !== 7) throw new PublishUsageError("");
  if (!slug.test(repo)) throw new PublishUsageError(`OWNER/REPO must look like owner/name, got ${JSON.stringify(repo)}`);
  for (const [name, value] of [["RUN", run], ["ATTEMPT", attempt], ["ISSUE", issue]]) {
    if (!positive.test(value)) throw new PublishUsageError(`${name} must be a positive whole number, got ${JSON.stringify(value)}`);
  }
  for (const [name, value] of [["BASE", base], ["HEAD", head]]) {
    if (!sha.test(value)) throw new PublishUsageError(`${name} must be a full 40-character lowercase commit SHA, got ${JSON.stringify(value)}`);
  }
  if (apply !== undefined && apply !== "--apply") throw new PublishUsageError(`the only option is --apply, got ${JSON.stringify(apply)}`);
  if (process.env.GITHUB_ACTIONS || process.env.GH_TOKEN || process.env.GITHUB_TOKEN) {
    throw new Error("Run locally with your own GitHub CLI login and unset token overrides");
  }
  const gh = (...params: string[]) => execFileSync("gh", params, {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  const defaultBranch = () => gh("api", `repos/${repo}`, "--jq", ".default_branch");
  const branchHead = (branch: string) => gh("api", `repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "--jq", ".object.sha");
  const branch = defaultBranch();
  const currentBase = branchHead(branch);
  if (base !== currentBase) throw new Error("The default branch has moved. Request a fresh factory run.");
  if (gh("api", `repos/${repo}/issues/${issue}`, "--jq", ".state") !== "open") {
    throw new Error("The issue is no longer open");
  }
  const tmp = mkdtempSync(join(tmpdir(), "mordecai-publish-"));
  try {
    const bare = join(tmp, "repo");
    mkdirSync(bare);
    const git = (...params: string[]) => execFileSync("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=",
      "-c", "credential.helper=!gh auth git-credential", ...params,
    ], { cwd: bare, stdio: ["ignore", "inherit", "inherit"] });
    const remote = `https://github.com/${repo}.git`;
    git("init", "--bare", "--quiet");
    git("fetch", "--no-tags", "--no-recurse-submodules", remote, `refs/heads/${branch}`);
    const download = join(tmp, "download");
    const handoff = join(tmp, "handoff");
    gh("run", "download", run, "--repo", repo, "--name", `factory-handoff-${attempt}`, "--dir", download);
    stageHandoff(download, handoff);
    const candidate = verifyOwnerBundle(handoff, bare, issue, base, head, branchHead(branch));
    if (apply === undefined) {
      console.log("Protected paths", JSON.stringify(candidate.protectedPaths, null, 2));
      git("--no-pager", "log", "--format=fuller", "--no-decorate", "--no-show-signature",
        "--patch", "--no-ext-diff", "--no-textconv", `${base}..${head}`);
      return;
    }
    const candidateBranch = `owner-publication/${issue}-${run}-${attempt}`;
    const existing = gh("pr", "list", "--repo", repo, "--head", candidateBranch, "--state", "open",
      "--json", "url,headRefOid", "--jq", `.[0] | select(.headRefOid == "${head}") | .url`);
    if (existing) { console.log(existing); return; }
    if (defaultBranch() !== branch || branchHead(branch) !== base) {
      throw new Error("The default branch has moved. Request a fresh factory run.");
    }
    // Expect an absent ref. A retry may see this exact head after a prior push.
    const remoteRef = `refs/heads/${candidateBranch}`;
    const existingHead = gh("api", `repos/${repo}/git/matching-refs/heads/${candidateBranch}`, "--jq",
      `.[] | select(.ref == "${remoteRef}") | .object.sha`);
    if (existingHead !== head) {
      git("push", `--force-with-lease=${remoteRef}:`, remote, `${head}:${remoteRef}`);
    }
    if (defaultBranch() !== branch || branchHead(branch) !== base) {
      throw new Error("The branch was staged, but the default branch moved before PR creation");
    }
    console.log(gh("pr", "create", "--repo", repo, "--base", branch, "--head", candidateBranch, "--draft",
      "--title", `Factory proposal for #${issue}`, "--body",
      `Closes #${issue}\n\nOwner-published candidate \`${head}\` from [factory run ${run}, attempt ${attempt}](https://github.com/${repo}/actions/runs/${run}/attempts/${attempt}).`));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
