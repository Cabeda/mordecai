/**
 * `mordecai sync` generators: factory.yaml modules -> one caller file per forge.
 *
 * Pure functions, no I/O and no import of modules.mjs: they consume the
 * `modules` view that loadConfig returns.
 *
 * GitHub: one `.github/workflows/mordecai.yml` whose jobs each call one
 * reusable Mordecai workflow, pinned by full SHA. The triggers below are the
 * triggers of the *original* `factory-*.yml` files; tests/factory-sync.test.ts
 * parses the real workflow files and fails when this table drifts from them.
 *
 * GitLab: `.gitlab/mordecai.yml` that includes Mordecai CI/CD components.
 */

import { PUBLISH_RUNTIME_MODE } from "../release-defaults.mjs";
import { canonicalGitlabProject, canonicalRepository } from "../repository.mjs";

export const DEFAULT_REPOSITORY = canonicalRepository();
export const DEFAULT_GITLAB_PROJECT = canonicalGitlabProject();
export const DEFAULT_GITLAB_HOST = "gitlab.com";
export const GITHUB_WORKFLOW_PATH = ".github/workflows/mordecai.yml";
export const GITLAB_CI_PATH = ".gitlab/mordecai.yml";
/** Names of the consumer's own workflows that `workflow_run` should follow. */
export const DEFAULT_CI_WORKFLOWS = ["CI"];
export const DEFAULT_RELEASE_WORKFLOWS = ["Release"];
/** The modules that have a workflow to call, in the order their jobs appear. botPullRequests, triage and merge have none yet. */
const MODULE_ORDER = ["review", "scheduledReview", "delivery", "operations"];
const WITHOUT_WORKFLOW = ["botPullRequests", "triage", "merge"];

/** What the called daily workflow accepts as `publish`; `modules.scheduledReview.publish` maps to one of them. */
const PUBLISH_MODES = ["preview", "digest", "issue"];
const publishMode = (modules) => PUBLISH_RUNTIME_MODE[modules.scheduledReview.publish];
const REVIEW_TYPES = ["opened", "synchronize", "reopened", "ready_for_review"];

/**
 * module -> called workflows. `on` mirrors the original workflow's triggers:
 *   - event objects: `{ types }`; `workflow_run` adds `workflows` (names in the
 *     Mordecai repository) and `rename` (the generator option that supplies the
 *     consumer's names instead);
 *   - `schedule`: `[{ cron }]`, or `[{ module }]` when a module sets the cron;
 *   - `workflow_dispatch`: `{ inputs: { name: { required } } }`.
 * `permissions` is the union of what the called workflow's jobs declare (a job
 * without its own block inherits the workflow-level one, which is included).
 * A reusable workflow can only reduce the caller job's grant, never widen it.
 * `dispatches`: the workflow starts other Mordecai jobs (`gh workflow run`,
 * wake.sh), so it is told the caller's file name (`caller-workflow`).
 *
 * Every called workflow also accepts `runtime-repository` and `runtime-ref`
 * (RUNTIME_INPUTS): the caller passes the repository and SHA it pins in
 * `uses:`, so the trusted scripts run at the same revision as the workflow.
 */
export const MODULE_WORKFLOWS = {
  review: [
    {
      file: "factory-reviewer.yml",
      job: "pull-request-review",
      on: {
        pull_request_target: { types: REVIEW_TYPES },
        schedule: [{ cron: "*/30 * * * *" }],
        workflow_dispatch: { inputs: { pr: { required: false } } },
      },
      permissions: { contents: "read", issues: "read", "pull-requests": "read" },
    },
  ],
  scheduledReview: [
    {
      file: "factory-daily.yml",
      job: "daily-review",
      on: {
        schedule: [{ module: "scheduledReview" }],
        workflow_dispatch: { inputs: { publish: { required: false } } },
      },
      // Inputs of the called workflow that the caller sets itself. `module-enabled`
      // replaces the FACTORY_DAILY_ENABLED / FACTORY_AUXILIARY variables on the
      // call path; no direct trigger can set it.
      call: (modules) => [
        // Dispatch may override the configured mode; schedules use the configured one.
        ["publish", `\${{ inputs.publish || '${publishMode(modules)}' }}`],
        ["module-enabled", "true"],
      ],
      permissions: {
        actions: "read",
        contents: "read",
        issues: "read",
        "pull-requests": "read",
        "security-events": "read",
      },
    },
  ],
  delivery: [
    {
      file: "factory-issue.yml",
      job: "delivery-issue",
      on: {
        issues: { types: ["labeled"] },
        workflow_dispatch: { inputs: { issue: { required: true } } },
      },
      permissions: { contents: "read", issues: "write", "pull-requests": "read" },
    },
    {
      file: "factory-fix-loop.yml",
      dispatches: true,
      job: "delivery-fix-loop",
      on: {
        issue_comment: { types: ["created"] },
        pull_request_review: { types: ["submitted"] },
        check_suite: { types: ["completed"] },
        schedule: [{ cron: "*/30 * * * *" }],
        workflow_dispatch: { inputs: { pr: { required: false }, kick: { required: false } } },
      },
      permissions: { actions: "write", contents: "read", issues: "write", "pull-requests": "write" },
    },
    {
      file: "factory-janitor.yml",
      dispatches: true,
      job: "delivery-janitor",
      on: {
        issues: { types: ["labeled"] },
        pull_request: { types: ["closed"] },
        // Names the repository's CI workflow: rewritten to the consumer's.
        workflow_run: { workflows: ["CI"], types: ["completed"], rename: "ci" },
        schedule: [{ cron: "*/15 * * * *" }],
        workflow_dispatch: { inputs: {} },
      },
      permissions: { actions: "write", contents: "read", issues: "read", "pull-requests": "read" },
    },
    {
      file: "factory-decisions.yml",
      dispatches: true,
      job: "delivery-decisions",
      on: {
        issue_comment: { types: ["created"] },
        issues: { types: ["labeled"] },
        pull_request_target: { types: ["labeled"] },
        schedule: [{ cron: "2,17,32,47 * * * *" }],
        workflow_dispatch: { inputs: { issue: { required: false } } },
      },
      permissions: { actions: "write", contents: "read", issues: "write", "pull-requests": "read" },
    },
    {
      file: "factory-merge.yml",
      job: "delivery-merge",
      on: {
        repository_dispatch: { types: ["factory-merge"] },
        schedule: [{ cron: "7,37 * * * *" }],
        workflow_dispatch: { inputs: { "dry-run": { required: false } } },
      },
      permissions: {},
    },
    {
      file: "factory-automerge.yml",
      job: "delivery-automerge",
      on: {
        schedule: [{ cron: "23,53 * * * *" }],
        workflow_dispatch: { inputs: { "dry-run": { required: false } } },
      },
      // Workflow-level block: its single job declares none of its own.
      permissions: { issues: "read", "pull-requests": "write" },
    },
    {
      file: "factory-sweep.yml",
      job: "delivery-sweep",
      on: {
        schedule: [{ cron: "13,43 * * * *" }],
        workflow_dispatch: { inputs: {} },
      },
      permissions: {},
    },
  ],
  operations: [
    {
      file: "factory-operations.yml",
      job: "operations",
      on: {
        // Names the repository's release workflow: rewritten to the consumer's.
        workflow_run: { workflows: ["Release"], types: ["completed"], rename: "release" },
        schedule: [{ cron: "*/5 * * * *" }],
        workflow_dispatch: { inputs: {} },
      },
      permissions: { contents: "read" },
    },
  ],
};

/**
 * One `workflow_dispatch` serves every job, so the caller adds a `job` choice
 * and each job runs on dispatch only when it is the chosen one. Same-named
 * inputs of different workflows share one caller input.
 */
const DISPATCH_INPUTS = {
  pr: {
    type: "string",
    description: "Pull request number. Empty lets the job pick one.",
  },
  issue: {
    type: "string",
    description: "Issue or PR number. delivery-issue needs one; delivery-decisions sweeps blocked work when empty.",
  },
  kick: {
    type: "boolean",
    default: false,
    description: "Set by the delivery event relay, not by hand.",
  },
  "dry-run": {
    type: "boolean",
    default: true,
    description: "Report what would happen without doing it.",
  },
  publish: {
    type: "choice",
    options: PUBLISH_MODES,
    // default: modules.scheduledReview.publish, filled in when the file is written
    description: "How the scheduled review publishes. preview writes only the job summary.",
  },
};
const INPUT_ORDER = ["pr", "issue", "kick", "dry-run", "publish"];

const EVENT_ORDER = [
  "check_suite",
  "issue_comment",
  "issues",
  "pull_request",
  "pull_request_review",
  "pull_request_target",
  "repository_dispatch",
  "workflow_run",
];

const SHA = /^[0-9a-f]{40}$/;
const TAG = /^[A-Za-z0-9._-]+$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITLAB_PROJECT = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/;
const CRON_FIELD = /^[0-9A-Za-z*,/?#LW-]+$/;
const WORKFLOW_NAME = /^[^\n\r'"\\]+$/;

function assertPin({ sha, tag }) {
  if (typeof sha !== "string" || !SHA.test(sha)) throw new Error("pin sha must be a full 40-character lowercase commit SHA");
  if (tag !== undefined && (typeof tag !== "string" || !TAG.test(tag))) throw new Error(`pin tag is not a valid tag name: ${tag}`);
}

function assertCron(cron, key) {
  const fields = typeof cron === "string" ? cron.trim().split(/\s+/) : [];
  if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) {
    throw new Error(`${key} must be a five-field cron expression, got ${JSON.stringify(cron)}`);
  }
  return fields.join(" ");
}

function assertTimezone(timezone, key) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new Error(`${key} is not a known IANA time zone: ${JSON.stringify(timezone)}`);
  }
  return timezone;
}

function assertModules(modules) {
  if (!modules || typeof modules !== "object") throw new Error("modules must be an object");
  for (const name of MODULE_ORDER) {
    if (!modules[name] || typeof modules[name] !== "object") throw new Error(`modules.${name} is missing`);
  }
}

function enabledModules(modules) {
  assertModules(modules);
  const enabled = MODULE_ORDER.filter((name) => modules[name].enabled === true);
  if (enabled.length === 0) {
    const idle = WITHOUT_WORKFLOW.filter((name) => modules[name]?.enabled === true);
    throw new Error(idle.length > 0
      ? `no enabled module has a workflow to generate yet (${idle.join(", ")} ${idle.length === 1 ? "is" : "are"} accepted, not yet active); enable review, scheduledReview, delivery or operations`
      : "no module is enabled; there is nothing to generate");
  }
  // Delivery's merge gate is the Reviewer's signed verdict, and its repair loop
  // dispatches the review job. Without the review job those dispatches have no
  // target, so delivery always brings it along (config v1 already grants the
  // reviewer role when delivery is on).
  if (enabled.includes("delivery") && !enabled.includes("review")) enabled.unshift("review");
  return enabled;
}

const quote = (value) => JSON.stringify(value);
const exprQuote = (value) => `'${String(value).replaceAll("'", "''")}'`;

function normalizeNames(names, key) {
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string" && WORKFLOW_NAME.test(name.trim()))) {
    throw new Error(`${key} must be a list of workflow names without quotes or line breaks`);
  }
  return [...new Set(names.map((name) => name.trim()))];
}

/** Resolve one called workflow's triggers against the module settings. */
function resolveJob(moduleName, definition, modules, names, notes) {
  const events = new Map();
  const schedules = [];
  for (const [event, spec] of Object.entries(definition.on)) {
    if (event === "schedule") {
      for (const item of spec) {
        if (item.module === "scheduledReview") {
          const scheduled = modules.scheduledReview;
          schedules.push({
            cron: assertCron(scheduled.schedule, "modules.scheduledReview.schedule"),
            timezone: assertTimezone(scheduled.timezone ?? "UTC", "modules.scheduledReview.timezone"),
          });
        } else {
          schedules.push({ cron: item.cron });
        }
      }
    } else if (event === "workflow_dispatch") {
      // handled through `dispatch`
    } else if (event === "workflow_run") {
      const replacement = names[spec.rename];
      if (replacement.length === 0) {
        notes.push(
          `${definition.job}: workflow_run on ${spec.workflows.map(quote).join(", ")} was dropped because no ` +
            `${spec.rename === "ci" ? "--ci-workflow" : "--release-workflow"} name is configured; the job still runs on its schedule.`,
        );
      } else {
        events.set(event, { types: spec.types, workflows: replacement, rename: spec.rename, original: spec.workflows });
      }
    } else {
      events.set(event, { types: spec.types });
    }
  }
  return {
    module: moduleName,
    file: definition.file,
    job: definition.job,
    permissions: definition.permissions,
    events,
    schedules,
    dispatchInputs: definition.on.workflow_dispatch ? definition.on.workflow_dispatch.inputs : null,
    call: definition.call ? definition.call(modules) : [],
    dispatches: definition.dispatches === true,
  };
}

function unionTypes(jobs, event) {
  const types = [];
  for (const job of jobs) for (const type of job.events.get(event)?.types ?? []) if (!types.includes(type)) types.push(type);
  return types;
}

function sameSet(a, b) {
  return a.length === b.length && a.every((item) => b.includes(item));
}

function permissionsYaml(permissions, indent) {
  const scopes = Object.keys(permissions).sort();
  if (scopes.length === 0) return [`${indent}permissions: {}`];
  return [`${indent}permissions:`, ...scopes.map((scope) => `${indent}  ${scope}: ${permissions[scope]}`)];
}

function routingIf(job, unions) {
  const clauses = [];
  for (const event of EVENT_ORDER) {
    const spec = job.events.get(event);
    if (!spec) continue;
    const parts = [`github.event_name == '${event}'`];
    if (event === "workflow_run") {
      const names = spec.workflows.map((name) => `github.event.workflow_run.name == ${exprQuote(name)}`);
      parts.push(names.length === 1 ? names[0] : `(${names.join(" || ")})`);
    }
    // Only add the action filter when another job widened the union of types.
    if (!sameSet(spec.types, unions.types[event])) {
      const actions = spec.types.map((type) => `github.event.action == '${type}'`);
      parts.push(actions.length === 1 ? actions[0] : `(${actions.join(" || ")})`);
    }
    clauses.push(parts.length === 1 ? parts[0] : `(${parts.join(" && ")})`);
  }
  for (const schedule of job.schedules) clauses.push(`github.event.schedule == ${exprQuote(schedule.cron)}`);
  if (job.dispatchInputs) {
    const parts = ["github.event_name == 'workflow_dispatch'", `inputs.job == ${exprQuote(job.job)}`];
    // A required dispatch input stays optional in the shared caller; the job
    // that needs it is skipped when it is empty instead of failing inside.
    for (const [name, spec] of Object.entries(job.dispatchInputs)) if (spec.required) parts.push(`inputs.${name} != ''`);
    clauses.push(`(${parts.join(" && ")})`);
  }
  return ["    if: >-", ...clauses.map((clause, index) => `      ${clause}${index < clauses.length - 1 ? " ||" : ""}`)];
}

/** Inputs every called workflow declares for the runtime the caller pins. */
export const RUNTIME_INPUTS = ["runtime-repository", "runtime-ref"];
/** Input of the workflows that dispatch other jobs (`dispatches: true`). */
export const CALLER_INPUT = "caller-workflow";
const CALLER_FILE = GITHUB_WORKFLOW_PATH.split("/").at(-1);

function withYaml(job, { repository, sha }) {
  const lines = [];
  const set = new Set(job.call.map(([name]) => name));
  for (const name of INPUT_ORDER.filter((candidate) => job.dispatchInputs && candidate in job.dispatchInputs && !set.has(candidate))) {
    // `inputs` is empty on non-dispatch events; a boolean input must still
    // receive a boolean, hence `== true`.
    const value = DISPATCH_INPUTS[name].type === "boolean" ? `\${{ inputs.${name} == true }}` : `\${{ inputs.${name} }}`;
    lines.push(`      ${name}: ${value}`);
  }
  for (const [name, value] of job.call) lines.push(`      ${name}: ${value}`);
  // The runtime is the revision `uses:` pins, from the same repository.
  lines.push(`      runtime-repository: ${repository}`, `      runtime-ref: ${quote(sha)}`);
  if (job.dispatches) lines.push(`      ${CALLER_INPUT}: ${CALLER_FILE}`);
  return ["    with:", ...lines];
}

/**
 * GitHub caller workflow plus the decisions the maintainer should hear about
 * (dropped triggers). `githubWorkflow` returns only the text.
 */
export function githubWorkflowReport(modules, options = {}) {
  const {
    repository = DEFAULT_REPOSITORY,
    sha,
    tag,
    ci = DEFAULT_CI_WORKFLOWS,
    release = DEFAULT_RELEASE_WORKFLOWS,
  } = options;
  if (!REPOSITORY.test(repository)) throw new Error(`repository must look like owner/name, got ${JSON.stringify(repository)}`);
  assertPin({ sha, tag });
  const enabled = enabledModules(modules);
  const names = {
    ci: normalizeNames(ci, "ci workflow names"),
    release: normalizeNames(release, "release workflow names"),
  };
  if (enabled.includes("scheduledReview") && !PUBLISH_MODES.includes(publishMode(modules))) {
    throw new Error(`modules.scheduledReview.publish must be one of ${Object.keys(PUBLISH_RUNTIME_MODE).join(", ")}, got ${JSON.stringify(modules.scheduledReview.publish)}`);
  }
  const notes = [];
  const jobs = enabled.flatMap((name) => MODULE_WORKFLOWS[name].map((def) => resolveJob(name, def, modules, names, notes)));

  // Union of triggers.
  const unions = { types: {}, workflows: [] };
  for (const event of EVENT_ORDER) unions.types[event] = unionTypes(jobs, event);
  for (const job of jobs) for (const name of job.events.get("workflow_run")?.workflows ?? []) if (!unions.workflows.includes(name)) unions.workflows.push(name);
  const schedules = [];
  for (const job of jobs) {
    for (const schedule of job.schedules) {
      // No timezone means UTC, so "no timezone" and "UTC" are the same schedule.
      const same = schedules.find((item) => item.cron === schedule.cron);
      if (!same) {
        schedules.push({ ...schedule });
      } else if ((same.timezone ?? "UTC") !== (schedule.timezone ?? "UTC")) {
        throw new Error(
          `cron ${JSON.stringify(schedule.cron)} is used with two different time zones; ` +
            "github.event.schedule cannot tell them apart. Change modules.scheduledReview.schedule.",
        );
      } else if (schedule.timezone && !same.timezone) {
        same.timezone = schedule.timezone;
      }
    }
  }
  const dispatchJobs = jobs.filter((job) => job.dispatchInputs);
  const inputNames = INPUT_ORDER.filter((name) => dispatchJobs.some((job) => name in job.dispatchInputs));

  const lines = [
    "# Generated by `mordecai sync` from factory.yaml. Do not edit; run `mordecai sync`.",
    `# Modules: ${enabled.join(", ")}`,
  ];
  const options_ = {};
  if (enabled.includes("delivery")) options_.ci = names.ci;
  if (enabled.includes("operations")) options_.release = names.release;
  if (Object.keys(options_).length > 0) lines.push(`# options: ${JSON.stringify(options_)}`);
  lines.push(
    "# Each job calls one reusable workflow pinned to a full SHA and runs only for the",
    "# events (and event actions, and cron) the original workflow listened to.",
  );
  if (jobs.some((job) => job.events.has("workflow_run")) || notes.length > 0) {
    lines.push(
      "# workflow_run names workflows in THIS repository, so the Mordecai defaults are",
      "# replaced by yours: `mordecai sync --ci-workflow NAME` (delivery heartbeat) and",
      "# `--release-workflow NAME` (operations). The choice is kept in the options line.",
    );
    for (const note of notes) lines.push(`# NOTE ${note}`);
  }
  lines.push("name: mordecai", "run-name: mordecai ${{ inputs.job || github.event_name }}", "on:");
  for (const event of EVENT_ORDER) {
    if (unions.types[event].length === 0) continue;
    lines.push(`  ${event}:`);
    if (event === "workflow_run") lines.push(`    workflows: [${unions.workflows.map(quote).join(", ")}]`);
    lines.push(`    types: [${unions.types[event].join(", ")}]`);
  }
  if (schedules.length > 0) {
    lines.push("  schedule:");
    for (const schedule of schedules) {
      lines.push(`    - cron: ${quote(schedule.cron)}`);
      // UTC is what a schedule without `timezone:` means, and actionlint
      // refuses the literal "UTC" (it wants an IANA zone such as Etc/UTC).
      if (schedule.timezone && schedule.timezone !== "UTC") lines.push(`      timezone: ${schedule.timezone}`);
    }
  }
  lines.push("  workflow_dispatch:", "    inputs:");
  lines.push(
    "      job:",
    "        description: Which Mordecai job to run by hand",
    "        type: choice",
    `        options: [${dispatchJobs.map((job) => job.job).join(", ")}]`,
    `        default: ${dispatchJobs[0].job}`,
    "        required: true",
  );
  for (const name of inputNames) {
    const spec = DISPATCH_INPUTS[name];
    const users = dispatchJobs.filter((job) => name in job.dispatchInputs).map((job) => job.job);
    lines.push(`      ${name}:`, `        description: ${quote(`${spec.description} Used by: ${users.join(", ")}.`)}`, `        type: ${spec.type}`);
    if (spec.options) lines.push(`        options: [${spec.options.join(", ")}]`);
    if (name === "publish") lines.push(`        default: ${publishMode(modules)}`);
    else if ("default" in spec) lines.push(`        default: ${spec.default}`);
    lines.push("        required: false");
  }
  lines.push("", "permissions: {}", "", "jobs:");
  for (const job of jobs) {
    lines.push(`  ${job.job}:`);
    lines.push(...routingIf(job, unions));
    lines.push(...permissionsYaml(job.permissions, "    "));
    lines.push(`    uses: ${repository}/.github/workflows/${job.file}@${sha}${tag ? ` # ${tag}` : ""}`);
    lines.push("    secrets: inherit");
    lines.push(...withYaml(job, { repository, sha }));
  }
  return { text: `${lines.join("\n")}\n`, notes };
}

export function githubWorkflow(modules, options = {}) {
  return githubWorkflowReport(modules, options).text;
}

/** Modules that have no GitLab component yet. */
export const GITLAB_UNSUPPORTED = ["delivery", "operations"];

export const GITLAB_COMPONENTS = {
  review: {
    name: "pull-request-review",
    rules: [{ if: '$CI_PIPELINE_SOURCE == "merge_request_event"' }],
  },
  scheduledReview: {
    name: "daily-review",
    rules: [{ if: '$CI_PIPELINE_SOURCE == "schedule" && $MORDECAI_SCHEDULE == "scheduledReview"' }],
  },
};

function gitlabPlan(modules, { project, host }) {
  const enabled = enabledModules(modules);
  for (const name of GITLAB_UNSUPPORTED) {
    if (enabled.includes(name)) {
      throw new Error(
        `module "${name}" is not supported on GitLab yet: its workflows need the GitHub Actions runtime. ` +
          `Disable modules.${name} in factory.yaml to generate the GitLab configuration.`,
      );
    }
  }
  if (!GITLAB_PROJECT.test(project)) throw new Error(`project must look like group/name, got ${JSON.stringify(project)}`);
  if (!/^[A-Za-z0-9.-]+$/.test(host) && host !== "$CI_SERVER_FQDN") throw new Error(`invalid GitLab host ${JSON.stringify(host)}`);
  return enabled;
}

/** `.gitlab/mordecai.yml`: one `include: component:` per enabled module. */
export function gitlabCi(modules, options = {}) {
  const { project = DEFAULT_GITLAB_PROJECT, host = DEFAULT_GITLAB_HOST, sha, tag } = options;
  assertPin({ sha, tag });
  const enabled = gitlabPlan(modules, { project, host });
  const lines = [
    "# Generated by `mordecai sync` from factory.yaml. Do not edit; run `mordecai sync --forge gitlab`.",
    `# Modules: ${enabled.join(", ")}`,
    "# Add to .gitlab-ci.yml:  include: [{ local: .gitlab/mordecai.yml }]",
    "# Pipeline schedules are not YAML. `mordecai sync --forge gitlab` prints the commands that",
    "# create them; the daily job only runs from a schedule that sets MORDECAI_SCHEDULE=scheduledReview.",
    "include:",
  ];
  for (const name of enabled) {
    const component = GITLAB_COMPONENTS[name];
    lines.push(`  - component: ${host}/${project}/${component.name}@${sha}${tag ? ` # ${tag}` : ""}`);
    lines.push("    inputs:", `      ref: ${sha}`, "      rules:");
    for (const rule of component.rules) lines.push(`        - if: ${exprQuote(rule.if)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The GitLab pipeline schedules an enabled module needs (created by hand). */
export function gitlabSchedules(modules) {
  assertModules(modules);
  const schedules = [];
  if (modules.scheduledReview.enabled === true) {
    schedules.push({
      module: "scheduledReview",
      description: "Mordecai scheduled review",
      cron: assertCron(modules.scheduledReview.schedule, "modules.scheduledReview.schedule"),
      timezone: assertTimezone(modules.scheduledReview.timezone ?? "UTC", "modules.scheduledReview.timezone"),
      variable: { key: "MORDECAI_SCHEDULE", value: "scheduledReview" },
    });
  }
  return schedules;
}

/** Shell commands (printed, never run) that create the schedules via `glab api`. */
export function gitlabScheduleCommands(schedules, { ref = "main" } = {}) {
  const shell = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  return schedules.flatMap((schedule) => [
    `# ${schedule.module}: ${schedule.cron} (${schedule.timezone})`,
    `glab api --method POST projects/:id/pipeline_schedules -f description=${shell(schedule.description)} -f ref=${shell(ref)} -f cron=${shell(schedule.cron)} -f cron_timezone=${shell(schedule.timezone)} -f active=true`,
    `# note the "id" in the response, then:`,
    `glab api --method POST projects/:id/pipeline_schedules/<id>/variables -f key=${shell(schedule.variable.key)} -f value=${shell(schedule.variable.value)}`,
  ]);
}
