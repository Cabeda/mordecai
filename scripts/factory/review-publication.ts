import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { latestSignedVerdict, reviewEntries, signedMessage, signedVerifier } from "./verdict-ledger.ts";
import { currentPatchId } from "./patch-id.ts";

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
  const { PR, EXPECTED_HEAD, GITHUB_REPOSITORY, GITHUB_RUN_ID, FACTORY_REVIEW_KEY, REVIEW_OUTCOME } = process.env;
  if (!PR || !/^[1-9]\d*$/.test(PR) || !EXPECTED_HEAD || !sha.test(EXPECTED_HEAD) ||
      !GITHUB_REPOSITORY || !GITHUB_RUN_ID || !FACTORY_REVIEW_KEY || FACTORY_REVIEW_KEY.length < 32) {
    throw new Error("Missing publication context or independent review key");
  }
  const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
  const pr = JSON.parse(gh("pr", "view", PR, "--repo", GITHUB_REPOSITORY, "--json",
    "headRefOid,state,isDraft,isCrossRepository,comments,reviews"));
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
  const body = read("review.md")
    .replace(/<!--\s*factory:(?:reviewed|verdict):[^>]*-->/g, "").trim();
  // Runner-written outcome rides the artifact (each parallel reviewer
  // instance binds its own); the env value remains for manual invocation.
  const outcome = read("agent-outcome").trim() || (REVIEW_OUTCOME ?? "");
  const verdict = existing?.verdict ?? carried?.verdict
    ?? completedVerdict(outcome, read("verdict"), body);
  if (!existing && !carried && verdict) {
    const signature = createHmac("sha256", FACTORY_REVIEW_KEY)
      .update(signedMessage(EXPECTED_HEAD, verdict, patchId)).digest("hex");
    const marker = patchId
      ? `<!-- factory:reviewed:${EXPECTED_HEAD}:${patchId}:${signature} -->`
      : `<!-- factory:reviewed:${EXPECTED_HEAD}:${signature} -->`;
    gh("pr", "comment", PR, "--repo", GITHUB_REPOSITORY, "--body",
      `${body}\n\n<!-- factory:verdict:${verdict} -->\n${marker}`);
  }

  const summary = verdict
    ? "See the signed review on the pull request."
    : `${incompleteReviewSummary(outcome, read("capture-error").trim())} Open the linked run for details. Retry the review after resolving the cause.`;
  gh("api", "--method", "POST", `repos/${GITHUB_REPOSITORY}/check-runs`,
    "-f", "name=Factory Review", "-f", `head_sha=${EXPECTED_HEAD}`, "-f", "status=completed",
    "-f", `conclusion=${verdict ? (verdict === "approve" ? "success" : "failure") : "action_required"}`,
    "-f", `details_url=https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
    "-f", `output[title]=${verdict ?? "Review did not complete"}`, "-f", `output[summary]=${summary}`);
  if (verdict !== "approve") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
