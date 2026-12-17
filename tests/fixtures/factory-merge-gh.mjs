#!/usr/bin/env node
// A read-only `gh` for the merge runners (factory-merge-run.ts, automerge-run.ts).
// FAKE_MERGE_GH names a JSON file: { prs, detail, rollup, checkRuns, behind }.
// Any call it does not know is an error, so a runner that starts asking for
// something new fails the test instead of passing silently.
import { appendFileSync, readFileSync } from "node:fs";

const state = JSON.parse(readFileSync(process.env.FAKE_MERGE_GH, "utf8"));
const argv = process.argv.slice(2);
if (process.env.FAKE_MERGE_GH_LOG) appendFileSync(process.env.FAKE_MERGE_GH_LOG, `${JSON.stringify(argv)}\n`);
const json = argv.includes("--json") ? argv[argv.indexOf("--json") + 1] : "";

if (argv[0] === "pr" && argv[1] === "list") {
  // Like gh: --state picks the pull requests (default open; a fixture entry without `state` is open), and
  // --json projects each onto the fields asked for, so a runner that stops asking for one stops receiving it.
  const KNOWN = new Set(["number", "title", "state", "author", "baseRefName", "headRefName", "headRefOid", "isDraft", "mergeable", "labels", "url", "body", "createdAt", "updatedAt"]);
  const wanted = json.split(",").filter(Boolean);
  if (wanted.length === 0) {
    console.error("fake gh: pr list needs --json FIELDS");
    process.exit(1);
  }
  const unknown = wanted.filter((field) => !KNOWN.has(field));
  if (unknown.length) {
    console.error(`fake gh: Unknown JSON field: ${unknown.map((field) => JSON.stringify(field)).join(", ")}`);
    process.exit(1);
  }
  const want = argv.includes("--state") ? argv[argv.indexOf("--state") + 1] : "open";
  if (!["open", "closed", "merged", "all"].includes(want)) {
    console.error(`fake gh: invalid --state ${JSON.stringify(want)}`);
    process.exit(1);
  }
  const rows = state.prs.filter((pr) => want === "all" || String(pr.state ?? "OPEN").toLowerCase() === want);
  const missing = rows.flatMap((pr) => wanted.filter((field) => !Object.hasOwn(pr, field) && field !== "state").map((field) => `#${pr.number} has no ${field}`));
  if (missing.length) {
    console.error(`fake gh: the fixture lacks what was asked for: ${missing.join("; ")}`);
    process.exit(1);
  }
  console.log(JSON.stringify(rows.map((pr) => Object.fromEntries(wanted.map((field) => [field, field === "state" ? (pr.state ?? "OPEN") : pr[field]])))));
} else if (argv[0] === "pr" && argv[1] === "view" && json === "statusCheckRollup") {
  console.log(JSON.stringify({ statusCheckRollup: state.rollup }));
} else if (argv[0] === "pr" && argv[1] === "view" && json === "files,comments,reviews") {
  console.log(JSON.stringify(state.detail));
} else if (argv[0] === "api" && /\/compare\//.test(argv[1])) {
  console.log(String(state.behind ?? 0));
} else if (argv[0] === "api" && /\/check-runs\?/.test(argv[1])) {
  console.log(JSON.stringify({ check_runs: state.checkRuns }));
} else {
  console.error(`fake gh: unexpected call: gh ${argv.join(" ")}`);
  process.exit(1);
}
