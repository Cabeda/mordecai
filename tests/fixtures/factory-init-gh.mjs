#!/usr/bin/env node
// A stateful `gh` stand-in for init, try and doctor tests. State lives in the
// JSON file named by FAKE_GH_STATE; every call's argv is appended to
// FAKE_GH_LOG. It never touches the network: `repo clone` clones the local
// bare repository named by state.remote. Secret values arrive on stdin and are
// kept only in state.secretValues, so tests can prove they never reach argv.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const stateFile = process.env.FAKE_GH_STATE;
const logFile = process.env.FAKE_GH_LOG;
if (!stateFile || !logFile) throw new Error("Missing fake gh state");
const argv = process.argv.slice(2);
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const save = () => writeFileSync(stateFile, JSON.stringify(state));
const flag = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
const print = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
const notFound = () => fail("gh: Not Found (HTTP 404)");
const stdin = () => { try { return readFileSync(0, "utf8"); } catch { return ""; } };
appendFileSync(logFile, `${JSON.stringify(argv)}\n`);

const repo = state.repo;
const [command, sub] = argv;

if (command === "repo" && sub === "view") {
  print({ nameWithOwner: repo });
} else if (command === "repo" && sub === "clone") {
  execFileSync("git", ["clone", "--quiet", state.remote, argv[3], ...argv.slice(argv.indexOf("--") + 1)], { stdio: "ignore" });
} else if (command === "api") {
  const method = flag("--method") ?? "GET";
  const full = argv.find((arg) => /^(repos\/|user$)/.test(arg)) ?? fail("fake gh: api path missing");
  const [path, query = ""] = full.split("?");
  const wrap = (list) => print(argv.includes("--slurp") ? [list] : list);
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
  } else if (path === `repos/${repo}/rulesets`) {
    if (method === "POST") fail("fake gh: rulesets are not writable here");
    wrap(state.rulesets ?? []);
  } else if (path === `repos/${repo}/labels`) {
    if (method === "POST") {
      state.labels.push(JSON.parse(stdin()).name);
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
  if (flag("--env") && !state.environments[env]) notFound();
  print((state.secrets[env] ?? []).map((name) => ({ name, updatedAt: "2026-01-01T00:00:00Z" })));
} else if (command === "secret" && sub === "set") {
  const env = flag("--env") ?? "repo";
  state.secrets[env] = [...(state.secrets[env] ?? []), argv[2]];
  state.secretValues = { ...state.secretValues, [`${env}/${argv[2]}`]: stdin() };
  save();
} else if (command === "variable" && sub === "list") {
  print(Object.entries(state.variables).map(([name, value]) => ({ name, value, updatedAt: "2026-01-01T00:00:00Z" })));
} else if (command === "variable" && sub === "set") {
  state.variables[argv[2]] = flag("--body");
  save();
} else if (command === "pr" && sub === "list") {
  if (flag("--head")) print(state.adoptionPr ? [{ url: state.adoptionPr }] : []);
  else print(state.pulls ?? []);
} else if (command === "pr" && sub === "create") {
  state.adoptionPr = `https://github.invalid/${repo}/pull/9`;
  state.createdArgs = argv;
  state.createdBody = readFileSync(flag("--body-file"), "utf8");
  save();
  print(state.adoptionPr);
} else if (command === "issue" && sub === "list") {
  print(state.issues ?? []);
} else if (command === "workflow" && sub === "run") {
  const job = argv.find((arg) => arg.startsWith("job="))?.slice(4);
  state.runs = [...(state.runs ?? []), { databaseId: 100 + (state.runs?.length ?? 0), url: `https://github.invalid/${repo}/actions/runs/${100 + (state.runs?.length ?? 0)}`,
    createdAt: new Date().toISOString(), displayTitle: `mordecai ${job}` }];
  save();
} else if (command === "run" && sub === "list") {
  print(state.runs ?? []);
} else {
  fail(`fake gh: unexpected command ${argv.join(" ")}`);
}
