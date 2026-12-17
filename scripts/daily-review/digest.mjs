#!/usr/bin/env node
/**
 * Daily publisher, digest half. Reads the orchestrator's `digest.md` on stdin,
 * adds the validated expert results (read from `--findings`, default
 * `.factory-daily/findings.json`) and the publisher report left by
 * file-issue.mjs, sanitizes everything and publishes it:
 *
 *   preview  Markdown to $GITHUB_STEP_SUMMARY or stdout; no GitHub access
 *   digest   one issue titled `Mordecai daily review YYYY-MM-DD`, labelled
 *   issue    `factory:digest`; today's issue is edited, never duplicated, but
 *            only when it carries today's marker and was written by the
 *            configured orchestrator identity
 *
 * `issue` mode also publishes the digest: it is the human's timeline and links
 * the issues that file-issue.mjs filed.
 *
 *   node scripts/daily-review/digest.mjs [--publish MODE] [--repo owner/name] [--findings PATH] < digest.md
 */
import { pathToFileURL } from "node:url";
import {
  DEFAULT_FINDINGS_PATH, DEFAULT_REPORT_PATH, DIGEST_LABEL, createGh, digestTitle, findDigestIssue, loadResults,
  parseArgs, readReport, readStdin, readTextIfPresent, renderDigest, resolveDate, resolvePublishMode, resolveRepo,
  trustedLogin, tryLoadConfig, writePreview,
} from "./lib.mjs";

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, input?: string, gh?: any, now?: Date, out?: (line: string) => void }} [options]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, { env = process.env, input, gh, now = new Date(), out = (line) => console.log(line) } = {}) {
  const args = parseArgs(argv);
  const config = tryLoadConfig(env);
  const mode = resolvePublishMode(args.publish, env, config);
  const date = resolveDate(args.date, env, now);
  const digestMarkdown = input ?? readStdin();

  const findingsText = readTextIfPresent(args.findings ?? DEFAULT_FINDINGS_PATH);
  const { results, invalid } = findingsText === undefined ? { results: [], invalid: [] } : loadResults(findingsText, env);
  const report = readReport(args.report ?? DEFAULT_REPORT_PATH);
  const body = renderDigest({ date, digestMarkdown, results, invalid, report });
  const title = digestTitle(date);

  if (mode === "preview") {
    writePreview(`# ${title}\n\n${body}`, env);
    return 0;
  }

  const login = trustedLogin(config);
  const repo = resolveRepo(args.repo, env);
  const client = gh ?? createGh({ env });
  const existing = findDigestIssue(client, repo, login, date);
  if (existing) {
    client.send("PATCH", `repos/${repo}/issues/${Number(existing.number)}`, { title, body });
    out(`updated digest #${existing.number}`);
  } else {
    const created = client.send("POST", `repos/${repo}/issues`, { title, body, labels: [DIGEST_LABEL] });
    out(`created digest #${Number(created?.number)}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`digest: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
