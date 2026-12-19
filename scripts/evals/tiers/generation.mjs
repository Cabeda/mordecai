/**
 * E1 generation: for each scenario and forge, generate the CI file from the
 * scenario's modules and prove, without credentials or network:
 *
 *   GitHub  actionlint is clean; every job calls one reusable workflow of an
 *           enabled module, pinned by a 40-hex SHA; each job's `if` mentions
 *           only events (and crons) its called workflow listens to; the
 *           caller's permissions equal what the called workflow needs (a
 *           caller cannot widen a reusable workflow and a narrower one stops
 *           it from starting) and never write what the App profile cannot.
 *   GitLab  structural: component path, pinned ref, rules per module, the
 *           schedule, and generation refused for modules GitLab cannot run.
 *   both    `explain` output matches the golden file in evals/fixtures/explain.
 *
 * The "expected" side is read from the real workflow files in this repository
 * and from the module -> workflow mapping of the implementation contract, not
 * from the generator's own table, so a generator that drifts is caught.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appPermissions } from "../../factory/modules.mjs";
import { DEFAULT_GITLAB_PROJECT, githubWorkflow, gitlabCi, gitlabSchedules } from "../../factory/sync/generate.mjs";
import {
  EVAL_SHA, EVAL_TAG, EVALS_DIR, ROOT, declaredUnsupported, fail, failedResult, loadScenarioConfig, pass, run, settle,
  unsupported, unsupportedResult, withTempDir,
} from "../lib.mjs";

/** docs/factory/design/implementation-contract.md section 2. */
export const MODULE_FILES = Object.freeze({
  review: ["factory-reviewer.yml"],
  scheduledReview: ["factory-daily.yml"],
  delivery: [
    "factory-issue.yml", "factory-fix-loop.yml", "factory-janitor.yml", "factory-decisions.yml",
    "factory-merge.yml", "factory-automerge.yml", "factory-sweep.yml",
  ],
  operations: ["factory-operations.yml"],
});
export const GITLAB_COMPONENT_NAMES = Object.freeze({ review: "pull-request-review", scheduledReview: "daily-review" });
const MODULE_ORDER = Object.keys(MODULE_FILES);
const RANK = { read: 1, write: 2 };
/** GITHUB_TOKEN scopes the App profile deliberately does not carry (re-dispatching and cancelling runs). */
const TOKEN_ONLY_WRITE = new Set(["actions"]);

const normalizeScope = (scope) => scope.replaceAll("-", "_");
const enabledOf = (modules) => MODULE_ORDER.filter((name) => modules[name]?.enabled === true);

// ---- reading YAML by line (the shapes below are fixed by the generator and the workflow files) ----

function maxLevels(target, permissions) {
  for (const [scope, level] of Object.entries(permissions)) {
    if (!target[scope] || RANK[level] > RANK[target[scope]]) target[scope] = level;
  }
  return target;
}

/** `permissions:` at `indent`, inline (`{}` or `{ a: read }`) or as a block; returns the map and the next line index. */
function readPermissions(lines, index, indent) {
  const line = lines[index];
  const inline = line.slice(indent + "permissions:".length).trim();
  if (inline.startsWith("{")) {
    const body = inline.replace(/#.*$/, "").trim().slice(1, -1);
    const map = {};
    for (const pair of body.split(",").map((part) => part.trim()).filter(Boolean)) {
      const [scope, level] = pair.split(":").map((part) => part.trim());
      map[scope] = level;
    }
    return [map, index + 1];
  }
  const map = {};
  let next = index + 1;
  while (next < lines.length) {
    if (/^\s*(#.*)?$/.test(lines[next])) {
      next += 1;
      continue;
    }
    const match = /^(\s+)([a-z-]+):\s*(read|write|none)\s*(?:#.*)?$/.exec(lines[next]);
    if (!match || match[1].length <= indent) break;
    map[match[2]] = match[3];
    next += 1;
  }
  return [map, next];
}

/**
 * What a reusable workflow in this repository listens to and asks for.
 * @returns {{ events: Set<string>, crons: Set<string>, permissions: Record<string,string> }}
 */
export function readCalledWorkflow(file, root = ROOT) {
  const text = readFileSync(join(root, ".github/workflows", file), "utf8");
  const lines = text.split("\n");
  const events = new Set();
  const crons = new Set();
  let top = {};
  const jobs = [];
  let section = "";
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const key = /^([A-Za-z_][\w-]*):/.exec(line);
    if (key) {
      section = key[1];
      if (section === "permissions") [top] = readPermissions(lines, index, 0);
      continue;
    }
    if (section === "on") {
      const event = /^ {2}([a-z_]+):/.exec(line);
      if (event && event[1] !== "workflow_call") events.add(event[1]);
      const cron = /^\s+- cron:\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/.exec(line);
      if (cron) crons.add(cron[1]);
    } else if (section === "jobs") {
      const job = /^ {2}([A-Za-z_][\w-]*):\s*$/.exec(line);
      if (job) {
        current = { name: job[1], permissions: null };
        jobs.push(current);
      } else if (current && /^ {4}permissions:/.test(line)) {
        [current.permissions] = readPermissions(lines, index, 4);
      }
    }
  }
  const permissions = {};
  if (jobs.length === 0) maxLevels(permissions, top);
  for (const job of jobs) maxLevels(permissions, job.permissions ?? top);
  return { events, crons, permissions };
}

/** The jobs of a generated `.github/workflows/mordecai.yml`. */
export function readCaller(text) {
  const lines = text.split("\n");
  const start = lines.indexOf("jobs:");
  if (start < 0) throw new Error("the generated workflow has no jobs: section");
  let topPermissions = null;
  for (let index = 0; index < start; index += 1) {
    if (/^permissions:/.test(lines[index])) [topPermissions] = readPermissions(lines, index, 0);
  }
  const jobs = [];
  let current = null;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const header = /^ {2}([A-Za-z_][\w-]*):\s*$/.exec(line);
    if (header) {
      current = { id: header[1], condition: [], permissions: null, uses: null, lines: [] };
      jobs.push(current);
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (/^ {4}if:/.test(line)) {
      let next = index + 1;
      while (next < lines.length && /^ {6}\S/.test(lines[next])) {
        current.condition.push(lines[next].trim());
        next += 1;
      }
    } else if (/^ {4}permissions:/.test(line)) {
      [current.permissions] = readPermissions(lines, index, 4);
    } else if (/^ {4}uses:/.test(line)) {
      current.uses = line.slice(line.indexOf("uses:") + 5).trim();
    }
  }
  return { topPermissions, jobs };
}

const USES = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/([A-Za-z0-9_.-]+\.ya?ml)@([0-9a-f]{40})(?: # (\S+))?$/;

// ---- GitHub ----

/**
 * The structural checks on one generated GitHub caller.
 * @returns {Array<{ name: string, status: string, detail: string }>}
 */
export function checkGithubCaller({ text, modules, root = ROOT, sha = EVAL_SHA }) {
  const checks = [];
  let caller;
  try {
    caller = readCaller(text);
  } catch (error) {
    return [fail("parse", error.message)];
  }

  // jobs <-> enabled modules
  const called = caller.jobs.map((job) => ({ job, match: USES.exec(job.uses ?? "") }));
  const files = called.map(({ match }) => match?.[2]);
  const expected = enabledOf(modules).flatMap((name) => MODULE_FILES[name]);
  const missing = expected.filter((file) => !files.includes(file));
  const extra = files.filter((file) => !expected.includes(file));
  const duplicated = files.filter((file, index) => files.indexOf(file) !== index);
  checks.push(
    missing.length + extra.length + duplicated.length === 0
      ? pass("jobs", `${files.length} job(s) for ${enabledOf(modules).join(", ")}`)
      : fail("jobs", `missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extra)}, duplicated ${JSON.stringify(duplicated)}`),
  );

  // pins
  const pinProblems = [];
  for (const { job, match } of called) {
    if (!match) pinProblems.push(`${job.id}: "uses: ${job.uses}" is not a reusable workflow pinned to a 40-hex SHA`);
    else if (match[3] !== sha) pinProblems.push(`${job.id}: pinned ${match[3]}, expected ${sha}`);
  }
  checks.push(pinProblems.length === 0 ? pass("pin", `${called.length} call(s) pinned to ${sha.slice(0, 7)}`) : fail("pin", pinProblems.join("; ")));

  // routing
  const routing = [];
  for (const { job, match } of called) {
    if (!match) continue;
    const real = readCalledWorkflow(match[2], root);
    const condition = job.condition.join(" ");
    const events = [...condition.matchAll(/github\.event_name == '([a-z_]+)'/g)].map((m) => m[1]);
    const crons = [...condition.matchAll(/github\.event\.schedule == '([^']+)'/g)].map((m) => m[1]);
    if (events.length === 0 && crons.length === 0) routing.push(`${job.id}: its if mentions no event`);
    for (const event of new Set(events)) {
      if (!real.events.has(event)) routing.push(`${job.id}: if names ${event}, which ${match[2]} does not listen to (it has ${[...real.events].join(", ")})`);
    }
    const dailyCron = match[2] === "factory-daily.yml" ? modules.scheduledReview?.schedule?.trim().split(/\s+/).join(" ") : undefined;
    for (const cron of crons) {
      if (!real.crons.has(cron) && cron !== dailyCron) routing.push(`${job.id}: if names cron "${cron}", which ${match[2]} does not use`);
    }
    if (events.includes("schedule") && crons.length === 0) routing.push(`${job.id}: routes schedule events without naming a cron`);
    const dispatch = [...condition.matchAll(/inputs\.job == '([^']+)'/g)].map((m) => m[1]);
    for (const name of dispatch) if (name !== job.id) routing.push(`${job.id}: a manual dispatch of "${name}" would also run it`);
    if (real.events.has("workflow_dispatch") && !dispatch.includes(job.id)) routing.push(`${job.id}: it cannot be dispatched by name`);
  }
  checks.push(routing.length === 0 ? pass("routing", "each job's if names only its own workflow's events and crons") : fail("routing", routing.join("; ")));

  // permissions
  const permissionProblems = [];
  if (caller.topPermissions === null || Object.keys(caller.topPermissions).length > 0) {
    permissionProblems.push("the workflow must start from `permissions: {}`");
  }
  const app = appPermissions(modules);
  for (const { job, match } of called) {
    if (!match) continue;
    const granted = job.permissions;
    if (granted === null) {
      permissionProblems.push(`${job.id}: no permissions block (it would inherit the repository default)`);
      continue;
    }
    const needed = readCalledWorkflow(match[2], root).permissions;
    for (const [scope, level] of Object.entries(granted)) {
      if (level === "none") continue;
      if (!needed[scope] || RANK[level] > RANK[needed[scope]]) {
        permissionProblems.push(`${job.id}: ${scope}: ${level} exceeds what ${match[2]} needs (${needed[scope] ?? "nothing"})`);
      }
      if (level === "write" && !TOKEN_ONLY_WRITE.has(scope) && app[normalizeScope(scope)] !== "write") {
        permissionProblems.push(`${job.id}: ${scope}: write is beyond the App profile of the enabled modules`);
      }
    }
    for (const [scope, level] of Object.entries(needed)) {
      if (!granted[scope] || RANK[granted[scope]] < RANK[level]) {
        permissionProblems.push(`${job.id}: ${match[2]} needs ${scope}: ${level} but the caller grants ${granted[scope] ?? "nothing"} (the called workflow would fail to start)`);
      }
    }
  }
  checks.push(
    permissionProblems.length === 0
      ? pass("permissions", "caller grants equal what each called workflow needs; no write beyond the App profile")
      : fail("permissions", permissionProblems.join("; ")),
  );
  return checks;
}

let actionlintPath;
export function findActionlint() {
  if (actionlintPath !== undefined) return actionlintPath;
  for (const candidate of ["actionlint", "/opt/homebrew/bin/actionlint", "/usr/local/bin/actionlint"]) {
    const probe = run(candidate, ["-version"]);
    if (probe.status === 0) return (actionlintPath = candidate);
  }
  return (actionlintPath = null);
}

async function actionlintCheck(text) {
  const binary = findActionlint();
  if (!binary) return unsupported("actionlint", "actionlint not installed");
  return withTempDir("actionlint", (dir) => {
    const relative = ".github/workflows/mordecai.yml";
    mkdirSync(join(dir, dirname(relative)), { recursive: true });
    writeFileSync(join(dir, relative), text);
    const result = run(binary, ["-no-color", relative], { cwd: dir });
    return result.status === 0 ? pass("actionlint", "clean") : fail("actionlint", `${result.stdout}${result.stderr}`.trim().slice(0, 1500));
  });
}

// ---- GitLab ----

/** @returns {Array<{ name: string, status: string, detail: string }>} */
export function checkGitlabCi({ text, modules, sha = EVAL_SHA }) {
  const checks = [];
  const enabled = enabledOf(modules);
  const components = [];
  let current = null;
  for (const line of text.split("\n")) {
    const component = /^ {2}- component: (\S+?)@(\S+?)(?: # (\S+))?$/.exec(line);
    if (component) {
      current = { path: component[1], ref: component[2], inputRef: null, rules: [] };
      components.push(current);
    } else if (current && /^ {6}ref: /.test(line)) current.inputRef = line.split("ref:")[1].trim();
    else if (current && /^ {8}- if: /.test(line)) current.rules.push(line.replace(/^ {8}- if: /, "").replace(/^'|'$/g, "").replace(/''/g, "'"));
  }

  const expected = enabled.map((name) => GITLAB_COMPONENT_NAMES[name]).filter(Boolean);
  const paths = components.map((component) => component.path);
  const pathProblems = [];
  for (const component of components) {
    if (!component.path.startsWith(`gitlab.com/${DEFAULT_GITLAB_PROJECT}/`) || !/^[a-z-]+$/.test(component.path.slice(`gitlab.com/${DEFAULT_GITLAB_PROJECT}/`.length))) {
      pathProblems.push(`${component.path} is not gitlab.com/${DEFAULT_GITLAB_PROJECT}/<component>`);
    }
  }
  const names = paths.map((path) => path.split("/").at(-1));
  for (const name of expected) if (!names.includes(name)) pathProblems.push(`missing component ${name}`);
  for (const name of names) if (!expected.includes(name)) pathProblems.push(`unexpected component ${name}`);
  checks.push(pathProblems.length === 0 ? pass("component-path", names.join(", ")) : fail("component-path", pathProblems.join("; ")));

  const pinProblems = [];
  for (const component of components) {
    if (component.ref !== sha) pinProblems.push(`${component.path}@${component.ref} is not pinned to ${sha}`);
    if (component.inputRef !== sha) pinProblems.push(`${component.path}: inputs.ref is ${component.inputRef}, expected ${sha}`);
    if (!/^[0-9a-f]{40}$/.test(component.ref)) pinProblems.push(`${component.path}: ref is not a 40-hex SHA`);
  }
  checks.push(pinProblems.length === 0 ? pass("pin", `${components.length} component(s) pinned to ${sha.slice(0, 7)}`) : fail("pin", pinProblems.join("; ")));

  const ruleProblems = [];
  for (const component of components) {
    const name = component.path.split("/").at(-1);
    const rules = component.rules.join(" | ");
    if (component.rules.length === 0) ruleProblems.push(`${name}: no rules`);
    if (name === "pull-request-review" && !(/merge_request_event/.test(rules) && !/schedule|push|web/.test(rules))) {
      ruleProblems.push(`${name}: must run only for merge request events, got ${rules}`);
    }
    if (name === "daily-review" && !(/\$CI_PIPELINE_SOURCE == "schedule"/.test(rules) && /MORDECAI_SCHEDULE == "scheduledReview"/.test(rules) && !/merge_request_event/.test(rules))) {
      ruleProblems.push(`${name}: must run only from the scheduledReview schedule, got ${rules}`);
    }
  }
  checks.push(ruleProblems.length === 0 ? pass("rules", "one rule set per module, each routed to its own event") : fail("rules", ruleProblems.join("; ")));

  if (modules.scheduledReview?.enabled) {
    const schedules = gitlabSchedules(modules);
    const cron = modules.scheduledReview.schedule.trim().split(/\s+/).join(" ");
    checks.push(
      schedules.length === 1 && schedules[0].cron === cron && schedules[0].variable.value === "scheduledReview"
        ? pass("schedule", `${cron} (${schedules[0].timezone}) with MORDECAI_SCHEDULE=scheduledReview`)
        : fail("schedule", `expected one schedule at "${cron}" setting MORDECAI_SCHEDULE=scheduledReview, got ${JSON.stringify(schedules)}`),
    );
  }
  checks.push(unsupported("gitlab-ci-schema", "no offline GitLab CI schema validator; E3 runs gitlab-ci-local"));
  return checks;
}

// ---- explain ----

async function explainCheck(scenario, config, forge) {
  const path = join(ROOT, "scripts/factory/cli/explain.mjs");
  if (!existsSync(path)) return unsupported("explain", "scripts/factory/cli/explain.mjs does not exist");
  const { explain } = await import("../../factory/cli/explain.mjs");
  const actual = explain(config, { release: EVAL_TAG, forge });
  const golden = join(EVALS_DIR, "fixtures/explain", forge === "github" ? `${scenario.id}.txt` : `${scenario.id}.${forge}.txt`);
  if (process.env.UPDATE_GOLDEN === "1" || !existsSync(golden)) {
    if (process.env.UPDATE_GOLDEN !== "1") return fail("explain", `${golden} is missing; run with UPDATE_GOLDEN=1 to create it`);
    mkdirSync(dirname(golden), { recursive: true });
    writeFileSync(golden, actual);
  }
  const expected = readFileSync(golden, "utf8");
  if (expected === actual) return pass("explain", "matches the golden file");
  const a = expected.split("\n");
  const b = actual.split("\n");
  const at = a.findIndex((line, index) => line !== b[index]);
  return fail("explain", `differs from ${golden} at line ${at + 1}: expected ${JSON.stringify(a[at])}, got ${JSON.stringify(b[at])}; rerun with UPDATE_GOLDEN=1 to accept`);
}

// ---- scenario-specific checks ----

/** Named by `generation:` in a scenario. */
const EXTRA_CHECKS = {
  /** The reviewer workflow refuses fork heads before it runs anything. */
  "fork-guard": ({ forge, root }) => {
    if (forge !== "github") return null;
    const text = readFileSync(join(root, ".github/workflows/factory-reviewer.yml"), "utf8");
    return /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/.test(text)
      ? pass("fork-guard", "factory-reviewer.yml requires head.repo.full_name == github.repository")
      : fail("fork-guard", "factory-reviewer.yml has no same-repository guard on pull_request_target");
  },
};

// ---- the tier ----

export async function runGeneration({ scenario, forge, root = ROOT }) {
  const startedAt = Date.now();
  const base = { scenario: scenario.id, forge, tier: "generation" };
  const declared = declaredUnsupported(scenario, "generation", forge);
  if (declared) return unsupportedResult({ ...base, reason: declared });
  try {
    return await withTempDir("generation", async (dir) => {
      const { config } = await loadScenarioConfig(scenario, dir);
      const { modules } = config;
      const checks = [];
      const options = { sha: EVAL_SHA, tag: EVAL_TAG };
      if (forge === "github") {
        const text = githubWorkflow(modules, options);
        checks.push(await actionlintCheck(text));
        checks.push(...checkGithubCaller({ text, modules, root }));
      } else {
        const refused = enabledOf(modules).filter((name) => !GITLAB_COMPONENT_NAMES[name]);
        if (refused.length > 0) {
          let message = null;
          try {
            gitlabCi(modules, options);
          } catch (error) {
            message = error.message;
          }
          checks.push(
            message !== null && /not supported on GitLab/.test(message) && refused.every((name) => message.includes(`"${name}"`))
              ? pass("delivery-refused", `generation refuses ${refused.join(", ")} with a message that names them`)
              : fail("delivery-refused", `generating ${refused.join(", ")} for GitLab should fail naming the module, got ${message === null ? "a file" : JSON.stringify(message)}`),
          );
        } else {
          checks.push(...checkGitlabCi({ text: gitlabCi(modules, options), modules }));
        }
      }
      for (const name of scenario.generation?.extra ?? []) {
        const check = EXTRA_CHECKS[name]?.({ forge, root });
        if (check === undefined) checks.push(fail(name, "unknown generation extra check"));
        else if (check !== null) checks.push(check);
      }
      checks.push(await explainCheck(scenario, config, forge));
      return settle({ ...base, checks, startedAt });
    });
  } catch (error) {
    return failedResult({ ...base, error });
  }
}
