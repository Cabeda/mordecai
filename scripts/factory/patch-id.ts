/**
 * Stable patch-id of a pull request's diff — the identity a signed verdict
 * can carry across a merge-only head. One computation method everywhere
 * (`gh pr diff` piped to `git patch-id --verbatim`) so picker, publisher and
 * merge gate agree on the value; any failure returns null and callers fall
 * back to exact-head review.
 *
 * `--verbatim` is deliberate: `--stable` strips whitespace from the patch,
 * which is semantic in Python indentation, Makefile recipes and YAML block
 * structure. An indentation-only push would otherwise inherit an approval for
 * bytes the Reviewer never read. `--verbatim` still ignores hunk offsets, so a
 * merge-only head with the same diff text keeps its verdict.
 */
import { execFileSync, spawnSync } from "node:child_process";

const SHA1 = /^[0-9a-f]{40}$/;

export function patchIdFromDiff(diff: string): string | null {
  if (!diff.trim()) return null;
  const result = spawnSync("git", ["patch-id", "--verbatim"], {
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
