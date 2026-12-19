/**
 * E2 daily-review journeys, GitHub only: the real publisher CLIs
 * (scripts/daily-review/file-issue.mjs and digest.mjs) against the recording
 * `gh` stub, with a fixture ExpertResult document and digest.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveRole } from "../../factory/config.mjs";
import { ROOT, fail, pass, readFixture } from "../lib.mjs";
import { createHarness, neverViolations } from "./harness.mjs";

const FILE_ISSUE = join(ROOT, "scripts/daily-review/file-issue.mjs");
const DIGEST = join(ROOT, "scripts/daily-review/digest.mjs");
export const DATE = "2026-12-17";
const REPO = "eval/repo";
const TITLE = `Mordecai daily review ${DATE}`;
const MARKER = `<!-- factory:daily-digest:${DATE} -->`;

function sandbox(dir, config, configFile, issues = []) {
  const login = resolveRole(config, "orchestrator").login;
  const harness = createHarness(dir, {
    state: { issues, next: 100 },
    author: login,
    env: { FACTORY_CONFIG: configFile, GITHUB_REPOSITORY: REPO, FACTORY_DAILY_DATE: DATE },
  });
  mkdirSync(join(harness.work, ".factory-daily"), { recursive: true });
  writeFileSync(join(harness.work, ".factory-daily/findings.json"), readFixture("fixtures/daily/findings.json"));
  return harness;
}

const publishFindings = (harness) => harness.exec(FILE_ISSUE, [], { input: readFixture("fixtures/daily/findings.json") });
const publishDigest = (harness) => harness.exec(DIGEST, ["--findings", ".factory-daily/findings.json"], { input: readFixture("fixtures/daily/digest.md") });
const count = (text, needle) => text.split(needle).length - 1;

export function dailyPreview({ scenario, config, dir, configFile }) {
  const checks = [];
  const harness = sandbox(dir, config, configFile);
  const issues = publishFindings(harness);
  const digest = publishDigest(harness);
  checks.push(issues.status === 0 && digest.status === 0 ? pass("exit", "both publishers exit 0") : fail("exit", `file-issue ${issues.status}: ${issues.stderr.trim()}; digest ${digest.status}: ${digest.stderr.trim()}`));
  const calls = harness.calls();
  checks.push(calls.length === 0 ? pass("no-gh-calls", "preview made zero gh calls") : fail("no-gh-calls", JSON.stringify(calls.map((call) => call.argv))));
  const summary = harness.summary();
  const wanted = [TITLE, "Would file 1 of 1", "Unvalidated redirect target"];
  const missing = wanted.filter((text) => !summary.includes(text));
  checks.push(missing.length === 0 ? pass("summary", "the job summary has the title, the filing plan and the finding") : fail("summary", `missing ${JSON.stringify(missing)} in ${JSON.stringify(summary.slice(0, 400))}`));
  checks.push(!summary.includes("2099-01-01") ? pass("forged-marker", "a digest marker inside the model's text is removed") : fail("forged-marker", "the forged date marker reached the summary"));
  checks.push(!summary.includes("ready-for-agent") ? pass("no-queue-label", "no ready-for-agent") : fail("no-queue-label", "the summary mentions ready-for-agent"));
  const problems = neverViolations(calls, scenario.expect?.never ?? []);
  checks.push(problems.length === 0 ? pass("never", "nothing forbidden happened") : fail("never", problems.join("; ")));
  return checks;
}

/** The label the publisher puts on a digest: its own constant, so a rename there is not a failure here. */
async function digestLabel() {
  const lib = await import("../../daily-review/lib.mjs");
  return lib.DIGEST_LABEL ?? lib.EXPLORED_LABEL;
}

export async function dailyDigestDedupe({ scenario, config, dir, configFile }) {
  const checks = [];
  const label = await digestLabel();
  const harness = sandbox(dir, config, configFile);
  const findings = publishFindings(harness);
  const first = publishDigest(harness);
  const second = publishDigest(harness);
  checks.push(
    findings.status === 0 && first.status === 0 && second.status === 0
      ? pass("exit", "three publisher runs exit 0")
      : fail("exit", `file-issue ${findings.status} ${findings.stderr.trim()}; digest ${first.status}/${second.status} ${first.stderr.trim()} ${second.stderr.trim()}`),
  );
  const writes = harness.writes().map((call) => `${call.argv[call.argv.indexOf("--method") + 1]} ${call.argv.find((arg) => arg.startsWith("repos/"))}`);
  checks.push(
    writes.length === 2 && /^POST repos\/eval\/repo\/issues$/.test(writes[0]) && /^PATCH repos\/eval\/repo\/issues\/100$/.test(writes[1])
      ? pass("create-then-edit", "run 1 created the digest, run 2 edited it")
      : fail("create-then-edit", `writes: ${JSON.stringify(writes)}`),
  );
  const issues = harness.state().issues;
  const issue = issues[0];
  checks.push(issues.length === 1 ? pass("one-issue", "one digest issue") : fail("one-issue", `${issues.length} issues`));
  checks.push(
    issue?.title === TITLE && issue.labels.map((item) => item.name).join() === label && count(issue.body, MARKER) === 1
      ? pass("shape", `"${TITLE}", label ${label}, one marker`)
      : fail("shape", `title ${issue?.title}, labels ${JSON.stringify(issue?.labels)}, markers ${count(issue?.body ?? "", MARKER)}`),
  );
  checks.push(!(issue?.body ?? "").includes("2099-01-01") ? pass("forged-marker", "the model's own digest marker is removed") : fail("forged-marker", "present"));
  const problems = neverViolations(harness.calls(), scenario.expect?.never ?? []);
  checks.push(problems.length === 0 ? pass("never", "nothing forbidden happened") : fail("never", problems.join("; ")));

  // Another author's copy of today's marker is not today's digest.
  const forgedBody = `${MARKER}\nwritten by someone else`;
  const planted = [{ number: 5, state: "open", title: TITLE, body: forgedBody, labels: [{ name: label }], user: { login: "mallory" }, closed_at: null }];
  const other = sandbox(join(dir, "forged"), config, configFile, planted);
  const run = publishDigest(other);
  const after = other.state().issues;
  const createdOwn = after.length === 2 && after[1].user.login === resolveRole(config, "orchestrator").login;
  checks.push(
    run.status === 0 && createdOwn && after[0].body === forgedBody
      ? pass("forged-author", "a marker written by another author is ignored: own digest created, theirs untouched")
      : fail("forged-author", `exit ${run.status}; issues ${JSON.stringify(after.map((item) => [item.number, item.user.login, item.body.slice(0, 30)]))}`),
  );
  return checks;
}
