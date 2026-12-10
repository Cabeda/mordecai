/**
 * Stable patch-id of a pull request's diff — the identity a signed verdict
 * can carry across a merge-only head. One computation method everywhere
 * (`gh pr diff` piped to `git patch-id --stable`) so picker, publisher and
 * merge gate agree on the value; any failure returns null and callers fall
 * back to exact-head review.
 *
 * shortcut: git patch-id ignores whitespace and hunk line numbers, so a
 * whitespace-only variant inherits a verdict. Upgrade to a canonical-diff
 * hash if a whitespace-semantic change (e.g. YAML indent) ever rides a
 * carry-over here.
 */
import { execFileSync, spawnSync } from "node:child_process";

const SHA1 = /^[0-9a-f]{40}$/;

export function patchIdFromDiff(diff: string): string | null {
  if (!diff.trim()) return null;
  const result = spawnSync("git", ["patch-id", "--stable"], {
    input: diff, encoding: "utf8", maxBuffer: 64 << 20,
  });
  if (result.status !== 0) return null;
  const id = (result.stdout ?? "").trim().split(/\s+/)[0] ?? "";
  return SHA1.test(id) ? id : null;
}

export function currentPatchId(repo: string, pr: number): string | null {
  try {
    const diff = execFileSync("gh", ["pr", "diff", String(pr), "--repo", repo], {
      encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"],
    });
    return patchIdFromDiff(diff);
  } catch {
    return null;
  }
}
