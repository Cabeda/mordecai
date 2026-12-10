import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { latestReview, reviewEntries, signedMessage, signedVerifier } from "./automerge-eligibility.ts";

const sha = /^[a-f0-9]{40}$/;

export function completedVerdict(outcome: string, rawVerdict: string, body: string): "approve" | "refuse" {
  return outcome === "success" && rawVerdict.trim() === "approve" && body.trim() ? "approve" : "refuse";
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
  const latest = latestReview(reviewEntries(pr), signedVerifier(FACTORY_REVIEW_KEY));
  const existing = latest?.head === EXPECTED_HEAD ? latest : null;
  const body = read("review.md")
    .replace(/<!--\s*factory:(?:reviewed|verdict):[^>]*-->/g, "").trim();
  const verdict = existing?.verdict ?? completedVerdict(REVIEW_OUTCOME ?? "", read("verdict"), body);
  const complete = REVIEW_OUTCOME === "success" && body !== "" && /^(approve|refuse)$/.test(read("verdict").trim());
  if (!existing && complete) {
    const post = body || "The review did not produce findings. This head requires a completed review.";
    const signature = createHmac("sha256", FACTORY_REVIEW_KEY).update(signedMessage(EXPECTED_HEAD, verdict)).digest("hex");
    gh("pr", "comment", PR, "--repo", GITHUB_REPOSITORY, "--body",
      `${post}\n\n<!-- factory:verdict:${verdict} -->\n<!-- factory:reviewed:${EXPECTED_HEAD}:${signature} -->`);
  }

  gh("api", "--method", "POST", `repos/${GITHUB_REPOSITORY}/check-runs`,
    "-f", "name=Factory Review", "-f", `head_sha=${EXPECTED_HEAD}`, "-f", "status=completed",
    "-f", `conclusion=${verdict === "approve" ? "success" : "failure"}`,
    "-f", `details_url=https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`,
    "-f", `output[title]=${existing || complete ? verdict : "Incomplete review"}`, "-f", "output[summary]=See the signed review on the pull request.");
  if (verdict === "refuse") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
