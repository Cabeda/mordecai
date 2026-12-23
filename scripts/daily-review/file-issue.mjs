#!/usr/bin/env node
/**
 * Daily publisher, findings half. Reads the orchestrator's `findings.json`
 * on stdin (`{ results: ExpertResult[] }`, or the legacy findings shape),
 * validates it against the expert contract and publishes according to
 * `--publish preview|digest|issue` (default: config `modules.scheduledReview.publish`,
 * else `digest`):
 *
 *   preview  no GitHub access at all; Markdown to $GITHUB_STEP_SUMMARY or stdout
 *   digest   per-finding issues are not filed; digest.mjs publishes the digest
 *   issue    one `factory:explored` issue per finding, deduplicated by a
 *            fingerprint marker the orchestrator identity wrote, capped per run
 *            (FACTORY_DAILY_MAX_ISSUES, default 5)
 *
 * It never applies `ready-for-agent`. Queueing belongs to the delivery module;
 * when that module accepts untriaged work, an issue only records that
 * `promotion.ts` considers the finding eligible.
 *
 *   node scripts/daily-review/file-issue.mjs [--publish MODE] [--repo owner/name] [--report PATH] < findings.json
 */
import { pathToFileURL } from "node:url";
import {
  DEFAULT_REPORT_PATH, EXPLORED_LABEL, collectFindings, compareFindings, createGh, existingFingerprints,
  fingerprintHash, ineligibleReason, inlineCode, issueTitle, loadPromotionDecision, loadResults, parseArgs,
  renderFindingBody, renderInvalid, resolveMaxIssues, resolvePublishMode, resolveRepo, readStdin,
  trustedLogin, tryLoadConfig, writePreview, writeReport,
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
  const { results, invalid } = loadResults(input ?? readStdin(), env);
  const { items, repeated } = collectFindings(results);

  const report = { mode, filed: [], duplicates: [], deferred: [], errors: [], invalid: invalid.map((i) => i.expert) };
  const candidates = [];
  for (const { expert, finding } of items.sort(compareFindings)) {
    const reason = ineligibleReason(expert, finding);
    if (reason) report.deferred.push({ title: finding.title, fingerprint: finding.fingerprint, reason });
    else candidates.push({ expert, finding });
  }
  for (const { finding } of repeated) report.duplicates.push({ fingerprint: finding.fingerprint, reason: "repeated in this run" });
  const max = resolveMaxIssues(env);

  if (mode === "preview") {
    const lines = ["## Daily review: issue preview", "", "No GitHub writes were made; duplicates are not checked in preview."];
    lines.push("", `Would file ${Math.min(max, candidates.length)} of ${candidates.length} eligible finding(s) (cap ${max}):`);
    for (const { expert, finding } of candidates.slice(0, max)) lines.push(`- ${issueTitle(expert, finding)} (${inlineCode(finding.fingerprint)})`);
    for (const d of report.deferred) lines.push(`- deferred: ${d.title} — ${d.reason}`);
    if (invalid.length) lines.push("", renderInvalid(invalid));
    writePreview(lines.join("\n"), env);
    writeReport(args.report ?? DEFAULT_REPORT_PATH, report);
    return 0;
  }

  if (mode === "digest") {
    out(`digest mode: ${candidates.length} eligible finding(s) go into the digest; no per-finding issues filed`);
    for (const i of invalid) out(`expert ${i.expert} returned invalid output; not published`);
    writeReport(args.report ?? DEFAULT_REPORT_PATH, report);
    return 0;
  }

  const login = trustedLogin(config);
  const repo = resolveRepo(args.repo, env);
  const client = gh ?? createGh({ env });
  const canPromote = await loadPromotionDecision(config);
  const covered = existingFingerprints(client, repo, login, now);

  for (const { expert, finding } of candidates) {
    const hash = fingerprintHash(finding.fingerprint);
    if (covered.has(hash)) {
      report.duplicates.push({ fingerprint: finding.fingerprint, number: covered.get(hash) });
      continue;
    }
    if (report.filed.length >= max) {
      report.deferred.push({ title: finding.title, fingerprint: finding.fingerprint, reason: `daily cap of ${max} reached` });
      continue;
    }
    try {
      const created = client.send("POST", `repos/${repo}/issues`, {
        title: issueTitle(expert, finding),
        body: renderFindingBody(expert, finding, { promotable: canPromote(finding) === true }),
        labels: [EXPLORED_LABEL],
      });
      const number = Number(created?.number);
      if (!Number.isInteger(number) || number < 1) throw new Error("GitHub did not return an issue number");
      report.filed.push({ number, fingerprint: finding.fingerprint });
      covered.set(hash, number);
      out(`filed #${number}: ${finding.fingerprint}`);
    } catch (error) {
      report.errors.push({ fingerprint: finding.fingerprint, message: error instanceof Error ? error.message : String(error) });
      out(`failed to file ${finding.fingerprint}: ${report.errors.at(-1).message}`);
    }
  }
  for (const i of invalid) out(`expert ${i.expert} returned invalid output; not published`);
  out(`issue mode: ${report.filed.length} filed, ${report.duplicates.length} already covered, ${report.deferred.length} deferred`);
  writeReport(args.report ?? DEFAULT_REPORT_PATH, report);
  return report.errors.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`file-issue: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
