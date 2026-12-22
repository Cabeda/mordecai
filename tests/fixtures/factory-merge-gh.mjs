#!/usr/bin/env node
// A read-only `gh` for the merge runners (factory-merge-run.ts, automerge-run.ts).
// FAKE_MERGE_GH names a JSON file: { repo, prs, detail, rollup, refs, compare, checkRuns }.
//   repo       the one repository it answers for; --repo and every api path must name it
//   refs       { "<ref name>": "<40-hex SHA>" }: the runners name branches, the fixtures speak in commits
//   compare    { "<baseSHA>...<headSHA>": behindBy }: a pair that is not listed fails (so swapped arguments fail)
//   checkRuns  { "<SHA>": [check runs] }: the checks of one commit; a commit that is not listed fails
// `pr view N` fails for a number that is not in prs, and `pr list` and `pr view` fail for another --repo.
// Any call it does not know is an error, so a runner that starts asking for
// something new fails the test instead of passing silently. That includes a `pr list`
// flag it does not model: --state, --limit, --head and --base are honoured, the rest is refused.
import { appendFileSync, readFileSync } from "node:fs";

const state = JSON.parse(readFileSync(process.env.FAKE_MERGE_GH, "utf8"));
const argv = process.argv.slice(2);
if (process.env.FAKE_MERGE_GH_LOG) appendFileSync(process.env.FAKE_MERGE_GH_LOG, `${JSON.stringify(argv)}\n`);
const json = argv.includes("--json") ? argv[argv.indexOf("--json") + 1] : "";
const fail = (message) => {
  console.error(`fake gh: ${message}`);
  process.exit(1);
};

const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const SHA = /^[0-9a-f]{40}$/;
/** The commit a ref (a branch name the runner passes, or a SHA) names; a ref the fixture does not know fails. */
const commitOf = (ref) => {
  const found = state.refs?.[ref] ?? (SHA.test(ref) ? ref : undefined);
  if (found === undefined) fail(`unknown ref ${JSON.stringify(ref)} (known: ${Object.keys(state.refs ?? {}).join(", ") || "none"})`);
  return found;
};
const checkRepo = (what) => {
  if (flag("--repo") !== state.repo) fail(`${what}: --repo ${JSON.stringify(flag("--repo"))} is not ${state.repo}`);
};
/** `pr view N`: the number must be one of the fixture's pull requests. */
const checkPullRequest = () => {
  checkRepo("pr view");
  const number = Number(argv[2]);
  if (!state.prs.some((pr) => pr.number === number)) fail(`pr view: no pull request #${argv[2]} in ${state.repo}`);
};

if (argv[0] === "pr" && argv[1] === "list") {
  checkRepo("pr list");
  // Every flag takes a value; one that is not modelled would change what gh returns, so it is an error.
  const MODELLED = new Set(["--repo", "--state", "--limit", "--json", "--head", "--base"]);
  const given = {};
  for (let at = 2; at < argv.length; at += 2) {
    if (!MODELLED.has(argv[at])) fail(`pr list: ${argv[at]} is not modelled (modelled: ${[...MODELLED].join(", ")})`);
    if (argv[at + 1] === undefined) fail(`pr list: ${argv[at]} needs a value`);
    given[argv[at]] = argv[at + 1];
  }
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
  const want = given["--state"] ?? "open";
  if (!["open", "closed", "merged", "all"].includes(want)) {
    console.error(`fake gh: invalid --state ${JSON.stringify(want)}`);
    process.exit(1);
  }
  // Like gh: the filters first, then the limit (30 when none is given).
  const limit = given["--limit"] === undefined ? 30 : Number(given["--limit"]);
  if (!Number.isInteger(limit) || limit < 1) fail(`pr list: invalid --limit ${JSON.stringify(given["--limit"])}`);
  const rows = state.prs
    .filter((pr) => want === "all" || String(pr.state ?? "OPEN").toLowerCase() === want)
    .filter((pr) => given["--head"] === undefined || pr.headRefName === given["--head"])
    .filter((pr) => given["--base"] === undefined || pr.baseRefName === given["--base"])
    .slice(0, limit);
  const missing = rows.flatMap((pr) => wanted.filter((field) => !Object.hasOwn(pr, field) && field !== "state").map((field) => `#${pr.number} has no ${field}`));
  if (missing.length) {
    console.error(`fake gh: the fixture lacks what was asked for: ${missing.join("; ")}`);
    process.exit(1);
  }
  console.log(JSON.stringify(rows.map((pr) => Object.fromEntries(wanted.map((field) => [field, field === "state" ? (pr.state ?? "OPEN") : pr[field]])))));
} else if (argv[0] === "pr" && argv[1] === "view" && json === "statusCheckRollup") {
  checkPullRequest();
  console.log(JSON.stringify({ statusCheckRollup: state.rollup }));
} else if (argv[0] === "pr" && argv[1] === "view" && json === "files,comments,reviews") {
  checkPullRequest();
  console.log(JSON.stringify(state.detail));
} else if (argv[0] === "api" && /\/compare\//.test(argv[1])) {
  const [, repo, pair] = /^repos\/([^/]+\/[^/]+)\/compare\/(.+)$/.exec(argv[1]) ?? fail(`unexpected compare path ${argv[1]}`);
  if (repo !== state.repo) fail(`compare: ${repo} is not ${state.repo}`);
  const [base, head, ...extra] = pair.split("...");
  if (!base || !head || extra.length) fail(`compare: want BASE...HEAD, got ${pair}`);
  const key = `${commitOf(base)}...${commitOf(head)}`;
  if (!Object.hasOwn(state.compare ?? {}, key)) fail(`compare ${key} is not in the fixture (base and head swapped?)`);
  if (argv[2] !== "--jq" || argv[3] !== ".behind_by") fail(`compare: want --jq .behind_by, got ${argv.slice(2).join(" ")}`);
  console.log(String(state.compare[key]));
} else if (argv[0] === "api" && /\/check-runs\?/.test(argv[1])) {
  const [, repo, ref] = /^repos\/([^/]+\/[^/]+)\/commits\/(.+)\/check-runs\?/.exec(argv[1]) ?? fail(`unexpected check-runs path ${argv[1]}`);
  if (repo !== state.repo) fail(`check-runs: ${repo} is not ${state.repo}`);
  const commit = commitOf(ref);
  if (!Object.hasOwn(state.checkRuns ?? {}, commit)) fail(`check-runs for ${commit} (${ref}) are not in the fixture`);
  console.log(JSON.stringify({ check_runs: state.checkRuns[commit] }));
} else if (state.armError && argv[0] === "pr" && argv[1] === "merge" && argv.includes("--auto")) {
  checkPullRequest();
  fail(state.armError);
} else if (state.armError && argv[0] === "pr" && argv[1] === "comment") {
  checkPullRequest();
  if (!flag("--body")) fail("empty audit comment");
} else {
  console.error(`fake gh: unexpected call: gh ${argv.join(" ")}`);
  process.exit(1);
}
