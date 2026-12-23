import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { latestSignedVerdict, reviewEntries, signedMessage, signedVerifier } from "./verdict-ledger.ts";
import { currentPatchId } from "./patch-id.ts";
import type { PublicationResult } from "./review-batches.ts";

const sha = /^[a-f0-9]{40}$/;

export function completedVerdict(outcome: string, rawVerdict: string, body: string): "approve" | "refuse" | null {
  const verdict = rawVerdict.trim();
  return outcome === "success" && body.trim() && (verdict === "approve" || verdict === "refuse")
    ? verdict : null;
}

function incompleteReviewSummary(outcome: string, captureError: string): string {
  if (outcome === "capture-failed") return captureError || "The runner could not prepare the review inputs.";
  if (outcome === "invalid-handoff") return "The runner rejected the review output.";
  if (outcome === "failure") return "The reviewer process failed.";
  if (outcome === "cancelled") return "The reviewer process was cancelled.";
  if (outcome === "success") return "The reviewer ended without a valid verdict and review body.";
  return "The reviewer did not produce a result.";
}

function main(): void {
  const { PR, EXPECTED_HEAD, GITHUB_REPOSITORY, GITHUB_RUN_ID, FACTORY_REVIEW_KEY, REVIEW_OUTCOME, REVIEW_BATCH_RESULT_FILE } = process.env;
  const { FACTORY_NATIVE_APPROVALS, REVIEWER_LOGIN } = process.env;
  const nativeApprovals = FACTORY_NATIVE_APPROVALS === "true" && Boolean(REVIEWER_LOGIN);
  if (!PR || !/^[1-9]\d*$/.test(PR) || !EXPECTED_HEAD || !sha.test(EXPECTED_HEAD) ||
      !GITHUB_REPOSITORY || !GITHUB_RUN_ID || !FACTORY_REVIEW_KEY || FACTORY_REVIEW_KEY.length < 32) {
    throw new Error("Missing publication context or independent review key");
  }
  const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
  const fields = "headRefOid,state,isDraft,isCrossRepository,comments,reviews" +
    (nativeApprovals ? ",author" : "");
  const pr = JSON.parse(gh("pr", "view", PR, "--repo", GITHUB_REPOSITORY, "--json",
    REVIEW_BATCH_RESULT_FILE ? `${fields},baseRefOid` : fields));
  if (pr.headRefOid !== EXPECTED_HEAD || pr.state !== "OPEN" || pr.isDraft || pr.isCrossRepository !== false) {
    console.log("Review superseded before publication");
    return;
  }

  const read = (file: string) => {
    try { return readFileSync(join(".factory-review", file), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  };
  const latest = latestSignedVerdict(reviewEntries(pr), { verify: signedVerifier(FACTORY_REVIEW_KEY) });
  const existing = latest?.head === EXPECTED_HEAD ? latest : null;
  // Recomputed here, under the publishing credential — never taken from the
  // reviewer job's artifact. A signed verdict for this same diff on an
  // earlier head carries over a merge-only push: no new comment, but the
  // check below still lands on this exact head.
  const patchId = currentPatchId(GITHUB_REPOSITORY, Number(PR));
  const carried = !existing && latest?.patchId && patchId && latest.patchId === patchId
    ? latest : null;
  // Batched reviews consolidate through an independent reconciliation. The
  // runner-written result gates every signature: incomplete, duplicate, stale
  // or malformed batch evidence can never produce an approval check (#162).
  const batch = REVIEW_BATCH_RESULT_FILE
    ? JSON.parse(readFileSync(REVIEW_BATCH_RESULT_FILE, "utf8")) as PublicationResult : null;
  const body = (batch ? read("reconcile.md") : read("review.md"))
    .replace(/<!--\s*factory:(?:reviewed|verdict):[^>]*-->/g, "").trim();
  // Runner-written outcome rides the artifact (each parallel reviewer
  // instance binds its own); the env value remains for manual invocation.
  const outcome = read("agent-outcome").trim() || (REVIEW_OUTCOME ?? "");
  const batchComplete = batch?.complete === true && batch.head === EXPECTED_HEAD &&
    batch.base === pr.baseRefOid && outcome === "success" && body !== "" && /^(approve|refuse)$/.test(batch.verdict);
  const completed = batch ? (batchComplete ? batch.verdict : null) : completedVerdict(outcome, read("verdict"), body);
  // An incomplete attempt can run concurrently with a completed review. Keep
  // verified evidence for this exact head, and require complete batch evidence
  // before publishing anything based on a different head or a new verdict.
  const verdict = existing?.verdict ?? (batch && !batchComplete ? null : carried?.verdict ?? completed);
  if (!existing && !carried && verdict) {
    const signature = createHmac("sha256", FACTORY_REVIEW_KEY)
      .update(signedMessage(EXPECTED_HEAD, verdict, patchId)).digest("hex");
    const marker = patchId
      ? `<!-- factory:reviewed:${EXPECTED_HEAD}:${patchId}:${signature} -->`
      : `<!-- factory:reviewed:${EXPECTED_HEAD}:${signature} -->`;
    const signedBody = `${body}\n\n<!-- factory:verdict:${verdict} -->\n${marker}`;
    const author = pr.author?.login?.toLowerCase();
    let submitted = false;
    if (nativeApprovals && verdict === "approve" && author && author !== REVIEWER_LOGIN?.toLowerCase()) {
      try {
        gh("api", "--method", "POST", `repos/${GITHUB_REPOSITORY}/pulls/${PR}/reviews`,
          "-f", "event=APPROVE", "-f", `commit_id=${EXPECTED_HEAD}`, "-f", `body=${signedBody}`);
        submitted = true;
      } catch {
        console.warn("GitHub did not accept a formal approval. Publishing the signed verdict as a comment.");
      }
    }
    if (!submitted) gh("pr", "comment", PR, "--repo", GITHUB_REPOSITORY, "--body", signedBody);
  }

  const summary = verdict
    ? "See the signed review on the pull request."
    : `${batch?.reasons.slice(0, 5).join("; ").slice(0, 900) || incompleteReviewSummary(outcome, read("capture-error").trim())} Open the linked run for details. Retry the review after resolving the cause.`;
  gh("api", "--method", "POST", `repos/${GITHUB_REPOSITORY}/check-runs`,
    "-f", "name=Factory Review", "-f", `head_sha=${EXPECTED_HEAD}`, "-f", "status=completed",
    "-f", `conclusion=${verdict ? (verdict === "approve" ? "success" : "failure") : "action_required"}`,
    "-f", `details_url=https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
    "-f", `output[title]=${verdict ?? "Review did not complete"}`, "-f", `output[summary]=${summary}`);
  // A published refusal succeeded as a job. Its required check still blocks merge.
  if (verdict === null) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
