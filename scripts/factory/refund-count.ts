/**
 * The workflow's three-refund cap, writer-filtered. `netAttempts` already
 * ignores a visitor's refund, but the push job's retry cap was a second,
 * unfiltered reader: three visitor comments skipped the retry and labelled a
 * mechanically failed Change needs-human.
 */
import { execFileSync } from "node:child_process";
import { loadConfig } from "./config.mjs";
import { refundCount } from "./decisions.ts";

const pr = process.env.PR ?? "";
const repo = process.env.GITHUB_REPOSITORY ?? "";
if (!/^[1-9]\d*$/.test(pr) || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  throw new Error("refund-count requires PR and GITHUB_REPOSITORY");
}
const { comments } = JSON.parse(execFileSync("gh", [
  "pr", "view", pr, "--repo", repo, "--json", "comments",
], { encoding: "utf8" })) as { comments: Array<{ body?: string; author?: { login?: string } }> };
console.log(refundCount(comments, loadConfig().owner));
