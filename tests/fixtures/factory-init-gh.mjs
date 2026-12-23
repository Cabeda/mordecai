#!/usr/bin/env node
// A stateful `gh` stand-in for init, try and doctor tests. State lives in the
// JSON file named by FAKE_GH_STATE; every call's argv is appended to
// FAKE_GH_LOG. A list command asks about `--repo` (else GH_REPO) and fails for any repository but state.repo; a secret set
// for an undeclared environment is a 404 and a label created twice a 422. It never touches the network: `repo clone` clones the local
// bare repository named by state.remote. Secret values arrive on stdin and are
// kept only in state.secretValues, so tests can prove they never reach argv.
//
// `pr list`, `run list` and `issue list` honour the flags the code under test passes (--state, --head, --label,
// --workflow, --event, --limit, --json) and exit 1 for any other flag, the way a list that ignored a filter would
// hide a bug. Each has the field set gh documents for --json (an unknown field exits 1 `Unknown JSON field "x"`), --state
// is checked per command (pr: open|closed|merged|all, issue: open|closed|all; run has none) and `state` prints
// OPEN, CLOSED or MERGED; `state.adoptionPr` is the open adoption pull request (branch mordecai/adopt) init opened.
//
// Secrets carry the app that owns them (`actions`, the default, `dependabot` or `codespaces`): a state entry is a
// name (an Actions secret) or { name, app }, and `secret list --app X` returns only X's. Every `updatedAt` is
// stamped from a settable clock: `state.clock` (an ISO time) when a variable or secret is set, and `state.stamps`
// ("variable/NAME", "secret/ENV/NAME" -> ISO time) overrides one entry; anything never stamped is 2026-01-01.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const stateFile = process.env.FAKE_GH_STATE;
const logFile = process.env.FAKE_GH_LOG;
if (!stateFile || !logFile) throw new Error("Missing fake gh state");
const argv = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const save = () => writeFileSync(stateFile, JSON.stringify(state));
const flag = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
// --jq / -q: only `.field` and `.[N].field` exist here; any other expression fails loudly rather than being ignored.
const jq = flag("--jq") ?? flag("-q");
const project = (value) => {
  if (jq === undefined) return value;
  const direct = /^\.([A-Za-z_]\w*)$/.exec(jq);
  const indexed = /^\.\[(\d+)\]\.([A-Za-z_]\w*)$/.exec(jq);
  if (direct) return value?.[direct[1]] ?? null;
  if (indexed) return value?.[Number(indexed[1])]?.[indexed[2]] ?? null;
  return fail(`fake gh: unsupported --jq expression ${JSON.stringify(jq)} (only .field and .[N].field)`);
};
const print = (value) => {
  const shown = project(value);
  process.stdout.write(`${typeof shown === "string" ? shown : JSON.stringify(shown)}\n`);
};
const notFound = () => fail("gh: Not Found (HTTP 404)");
const stdin = () => { try { return readFileSync(0, "utf8"); } catch { return ""; } };
appendFileSync(logFile, `${JSON.stringify(argv)}\n`);
const EPOCH = "2026-01-01T00:00:00Z";
const stamp = (key) => state.stamps?.[key] ?? EPOCH;
const touch = (key) => { state.stamps = { ...state.stamps, [key]: state.clock ?? EPOCH }; };
const APPS = ["actions", "dependabot", "codespaces"];
const secretRecord = (item) => (typeof item === "string" ? { name: item, app: "actions" } : item);

const repo = state.repo;
const [command, sub] = argv;

// ---- list commands: gh's own flag handling for the three the tests use ----

/** Flags of a list command: `allowed` maps each flag to how many values it takes (all take one). Anything else fails. */
function listFlags(allowed) {
  const given = {};
  for (let at = 2; at < argv.length; at += 1) {
    const name = argv[at];
    if (name === "--jq" || name === "-q") { at += 1; continue; }
    if (!Object.hasOwn(allowed, name)) fail(`fake gh: unknown flag ${JSON.stringify(name)} for \`gh ${command} ${sub}\``);
    if (at + 1 >= argv.length) fail(`fake gh: flag ${name} needs a value`);
    (given[name] ??= []).push(argv[at + 1]);
    at += 1;
  }
  // gh reads --repo, else GH_REPO, else the checkout; the fake has only the one repository, so anything else is another repository's list.
  const target = given["--repo"]?.[0] ?? process.env.GH_REPO;
  if (target !== repo) fail(`fake gh: \`gh ${command} ${sub}\` was asked about ${JSON.stringify(target)}, not ${repo}`);
  return given;
}

/**
 * The fields `--json` accepts, per list command, as `gh` documents them (a subset of the real list, the one this
 * repository's code can ask for), and what each carries when the test's state does not say. Asking for any other field
 * fails the way gh does, so a call for a field the fake does not model is a failing test, not an `undefined`.
 */
const JSON_FIELDS = {
  pr: {
    number: undefined, title: undefined, url: undefined, headRefName: undefined, baseRefName: "main",
    isDraft: false, isCrossRepository: false, state: "OPEN",
  },
  run: {
    databaseId: undefined, url: undefined, createdAt: undefined, displayTitle: undefined, event: undefined,
    workflowName: undefined, status: "completed", conclusion: "success",
  },
  issue: { number: undefined, title: undefined, url: undefined, labels: [], state: "OPEN" },
};
/** `--state` values per command; `gh run list` has no --state (it filters on --status). */
const STATES = { pr: ["open", "closed", "merged", "all"], issue: ["open", "closed", "all"] };

/**
 * Print `items` as gh would: filtered by --state (default open; `all` keeps everything), by --label (every one given),
 * by the other filters named in `fields` (flag name without dashes -> the item's field), cut to --limit (default
 * `limit`, 30), and projected on --json's fields. Without --json gh prints a table, which no caller here reads.
 * `state` is printed as OPEN, CLOSED or MERGED, as gh does.
 */
function printList(items, given, fields, limit = 30) {
  if (!given["--json"]) fail("fake gh: this list needs --json");
  const known = JSON_FIELDS[command];
  const names = given["--json"][0].split(",");
  for (const name of names) if (!Object.hasOwn(known, name)) fail(`Unknown JSON field "${name}"`);
  const wantedState = (given["--state"]?.[0] ?? "open").toLowerCase();
  if (STATES[command] && !STATES[command].includes(wantedState)) fail(`fake gh: invalid --state ${JSON.stringify(given["--state"]?.[0])} for \`gh ${command} list\` (want ${STATES[command].join("|")})`);
  const stateOf = (item) => String(item.state ?? "open").toLowerCase();
  let kept = items.filter((item) => !STATES[command] || wantedState === "all" || stateOf(item) === wantedState);
  for (const [name, field] of Object.entries(fields)) {
    const wanted = given[`--${name}`]?.[0];
    if (wanted !== undefined) kept = kept.filter((item) => item[field] === wanted);
  }
  for (const label of given["--label"] ?? []) kept = kept.filter((item) => (item.labels ?? []).some((entry) => (entry.name ?? entry) === label));
  const count = Number(given["--limit"]?.[0] ?? limit);
  if (!Number.isInteger(count) || count < 1) fail(`fake gh: invalid --limit ${JSON.stringify(given["--limit"]?.[0])}`);
  const value = (item, name) => {
    if (name === "state") return stateOf(item).toUpperCase();
    if (name === "workflowName") return item.workflowName ?? item.workflow;
    return Object.hasOwn(item, name) ? item[name] : known[name];
  };
  print(kept.slice(0, count).map((item) => Object.fromEntries(names.map((name) => [name, value(item, name)]).filter(([, found]) => found !== undefined))));
}

// state.signedOut: every call fails the way gh does with no account. `gh auth status` has its own wording.
if (state.signedOut && argv[0] === "auth" && argv[1] === "status") fail("You are not logged into any GitHub hosts. To log in, run: gh auth login");
if (state.signedOut) fail("To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.");

// state.failing: subcommands ("pr list") that fail the way a gh with no access to them does.
if (state.failing?.includes(`${command} ${sub}`)) fail(`gh: ${command} ${sub} failed (HTTP 403)`);

if (command === "auth" && sub === "status") {
  print("github.com\n  Logged in to github.com account owner (keyring)");
} else if (command === "repo" && sub === "view") {
  print({ nameWithOwner: repo });
} else if (command === "repo" && sub === "clone") {
  execFileSync("git", ["clone", "--quiet", state.remote, argv[3], ...argv.slice(argv.indexOf("--") + 1)], { stdio: "ignore" });
} else if (command === "api") {
  // Parse like gh: flags that take a value swallow it; unknown flags are errors.
  const WITH_VALUE = new Set(["--method", "-X", "--input", "--jq", "-q", "-f", "--raw-field", "-F", "--field", "-H", "--header", "--hostname", "--cache", "-t", "--template"]);
  const BOOLEAN = new Set(["--paginate", "--slurp", "--silent", "-i", "--include", "--verbose"]);
  const positional = [];
  let method = "GET";
  for (let at = 1; at < argv.length; at += 1) {
    const arg = argv[at];
    if (WITH_VALUE.has(arg)) { if (arg === "--method" || arg === "-X") method = argv[at + 1]; at += 1; }
    else if (BOOLEAN.has(arg)) continue;
    else if (arg.startsWith("-")) fail(`unknown flag: ${arg}`);
    else positional.push(arg);
  }
  if (argv.includes("--slurp") && !argv.includes("--paginate")) fail("the `--paginate` option is required when using `--slurp`");
  if (positional.length !== 1 || !/^(repos\/|user$)/.test(positional[0])) fail(`fake gh: api needs exactly one repos/ or user path, got ${JSON.stringify(positional)}`);
  const [path, query = ""] = positional[0].split("?");
  const params = new URLSearchParams(query);
  // Paginated reads: per_page/page as GitHub does (default 30). Without --paginate
  // gh returns the one page asked for; with it, every page; --slurp wraps the pages in an array.
  const wrap = (list) => {
    const per = Number(params.get("per_page") ?? 30);
    const first = Number(params.get("page") ?? 1);
    const pages = [];
    for (let page = first; ; page += 1) {
      const chunk = list.slice((page - 1) * per, page * per);
      pages.push(chunk);
      if (!argv.includes("--paginate") || chunk.length < per) break;
    }
    if (argv.includes("--slurp")) print(pages);
    else for (const chunk of pages) print(chunk);
  };
  let match;
  if (path === "user") print(state.user);
  else if (path === `repos/${repo}`) print(state.repoInfo);
  else if ((match = path.match(new RegExp(`^repos/${repo}/contents/(.+)$`)))) {
    const content = state.files[decodeURIComponent(match[1])];
    if (content === undefined) notFound();
    print({ encoding: "base64", content: Buffer.from(content).toString("base64") });
  } else if ((match = path.match(new RegExp(`^repos/${repo}/environments/([\\w-]+)(/deployment-branch-policies)?$`)))) {
    const [, name, policies] = match;
    const env = state.environments[name];
    if (method === "PUT") {
      state.environments[name] = { custom: true, policies: [] };
      save();
      print({ deployment_branch_policy: { custom_branch_policies: true, protected_branches: false } });
    } else if (!env) notFound();
    else if (policies && method === "POST") {
      env.policies.push(JSON.parse(stdin()));
      save();
      print({});
    } else if (policies) print({ branch_policies: env.policies });
    else print({ deployment_branch_policy: env.custom ? { custom_branch_policies: true, protected_branches: false } : null });
  } else if (method === "POST" && path === `repos/${repo}/actions/workflows/mordecai.yml/dispatches`) {
    const body = JSON.parse(stdin());
    if (body.ref !== (state.repoInfo?.default_branch ?? "main") || body.return_run_details !== true) {
      fail("fake gh: expected the default branch and return_run_details=true");
    }
    state.dispatches = [...(state.dispatches ?? []), body];
    save();
    if (!state.noRun) {
      const id = 100 + (state.runs?.length ?? 0);
      print({ workflow_run_id: id, html_url: `https://github.invalid/${repo}/actions/runs/${id}` });
    }
  } else if ((match = path.match(new RegExp(`^repos/${repo}/actions/runs/(\\d+)(/jobs)?$`)))) {
    const [, id, jobs] = match;
    const found = state.actionRuns?.[id];
    if (!found) notFound();
    print(jobs ? { jobs: state.runJobs?.[id] ?? [] } : found);
  } else if ((match = path.match(new RegExp(`^repos/${repo}/issues/(\\d+)$`)))) {
    const found = state.issueDetails?.[match[1]];
    if (!found) notFound();
    print(found);
  } else if (path === `repos/${repo}/rulesets`) {
    if (method === "POST") fail("fake gh: rulesets are not writable here");
    wrap(state.rulesets ?? []);
  } else if (path === `repos/${repo}/labels`) {
    if (method === "POST") {
      const { name } = JSON.parse(stdin());
      if (state.labels.includes(name)) fail(`gh: Validation Failed (HTTP 422): name already exists (label ${name})`);
      state.labels.push(name);
      save();
      print({});
    } else wrap(state.labels.map((name) => ({ name })));
  } else if (path === `repos/${repo}/branches/main`) {
    print({ commit: { sha: "c".repeat(40) } });
  } else if (path.startsWith(`repos/${repo}/commits/`) && path.endsWith("/check-runs")) {
    print({ check_runs: state.checkRuns ?? [] });
  } else if (path === `repos/${repo}/rules/branches/main`) {
    print(state.branchRules ?? []);
  } else if (query || path) {
    fail(`fake gh: unexpected api request ${method} ${path}`);
  }
} else if (command === "secret" && sub === "list") {
  const env = flag("--env") ?? "repo";
  const app = flag("--app") ?? "actions";
  if (!APPS.includes(app)) fail(`fake gh: invalid --app ${JSON.stringify(app)}`);
  if (flag("--env") && !state.environments[env]) notFound();
  if (flag("--env") && app !== "actions") fail("fake gh: environment secrets belong to Actions only");
  print((state.secrets[env] ?? []).map(secretRecord).filter((record) => record.app === app)
    .map(({ name }) => ({ name, updatedAt: stamp(`secret/${env}/${name}`) })));
} else if (command === "secret" && sub === "set") {
  const env = flag("--env") ?? "repo";
  const app = flag("--app") ?? "actions";
  // GitHub has no secret store for an environment that does not exist.
  if (flag("--env") && !state.environments[env]) notFound();
  state.secrets[env] = [...(state.secrets[env] ?? []), app === "actions" ? argv[2] : { name: argv[2], app }];
  state.secretValues = { ...state.secretValues, [`${env}/${argv[2]}`]: stdin() };
  touch(`secret/${env}/${argv[2]}`);
  save();
} else if (command === "variable" && sub === "list") {
  print(Object.entries(state.variables).map(([name, value]) => ({ name, value, updatedAt: stamp(`variable/${name}`) })));
} else if (command === "variable" && sub === "set") {
  state.variables[argv[2]] = flag("--body");
  touch(`variable/${argv[2]}`);
  save();
} else if (command === "pr" && sub === "list") {
  const given = listFlags({ "--repo": 1, "--state": 1, "--head": 1, "--limit": 1, "--json": 1 });
  const adoption = state.adoptionPr
    ? [{ number: 9, title: "Adopt Mordecai", url: state.adoptionPr, headRefName: "mordecai/adopt", baseRefName: "main", isDraft: false, isCrossRepository: false }]
    : [];
  printList([...(state.pulls ?? []), ...adoption], given, { head: "headRefName" });
} else if (command === "pr" && sub === "create") {
  state.adoptionPr = `https://github.invalid/${repo}/pull/9`;
  state.createdArgs = argv;
  state.createdBody = readFileSync(flag("--body-file"), "utf8");
  save();
  print(state.adoptionPr);
} else if (command === "issue" && sub === "list") {
  const given = listFlags({ "--repo": 1, "--state": 1, "--label": 1, "--limit": 1, "--json": 1 });
  printList(state.issues ?? [], given, {});
} else if (command === "workflow" && sub === "run") {
  const job = argv.find((arg) => arg.startsWith("job="))?.slice(4);
  const id = 100 + (state.runs?.length ?? 0);
  // state.noRun: GitHub has not registered a run for this dispatch (yet), so a list shows only what was already there.
  if (!state.noRun) {
    state.runs = [...(state.runs ?? []), { databaseId: id, url: `https://github.invalid/${repo}/actions/runs/${id}`,
      createdAt: state.clock ?? EPOCH, displayTitle: `mordecai ${job}`, event: "workflow_dispatch", workflow: argv[2] }];
  }
  save();
} else if (command === "run" && sub === "list") {
  const given = listFlags({ "--repo": 1, "--workflow": 1, "--event": 1, "--limit": 1, "--json": 1, "--status": 1 });
  if (given["--status"]) fail("fake gh: run list --status is not modelled here");
  const newestFirst = [...(state.runs ?? [])].sort((a, b) => Date.parse(b.createdAt ?? EPOCH) - Date.parse(a.createdAt ?? EPOCH));
  printList(newestFirst, given, { workflow: "workflow", event: "event" }, 20);
} else {
  fail(`fake gh: unexpected command ${argv.join(" ")}`);
}
