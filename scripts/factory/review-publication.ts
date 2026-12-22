import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { latestSignedVerdict, reviewEntries, signedMessage, signedVerifier } from "./verdict-ledger.ts";
import { currentPatchId } from "./patch-id.ts";
import type { PublicationResult } from "./review-batches.ts";

const sha = /^[a-f0-9]{40}$/;

export function completedVerdict(outcome: string, rawVerdict: string, body: string): "approve" | "refuse" {
  return outcome === "success" && rawVerdict.trim() === "approve" && body.trim() ? "approve" : "refuse";
}

function main(): void {
  const { PR, EXPECTED_HEAD, GITHUB_REPOSITORY, GITHUB_RUN_ID, FACTORY_REVIEW_KEY, REVIEW_OUTCOME, REVIEW_BATCH_RESULT_FILE } = process.env;
  if (!PR || !/^[1-9]\d*$/.test(PR) || !EXPECTED_HEAD || !sha.test(EXPECTED_HEAD) ||
      !GITHUB_REPOSITORY || !GITHUB_RUN_ID || !FACTORY_REVIEW_KEY || FACTORY_REVIEW_KEY.length < 32) {
    throw new Error("Missing publication context or independent review key");
  }
  const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
  const pr = JSON.parse(gh("pr", "view", PR, "--repo", GITHUB_REPOSITORY, "--json",
    "headRefOid,baseRefOid,state,isDraft,isCrossRepository,comments,reviews"));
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
  const rawVerdict = read("verdict").trim();
  const batchComplete = batch?.complete === true && batch.head === EXPECTED_HEAD &&
    batch.base === pr.baseRefOid && outcome === "success" && body !== "" && /^(approve|refuse)$/.test(batch.verdict);
  const complete = batch ? batchComplete : outcome === "success" && body !== "" && /^(approve|refuse)$/.test(rawVerdict);
  const verdict = batch && !batchComplete ? "refuse" : existing?.verdict ?? carried?.verdict ??
    batch?.verdict ?? completedVerdict(outcome, rawVerdict, body);
  if (!existing && !carried && complete) {
    const post = body || "The review did not produce findings. This head requires a completed review.";
    const signature = createHmac("sha256", FACTORY_REVIEW_KEY)
      .update(signedMessage(EXPECTED_HEAD, verdict, patchId)).digest("hex");
    const marker = patchId
      ? `<!-- factory:reviewed:${EXPECTED_HEAD}:${patchId}:${signature} -->`
      : `<!-- factory:reviewed:${EXPECTED_HEAD}:${signature} -->`;
    gh("pr", "comment", PR, "--repo", GITHUB_REPOSITORY, "--body",
      `${post}\n\n<!-- factory:verdict:${verdict} -->\n${marker}`);
  }

  gh("api", "--method", "POST", `repos/${GITHUB_REPOSITORY}/check-runs`,
    "-f", "name=Factory Review", "-f", `head_sha=${EXPECTED_HEAD}`, "-f", "status=completed",
    "-f", `conclusion=${verdict === "approve" ? "success" : "failure"}`,
    "-f", `details_url=https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
    "-f", `output[title]=${batch && !batchComplete ? "Incomplete review" : (existing || carried || complete ? verdict : "Incomplete review")}`,
    "-f", `output[summary]=${batch && !batchComplete
      ? `Incomplete batched review: ${(batch.reasons.slice(0, 5).join("; ") || "the base, head or review outcome changed").slice(0, 900)}`
      : "See the signed review on the pull request."}`);
  if (verdict === "refuse") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
