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
  console.log(JSON.stringify(state.prs));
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
