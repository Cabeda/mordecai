import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SHA = /^[a-f0-9]{40}$/;
const limits = new Map([
  ["status", 16], ["branch", 120], ["title", 300], ["agent-outcome", 32],
  ["pr-body.md", 24_000], ["comment.md", 12_000], ["owner-question.json", 8_000],
  ["change.bundle", 20 * 1024 * 1024], ["review.md", 24_000], ["verdict", 16],
  // Runner-written batch result and the independent reconciliation summary.
  // Binding, manifest and collection stay in the trusted artifact: the model
  // never gets a chance to overwrite them on the way to publication.
  ["batch-result.json", 16_000], ["reconcile.md", 24_000],
]);

/** Copy the protocol's regular files only. Candidate paths never reach the artifact uploader. */
export function stageHandoff(source: string, destination: string): void {
  mkdirSync(destination);
  const directory = lstatSync(source, { throwIfNoEntry: false });
  if (!directory) return;
  if (!directory.isDirectory()) throw new Error("Handoff must be a real directory");
  for (const [name, maximum] of limits) {
    const file = join(source, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) {
      throw new Error(`Invalid handoff file: ${name}`);
    }
    copyFileSync(file, join(destination, name));
  }
}

/**
 * Stage model-written batch/reconciliation evidence by exact name. Only regular
 * files with one link are copied, so a symlink cannot redirect the trusted
 * artifact uploader into candidate-controlled paths.
 */
export function stageReviewHandoff(source: string, destination: string): void {
  mkdirSync(destination, { recursive: true });
  const directory = lstatSync(source, { throwIfNoEntry: false });
  if (!directory) return;
  if (!directory.isDirectory()) throw new Error("Review handoff must be a real directory");
  const allowed = /^(?:batch-b\d{4,}\.(?:json|md)|reconcile\.(?:json|md))$/i;
  for (const name of readdirSync(source)) {
    if (!allowed.test(name)) continue;
    const file = join(source, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 24_000) {
      throw new Error(`Invalid review evidence: ${name}`);
    }
    copyFileSync(file, join(destination, name));
  }
}

export function issueBranch(issue: string): string {
  if (!/^[1-9]\d{0,14}$/.test(issue)) throw new Error("Expected a positive issue number");
  return `factory/${issue}-mordecai`;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  }).trimEnd();
}

const ref = "refs/factory/candidate";
const PROTECTED = /^(\.github\/|\.gitmodules$|\.factory-runtime(?:\/|$)|scripts\/factory(?:\/|$)|\.opencode(?:\/|$)|AGENTS\.md$|factory\.(?:ya?ml|json)$)/;

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  try {
    git(repo, "merge-base", "--is-ancestor", ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

/** Reject protected paths, links and submodules in one computed diff. */
function inspectPaths(repo: string, args: string[], protectedPaths?: Set<string>): void {
  const entries = git(repo, ...args).split("\0");
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const mode = entries[index].split(" ")[1];
    const file = entries[index + 1];
    if (mode === "120000" || mode === "160000" || (PROTECTED.test(file) && !protectedPaths)) {
      throw new Error(`Owner publication required for ${JSON.stringify(file)}`);
    }
    if (PROTECTED.test(file)) protectedPaths?.add(file);
  }
}

/**
 * Reject commits a GitHub App must not publish: workflows, the runtime pin,
 * links and submodules. Applied to issue delivery and to every repair round,
 * including paths removed again before the final head.
 *
 * `trustedBase` (main, for repairs) excludes commits that are already on the
 * trusted branch and makes a merge of main inspect the branch-side delta (the
 * diff from the main-side parent), not main's own history.
 */
export function assertPublishable(repo: string, base: string, head: string, trustedBase?: string): void {
  inspectRange(repo, base, head, trustedBase);
}

function inspectRange(repo: string, base: string, head: string, trustedBase?: string, protectedPaths?: Set<string>): void {
  const tip = git(repo, "rev-parse", "--verify", `${head}^{commit}`);
  if (!isAncestor(repo, base, tip)) throw new Error("Publish range is not a fast-forward");
  const commits = git(repo, "rev-list", `${base}..${tip}`, ...(trustedBase ? ["--not", trustedBase] : []))
    .split("\n").filter(Boolean);
  for (const commit of commits) {
    const parents = git(repo, "rev-list", "--parents", "-n", "1", commit).trim().split(/\s+/).slice(1);
    if (parents.length <= 1) {
      inspectPaths(repo, ["diff-tree", "--root", "-m", "-r", "--raw", "--no-commit-id", "--no-renames", "-z", commit], protectedPaths);
      continue;
    }
    // A merge of main is not a branch-authored change to main. Inspect from
    // the parent already on the trusted branch (the branch-side delta); if no
    // parent is trusted, fail closed on every parent.
    const trustedParents = trustedBase ? parents.filter((parent) => isAncestor(repo, parent, trustedBase)) : [];
    for (const parent of trustedParents.length ? trustedParents : parents) {
      inspectPaths(repo, ["diff", "--raw", "--no-renames", "-z", parent, commit], protectedPaths);
    }
  }
}

function importHandoff(dir: string, repo: string, issue: string, base: string): string {
  if (readFileSync(join(dir, "status"), "utf8").trim() !== "review" ||
      !readFileSync(join(dir, "pr-body.md"), "utf8").trim()) {
    throw new Error("Handoff failed the delivery contract");
  }
  return importCandidateBundle(dir, repo, issue, base);
}

function importCandidateBundle(dir: string, repo: string, issue: string, base: string): string {
  const branch = issueBranch(issue);
  if (!SHA.test(base)) throw new Error("Expected an immutable base commit");
  if (readFileSync(join(dir, "branch"), "utf8").trim() !== branch) {
    throw new Error("Handoff failed the delivery contract");
  }
  const bundle = join(dir, "change.bundle");
  const heads = git(repo, "bundle", "list-heads", bundle);
  if (!new RegExp(`^[a-f0-9]{40} refs/heads/${branch}$`).test(heads)) {
    throw new Error("Bundle must contain exactly the admitted branch");
  }
  git(repo, "fetch", "--no-tags", "--no-recurse-submodules", bundle, `+refs/heads/${branch}:${ref}`);
  const head = git(repo, "rev-parse", "--verify", `${ref}^{commit}`);
  git(repo, "merge-base", "--is-ancestor", base, head);
  const commits = git(repo, "rev-list", `${base}..${head}`).split("\n");
  if (head === base || commits.length > 50) throw new Error("Expected 1–50 candidate commits");

  return head;
}

export function inspectHandoff(dir: string, repo: string, issue: string, base: string): string {
  const head = importHandoff(dir, repo, issue, base);
  assertPublishable(repo, base, head);
  return head;
}

/** Retained work may have no review body. Apply the same App publication guard. */
export function guardRetainedHandoff(dir: string, repo: string, issue: string, base: string): void {
  const head = importCandidateBundle(dir, repo, issue, base);
  assertPublishable(repo, base, head);
}

export function classifyHandoff(dir: string, repo: string, issue: string, base: string) {
  const head = importHandoff(dir, repo, issue, base);
  const protectedPaths = new Set<string>();
  inspectRange(repo, base, head, undefined, protectedPaths);
  return { head, protectedPaths: [...protectedPaths].sort() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "stage" && args.length === 2) stageHandoff(args[0], args[1]);
  else if (command === "stage-review" && args.length === 2) stageReviewHandoff(args[0], args[1]);
  else if (command === "branch" && args.length === 1) console.log(issueBranch(args[0]));
  else if (command === "inspect" && args.length === 4) console.log(inspectHandoff(args[0], args[1], args[2], args[3]));
  else if (command === "classify" && args.length === 4) console.log(JSON.stringify(classifyHandoff(args[0], args[1], args[2], args[3])));
  else if (command === "guard-retained" && args.length === 4) guardRetainedHandoff(args[0], args[1], args[2], args[3]);
  else if (command === "guard" && (args.length === 2 || args.length === 3)) assertPublishable(".", args[0], args[1], args[2]);
  else throw new Error("Usage: trusted-handoff.ts stage|stage-review SOURCE DEST | branch ISSUE | inspect|classify|guard-retained HANDOFF REPO ISSUE BASE | guard BASE HEAD [TRUSTED_BASE]");
}
