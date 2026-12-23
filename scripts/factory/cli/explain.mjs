/**
 * `mordecai explain [--module X] [--json]`
 *
 * Offline and credential-free: reads factory.yaml (honouring FACTORY_CONFIG and
 * the FACTORY_* variables, which is how repository variables arrive) and says,
 * in plain language, what each module runs on, with which identity, model and
 * tools, what it can publish and who merges. `explain()` is pure; `main()` does
 * the I/O.
 *
 * It describes the repository it runs in: with no factory.yaml in the working
 * directory (and FACTORY_CONFIG unset) it fails rather than describing
 * Mordecai's own checkout.
 *
 * Exit codes: 0 ok, 2 usage error (unknown flag, module or forge, a flag without
 * its value), no factory.yaml here, or an unreadable or invalid configuration.
 *
 * A key whose runtime is not built yet still validates; explain says "accepted, not yet active (#NNN)" next to it
 * (modules.mjs NOT_YET_ACTIVE names the issue).
 */
import { existsSync, readFileSync } from "node:fs";
import { env } from "node:process";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { configFileWarnings, configLoadMessage, customExpertWarnings, findConfig, loadConfig, NOTHING_TO_RUN, NoConfigError } from "../config.mjs";
import { MODULE_NAMES, notYetActive, rolesEnabledByOverrides } from "../modules.mjs";
import { BUILTIN_EXPERTS } from "../release-defaults.mjs";
import { canonicalRepository } from "../repository.mjs";
import { GITHUB_WORKFLOW_PATH, MODULE_WORKFLOWS } from "../sync/generate.mjs";
import { readExisting } from "../sync/cli.mjs";
import { didYouMean } from "./flags.mjs";
import { cliRelease, describeRelease, releaseMismatch } from "../sync/release.mjs";
import { REQUIRED_CHECKS } from "../automerge-eligibility.ts";
import { DIGEST_LABEL, EXPLORED_LABEL } from "../../daily-review/labels.mjs";

const EX_USAGE = 2;
const EX_NO_CONFIG = 2;
const READY_LABEL = "ready-for-agent";
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Environment variable behind each env-overridable dotted path. */
const ENV_FOR_PATH = {
  "overrides.runtime.modelChain": "FACTORY_MODEL_CHAIN",
  "modules.delivery.limits.concurrentChanges": "FACTORY_CONCURRENT_CHANGES",
  "modules.delivery.limits.concurrentReviews": "FACTORY_CONCURRENT_REVIEWS",
  "modules.delivery.limits.attemptsPerTask": "FACTORY_ATTEMPTS_PER_TASK",
  "modules.delivery.limits.issuesPerDay": "FACTORY_ISSUES_PER_DAY",
  "modules.delivery.limits.riskLabels": "FACTORY_RISK_LABELS",
  "identities.master.login": "FACTORY_APP_SLUG",
  owner: "FACTORY_OWNER",
};

// ---- small helpers ----

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (items) => items.join(", ");

function two(n) {
  return String(n).padStart(2, "0");
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid URL)";
  }
}

/** A five-field cron in words; unusual shapes fall back to the raw expression. */
export function describeCron(expression) {
  const fields = String(expression).trim().split(/\s+/);
  if (fields.length !== 5) return `cron \`${expression}\``;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  if (hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    const step = /^\*\/(\d+)$/.exec(minute);
    if (step) return `every ${step[1]} minutes`;
    if (/^\d+(,\d+)*$/.test(minute)) {
      const minutes = minute.split(",");
      const last = minutes.pop();
      return `at minute${minutes.length ? "s" : ""} ${minutes.length ? `${minutes.join(", ")} and ` : ""}${last} of every hour`;
    }
  }
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour) || dayOfMonth !== "*" || month !== "*") {
    return `cron \`${expression}\``;
  }
  const at = `${two(Number(hour))}:${two(Number(minute))}`;
  if (dayOfWeek === "*") return `every day at ${at}`;
  const names = [];
  for (const part of dayOfWeek.split(",")) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range) {
      const [from, to] = [Number(range[1]) % 7, Number(range[2]) % 7];
      if (names.length === 0 && !dayOfWeek.includes(",")) {
        return `${DAYS[from]} to ${DAYS[to]} at ${at}`;
      }
      for (let d = Number(range[1]); d <= Number(range[2]); d += 1) names.push(DAYS[d % 7]);
    } else if (/^\d$/.test(part)) names.push(DAYS[Number(part) % 7]);
    else return `cron \`${expression}\``;
  }
  return `${names.join(", ")} at ${at}`;
}

function intakeWording(mode) {
  const base = `issues labelled ${READY_LABEL}`;
  if (mode === "handle") {
    return `${base}; Mordecai assesses new issues and offers them itself, and only genuine owner choices escalate, as a question`;
  }
  if (mode === "advise") {
    return `${base}; Mordecai assesses new issues and comments, and the label is applied only after the owner agrees`;
  }
  return `${base}; a maintainer applies the label, Mordecai never offers issues itself`;
}

const DIGEST_WORDING = `one digest issue per day titled "Mordecai daily review YYYY-MM-DD", labelled ${DIGEST_LABEL}, never queued for delivery`;

function publishWording(publish) {
  if (publish === "summary") return "a job summary only; nothing is posted";
  if (publish === "webhook") return "a job summary only for now; the webhook sink is not yet active (#151)";
  if (publish === "issues") {
    return `one issue per finding labelled ${EXPLORED_LABEL}, at most 5 per run, never queued for delivery, plus the digest issue labelled ${DIGEST_LABEL}`;
  }
  return DIGEST_WORDING;
}

/**
 * Every schedule the module's generated workflows listen to, from the same
 * table `mordecai sync` generates from, in words. Module-set crons take the
 * module's own schedule and timezone. On GitLab only those exist.
 */
export function schedulesOf(name, view, forge = "github") {
  const seen = new Set();
  const found = [];
  for (const definition of MODULE_WORKFLOWS[name] ?? []) {
    for (const item of definition.on?.schedule ?? []) {
      // GitLab has no fixed-cron jobs: only the module's own schedule exists there.
      if (forge === "gitlab" && !item.module) continue;
      const cron = item.module ? view.schedule : item.cron;
      if (!cron || seen.has(cron)) continue;
      seen.add(cron);
      const timezone = item.module ? view.timezone : undefined;
      found.push({ cron, timezone, text: `${describeCron(cron)}${timezone ? ` (${timezone})` : ""}` });
    }
  }
  return found;
}

/** What each delivery job is for, by the job id MODULE_WORKFLOWS gives it (a test keeps the two tables in step). */
export const JOB_PURPOSES = Object.freeze({
  "delivery-issue": "issue intake",
  "delivery-fix-loop": "repair loop",
  "delivery-janitor": "janitor",
  "delivery-decisions": "decisions",
  "delivery-merge": "merge",
  "delivery-automerge": "auto-merge",
  "delivery-sweep": "sweep",
});

/**
 * The fixed-cron passes a module's jobs make in the background, one per job and schedule, in generation order.
 * GitLab has none (only the module's own schedule exists there).
 * @returns {{ cron: string, job: string, purpose: string }[]}
 */
export function backgroundPasses(name, forge = "github") {
  if (forge === "gitlab") return [];
  return (MODULE_WORKFLOWS[name] ?? []).flatMap((definition) =>
    (definition.on?.schedule ?? []).filter((item) => item.cron).map((item) => ({
      cron: item.cron, job: definition.job, purpose: JOB_PURPOSES[definition.job] ?? (name === "delivery" ? definition.job : "catches missed events"),
    })));
}

function sourceLabel(source, path) {
  if (source === "env") return `env ${ENV_FOR_PATH[path] ?? "FACTORY_*"}`;
  if (source === "file") return "factory.yaml";
  return "release default";
}

function valueText(value) {
  if (typeof value === "string") return value === "" ? '""' : value;
  return JSON.stringify(value);
}

/** Dotted leaf paths of a module view, arrays and null kept whole. */
function leaves(value, prefix, out = []) {
  if (isMap(value)) {
    for (const [key, child] of Object.entries(value)) leaves(child, `${prefix}.${key}`, out);
  } else out.push([prefix, value]);
  return out;
}

// ---- what each setting does ----

const inList = (items, empty) => (items.length ? items.join(", ") : empty);

/**
 * The effect of each key `explain` spells out, by dotted path. Only keys a repository sets in factory.yaml get a line.
 * `value` is the resolved value; the text says what the key does once its runtime exists, whether or not it does yet.
 */
const EFFECTS = {
  "model.endpoint": (value) => `model calls go to ${hostOf(value)} instead of the default provider`,
  "model.tokenFrom": (value) => `the model token is read from the secret ${value}`,
  "budget.monthlyUsd": (value) => `spending is capped at $${value} for the budget period`,
  "budget.until": (value) => (value === "quota"
    ? "the budget period lasts until the model provider's own quota resets"
    : "the budget period is a calendar month"),
  "budget.onExceed": () => "at the cap a run is skipped, and the reason is recorded; nothing else is stopped",
  "labels.finding": (value) => `issues for findings carry the label ${value}`,
  "labels.digest": (value) => `digest issues carry the label ${value}`,
  "labels.ready": (value) => `an issue is offered to delivery with the label ${value}`,
  "labels.blocked": (value) => `a held issue carries the label ${value}`,
  "runtime.repository": (value) => `the runtime and the called workflows come from ${value}, a mirror, instead of ${canonicalRepository()}`,
  "forge.gitlab.host": (value) => `GitLab components are included from ${value}`,
  "forge.gitlab.componentPath": (value) => `GitLab components are included from the project ${value}`,
  "inbox.mention": (value) => (value.length ? `${value.map((name) => `@${name}`).join(", ")} are mentioned in what Mordecai posts` : "nobody is mentioned in what Mordecai posts"),
  "trust.autoPromote": () => "Mordecai never moves itself to a higher trust level; the owner does",
  "modules.review.publish": (value) => (value === "summary"
    ? "writes only the job summary: no comment, no check, no label"
    : "posts the review as a pull request comment"),
  "modules.review.comment": (value) => ({ update: "keeps one comment per pull request and edits it", new: "posts a new comment on every run", none: "posts no comment" })[value],
  "modules.review.check": (value) => ({ none: "reports no check", neutral: "reports a neutral check" })[value] ?? `reports a check named "${value}"`,
  "modules.review.include": (value) => (value.length ? `reviews only files matching ${value.join(", ")}` : "reviews every file"),
  "modules.review.exclude": (value) => (value.length ? `leaves out files matching ${value.join(", ")}` : "leaves nothing out"),
  "modules.review.skip.drafts": (value) => (value ? "skips draft pull requests" : "reviews draft pull requests"),
  "modules.review.skip.authors": (value) => `skips pull requests by ${inList(value, "nobody")}`,
  "modules.review.skip.labels": (value) => `skips pull requests labelled ${inList(value, "(none)")}`,
  "modules.review.trigger": (value) => `reviews on these events: ${list(value.map((entry) => (entry.startsWith("label:") ? `labelled ${entry.slice(6)}` : entry.replaceAll("_", " "))))}`,
  "modules.review.catchUp": (value) => (value === "off" ? "runs no catch-up pass for missed events" : `runs a catch-up pass for missed events ${value === "hourly" ? "every hour" : `on the cron ${value}`}`),
  "modules.review.minSeverity": (value) => `reports findings of ${value} severity or higher`,
  "modules.review.maxFindings": (value) => (value === null ? "reports every finding" : `reports at most ${value} findings per review`),
  "modules.review.language": (value) => `writes the review in ${value}`,
  "modules.review.limits.reviewsPerDay": (value) => (value === null ? "no limit on reviews per day" : `at most ${value} reviews per day; later ones are skipped and the reason recorded`),
  "modules.review.limits.maxDiffLines": (value) => (value === null ? "no limit on diff size" : `skips a pull request whose diff is over ${value} lines, and records why`),
  "modules.review.experts": (value) => `reviews with ${inList(value, "the built-in reviewer")}`,
  "modules.botPullRequests.authors": (value) => `covers pull requests by ${inList(value, "nobody")}`,
  "modules.botPullRequests.action": (value) => ({ review: "reviews them in a lane of their own", label: "labels them without a review", "merge-when-green": "merges them once checks are green and review passes" })[value],
  "modules.scheduledReview.sink.webhook": (value) => `findings are posted to ${hostOf(value)}`,
  "modules.scheduledReview.limits.maxFindings": (value) => (value === null ? "no limit on findings per run" : `at most ${value} findings per run`),
  "modules.scheduledReview.pauseWhenNoiseAbove": (value) => (value === null ? "never pauses itself" : `pauses itself when more than ${Math.round(value * 100)}% of findings are closed as noise`),
  "modules.triage.mode": (value) => (value === "handle"
    ? "assesses new issues and offers them to delivery itself"
    : "assesses new issues and comments; the label is applied only after the owner agrees"),
  "modules.delivery.pilot": (value) => (value ? "delivery runs as a pilot" : "delivery runs without pilot limits"),
  "modules.delivery.repair": (value) => (value ? "the repair loop answers review feedback and failing checks" : "the repair loop is off"),
  "modules.delivery.reportFactoryDefects": (value) => (value ? "a runtime defect is reported as a Discussion in this repository" : "runtime defects are not reported"),
  "modules.merge.scope": (value) => (value === "twoWayDoors"
    ? "merges changes that are green, approved on the exact head and touch no one-way path"
    : "merges dependency-bot pull requests that are green and reviewed"),
};

/**
 * What a value looks like in the report. A webhook URL's path is the credential of most webhook services, so only
 * its host is shown; every other value is printed as written.
 */
const shown = (path, value) => (path === "modules.scheduledReview.sink.webhook" && typeof value === "string" ? `https://${hostOf(value)}/…` : value);

/** "accepted, not yet active (#NNN)", or "accepted, not yet active (no issue assigned yet)". */
const pendingText = (issue) => `accepted, not yet active (${issue === null ? "no issue assigned yet" : `#${issue}`})`;

// ---- data model ----

const pathInFile = (path) => path.replace(/\.requiredChecks$/, ".checks.required");

function sourceOf(config, path) {
  const recorded = config.sources?.[pathInFile(path)];
  if (recorded === "env") return "env";
  if (recorded) return recorded;
  const limit = /^modules\.delivery\.limits\.(.+)$/.exec(path);
  if (limit && config.sources?.[`overrides.limits.${limit[1]}`]) return config.sources[`overrides.limits.${limit[1]}`];
  return "default";
}

function modelOf(config) {
  const chain = config.runtime?.modelChain ?? [];
  const path = "overrides.runtime.modelChain";
  return { model: chain[0] ?? null, source: sourceLabel(config.sources?.[path] ?? "default", path) };
}

function identityOf(config, { appId, appSlug, forge }) {
  const login = config.identities?.[config.identity]?.login;
  const fromEnv = config.sources?.["identities.master.login"] === "env";
  let slug = null;
  if (appSlug) slug = String(appSlug).replace(/\[bot\]$/, "");
  else if (fromEnv) slug = login ? login.replace(/\[bot\]$/, "") : null;
  return {
    login: slug ? `${slug}[bot]` : null,
    text: slug
      ? `${slug}[bot]`
      : forge === "gitlab"
        ? `not set yet (mordecai init configures it; until then ${login ?? "mordecai-factory[bot]"})`
        // The login is the GitHub variable FACTORY_APP_SLUG, or the release default (GitLab has no App).
        : `not set (set FACTORY_APP_SLUG: gh variable set FACTORY_APP_SLUG --body <slug>; mordecai init sets it on a new install; until then ${login ?? "mordecai-factory[bot]"})`,
    appId: appId ? String(appId) : null,
  };
}

/** The listed scheduled-review experts, each marked built in or custom. Only a built-in runs (#159). */
function expertsOf(names) {
  return names.map((name) => (BUILTIN_EXPERTS.includes(name)
    ? { name, source: "builtin", runs: true }
    : { name, source: "custom", runs: false, file: `.mordecai/experts/${name}.md`, issue: 159 }));
}

/**
 * Every leaf of the settings that apply to all modules, as [dotted path, value], whatever its source.
 * `modules` are walked per module by the caller.
 */
function settingLeaves(config) {
  const out = [];
  for (const key of ["model", "budget", "labels", "forge", "inbox", "trust"]) {
    if (config[key] !== undefined) leaves(config[key], key, out);
  }
  if (config.runtime?.repository !== undefined) out.push(["runtime.repository", config.runtime.repository]);
  return out;
}

/** Leaves of one module's view that the file sets (not enabled, impliedBy), as [path, value]. */
function moduleLeaves(name, config) {
  const { enabled: _enabled, impliedBy: _impliedBy, ...rest } = config.modules[name];
  return leaves(rest, `modules.${name}`);
}

/** The `path = value: effect` lines for the leaves a file sets, with the "not yet active" mark where it applies. */
function settingsOf(config, entries) {
  return entries
    .filter(([path]) => config.sources?.[path] === "file" && Object.hasOwn(EFFECTS, path))
    .map(([path, value]) => {
      const issue = notYetActive(path, value);
      return {
        path,
        value: shown(path, value),
        effect: EFFECTS[path](value),
        ...(issue !== undefined ? { status: pendingText(issue), notYetActive: issue } : {}),
      };
    });
}

function moduleData(name, config, ctx) {
  const view = config.modules[name];
  const common = { enabled: view.enabled === true, ...(view.impliedBy ? { impliedBy: view.impliedBy } : {}) };
  if (!common.enabled) {
    const example = name === "operations" ? "operations: { url: https://example.com/health }" : `${name}: {}`;
    return { ...common, howToEnable: `add \`${example}\` under modules` };
  }
  const forge = ctx.forge === "gitlab" ? "gitlab" : "github";
  const request = forge === "gitlab" ? "merge requests" : "pull requests";
  const identity = ctx.identity;
  const model = ctx.model;
  const schedules = schedulesOf(name, view, forge);
  const scheduleText = list(schedules.map((entry) => entry.text));
  const settings = settingsOf(config, moduleLeaves(name, config));
  const withSettings = { ...common, ...(settings.length ? { settings } : {}) };
  if (name === "review") {
    return {
      ...withSettings,
      runsOn: `${request} opened, updated, reopened or marked ready, from branches in this repository (forks are skipped)${
        schedules.length ? `; also ${scheduleText}, to catch missed events` : ""
      }`,
      backgroundPasses: backgroundPasses(name, forge),
      schedules: schedules.map(({ cron, timezone }) => ({ cron, timezone })),
      identity,
      model,
      publishes: forge === "gitlab"
        ? 'one review comment and a "Factory Review" status per head'
        : 'one review comment and a "Factory Review" check per head',
      merges: "never. Merges stay with maintainers.",
    };
  }
  if (name === "botPullRequests") {
    return {
      ...withSettings,
      runsOn: `nothing yet (${pendingText(152)}): no lane for ${list(view.authors)} exists`,
      authors: [...view.authors],
      action: view.action,
      publishes: "nothing yet",
    };
  }
  if (name === "scheduledReview") {
    const experts = expertsOf(view.experts);
    return {
      ...withSettings,
      runsOn: `${scheduleText}, or on demand${experts.some((expert) => expert.runs) ? "" : `; ${NOTHING_TO_RUN}`}`,
      schedules: schedules.map(({ cron, timezone }) => ({ cron, timezone })),
      schedule: view.schedule,
      timezone: view.timezone,
      backgroundPasses: backgroundPasses(name, forge),
      identity,
      model,
      experts,
      publish: view.publish,
      publishes: publishWording(view.publish),
    };
  }
  if (name === "triage") {
    const delivery = config.modules.delivery.enabled;
    return {
      ...withSettings,
      runsOn: `${intakeWording(view.mode)}. ${delivery
        ? `Its own workflow and its issues-write-only token are ${pendingText(155)}; until then the delivery jobs act on this mode`
        : `Nothing runs until delivery is enabled or its own workflow lands (${pendingText(155)})`}`,
      mode: view.mode,
      identity,
      publishes: "assessments as issue comments; the ready label only after the owner agrees (advise) or on its own (handle)",
    };
  }
  if (name === "delivery") {
    return {
      ...withSettings,
      runsOn: intakeWording(config.autonomy.triageMode),
      backgroundPasses: backgroundPasses(name, forge),
      schedules: schedules.map(({ cron, timezone }) => ({ cron, timezone })),
      intake: config.autonomy.triageMode,
      identity,
      model,
      publishes: "Changes on factory/* branches",
      pilot: view.pilot,
      repair: view.repair,
      merges: config.autonomy.mergeTwoWayDoors ? "two-way-door Changes (see merge)" : "never. Merges stay with maintainers.",
      requiredChecks: [...view.requiredChecks],
      conflicts: view.conflicts,
      limits: { ...view.limits },
    };
  }
  if (name === "merge") {
    const twoWay = view.scope === "twoWayDoors";
    const checks = [...new Set([...REQUIRED_CHECKS, ...config.modules.delivery.requiredChecks])];
    return {
      ...withSettings,
      runsOn: twoWay
        ? "Changes the delivery jobs finish, on their own schedule"
        : `nothing yet (${pendingText(152)}): no lane for dependency-bot pull requests exists`,
      scope: view.scope,
      identity,
      publishes: twoWay ? "merges" : "nothing yet",
      merges: twoWay
        ? `two-way-door Changes that pass review and required checks: ${list(checks)}; one-way doors wait for the owner`
        : "nothing yet",
      requiredChecks: twoWay ? checks : [],
    };
  }
  return {
    ...withSettings,
    runsOn: view.url ? `health URL ${view.url} ${scheduleText}` : "no health URL configured; nothing is probed",
    schedules: schedules.map(({ cron, timezone }) => ({ cron, timezone })),
    url: view.url,
    apps: [...view.apps],
    recovery: view.recovery,
    identity,
    publishes: view.recovery === "restart-once"
      ? `health reports; restarts ${view.apps.length ? list(view.apps) : "each app"} once when a check fails`
      : "health reports; apps are never restarted",
  };
}

function resolvedValues(name, config) {
  return moduleLeaves(name, config).map(([path, value]) => {
    const issue = notYetActive(path, value);
    return {
      path,
      value: shown(path, value),
      source: sourceLabel(sourceOf(config, path), path),
      ...(issue !== undefined ? { status: pendingText(issue), notYetActive: issue } : {}),
    };
  });
}

/** Everything the file sets that validates but has no runtime yet, as { path, issue }. */
function pendingOf(config) {
  const entries = [...settingLeaves(config), ...MODULE_NAMES.filter((name) => config.modules[name].enabled).flatMap((name) => moduleLeaves(name, config))];
  const set = entries.filter(([path]) => config.sources?.[path] === "file");
  const found = set.flatMap(([path, value]) => {
    const issue = notYetActive(path, value);
    return issue === undefined ? [] : [{ path, issue }];
  });
  // A module with no key of its own that is still not built (botPullRequests: {}, triage: {}) is named once.
  for (const name of ["botPullRequests", "triage"]) {
    const at = `modules.${name}`;
    if (config.modules[name].enabled && !found.some((entry) => entry.path.startsWith(`${at}.`))) found.push({ path: at, issue: notYetActive(at) });
  }
  return found;
}

function buildReport(config, options) {
  const ctx = {
    forge: options.forge,
    identity: identityOf(config, options),
    model: modelOf(config),
  };
  const modules = {};
  for (const name of MODULE_NAMES) {
    modules[name] = moduleData(name, config, ctx);
  }
  const byOverrides = Object.fromEntries(rolesEnabledByOverrides(config).map((role) => [role, { ...config.roles[role].permissions }]));
  const settings = settingsOf(config, settingLeaves(config));
  const pending = pendingOf(config);
  return {
    release: options.release ?? "unknown",
    configVersion: config.version,
    ...(Object.keys(byOverrides).length > 0 ? { rolesEnabledByOverrides: byOverrides } : {}),
    header: header(options.release ?? "unknown", options.cli === true),
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.pinned ? { pinned: { sha: options.pinned.sha, tag: options.pinned.tag ?? null } } : {}),
    ...(settings.length ? { settings } : {}),
    modules,
    ...(pending.length ? { notYetActive: pending } : {}),
    notAvailable: [{ command: "mordecai report", issue: 147 }, { command: "mordecai remove", issue: 147 }],
  };
}

/** `cli`: the release is the checkout running this command, not the one a repository pins. */
function header(release, cli = false) {
  return `Mordecai ${cli ? "CLI " : ""}${release} · factory.yaml v1`;
}

// ---- rendering ----

const LABEL_WIDTH = 13;

function wrapped(text, indent, width = 100) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && indent + line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

function row(label, text) {
  const pad = "  " + label.padEnd(LABEL_WIDTH);
  const [first, ...rest] = wrapped(text, pad.length);
  return [pad + first, ...rest.map((line) => " ".repeat(pad.length) + line)];
}

/** One setting: `path = value: effect (accepted, not yet active (#NNN))`. */
const settingText = (setting) => `${setting.path} = ${Array.isArray(setting.value) ? `[${list(setting.value)}]` : valueText(setting.value)}: ${setting.effect}${setting.status ? ` (${setting.status})` : ""}`;

function renderModule(name, data) {
  const head = name.padEnd(19);
  if (!data.enabled) return [`${head}disabled (${data.howToEnable})`];
  const lines = [`${head}enabled${data.impliedBy ? ` (required by ${data.impliedBy})` : ""}`];
  lines.push(...row("Runs on", data.runsOn));
  // One line per background pass, so the cron and the job it wakes are never lost in a sentence.
  data.backgroundPasses?.forEach(({ cron, job, purpose }, index) => {
    lines.push(`  ${(index === 0 ? "Background" : "").padEnd(LABEL_WIDTH)}${cron}  ${job} (${purpose})`);
  });
  if (data.identity) {
    const id = data.identity;
    lines.push(...row("Identity", id.appId ? `${id.text} (GitHub App ${id.appId})` : id.text));
  }
  if (data.model) {
    lines.push(...row("Model", data.model.model ? `${data.model.model} (${data.model.source})` : "none configured"));
  }
  if (data.experts) {
    // A custom expert is accepted, not run (#159): the list says which of the listed experts run.
    const runs = data.experts.filter((expert) => expert.runs);
    lines.push(...row("Experts", runs.length > 0 ? list(runs.map((expert) => expert.name)) : "none run yet (every listed expert is custom)"));
    for (const expert of data.experts.filter((entry) => !entry.runs)) {
      lines.push(...row("", `${expert.name}: custom, ${expert.file}; ${pendingText(expert.issue)}`));
    }
  }
  if (data.recovery) lines.push(...row("Recovery", data.recovery));
  lines.push(...row("Publishes", data.publishes));
  if (data.merges) lines.push(...row("Merges", data.merges));
  if (data.limits) {
    const l = data.limits;
    const parts = [
      `${l.concurrentChanges} Change${l.concurrentChanges === 1 ? "" : "s"} at a time`,
      `${l.attemptsPerTask} attempts per task`,
      `${l.issuesPerDay} issues per day`,
    ];
    if (l.riskLabels?.length) parts.push(`exclusive risk lanes: ${list(l.riskLabels)}`);
    lines.push(...row("Limits", parts.join(" · ")));
  }
  for (const setting of data.settings ?? []) lines.push(...row("Setting", settingText(setting)));
  return lines;
}

/**
 * The value as the table shows it. scheduledReview.experts is the list that runs: a custom expert is accepted, never
 * executed, so a name that is not built in carries `(custom, not run)`.
 */
function tableValue(entry) {
  if (!["modules.scheduledReview.experts", "modules.review.experts"].includes(entry.path) || !Array.isArray(entry.value)) return valueText(entry.value);
  return entry.value.map((expert) => (BUILTIN_EXPERTS.includes(expert) ? expert : `${expert} (custom, not run)`)).join(", ") || "none";
}

function renderTable(name, rows) {
  const texts = rows.map((entry) => tableValue(entry));
  const sources = rows.map((entry) => (entry.status ? `${entry.source}; ${entry.status}` : entry.source));
  const width = Math.max(...rows.map((entry) => entry.path.length), 4);
  const valueWidth = Math.max(...texts.map((text) => text.length), 5);
  const line = (a, b, c) => `  ${a.padEnd(width)}  ${b.padEnd(valueWidth)}  ${c}`.trimEnd();
  return [
    "",
    `Resolved values for ${name}`,
    line("Path", "Value", "Source"),
    ...rows.map((entry, index) => line(entry.path, texts[index], sources[index])),
  ];
}

/**
 * Pure: the explanation of one loaded config.
 * @param {any} config            result of loadConfig
 * @param {{ module?: string, json?: boolean, release?: string, cli?: boolean, pinned?: { sha: string, tag?: string }, configPath?: string, appId?: string|number, appSlug?: string, forge?: string }} [options]
 * @returns {string}
 */
export function explain(config, options = {}) {
  if (options.module !== undefined && !MODULE_NAMES.includes(options.module)) {
    throw new Error(`Unknown module "${options.module}" (want ${MODULE_NAMES.join(", ")})`);
  }
  const report = buildReport(config, options);
  const selected = options.module;
  if (options.json) {
    if (selected) {
      report.resolved = { [selected]: resolvedValues(selected, config) };
    }
    return `${JSON.stringify(report, null, 2)}\n`;
  }
  const lines = [
    report.header,
    ...(options.configPath ? [`Config: ${options.configPath}`] : []),
    ...(options.pinned ? [`Pinned: ${options.pinned.sha} (${options.pinned.tag ?? "untagged"})`] : []),
    "",
  ];
  for (const name of MODULE_NAMES) {
    lines.push(...renderModule(name, report.modules[name]));
  }
  // Settings that apply to every module, listed only when the file sets them.
  if (report.settings) {
    lines.push("", "Settings");
    for (const setting of report.settings) lines.push(...row("", settingText(setting)));
  }
  // A role no enabled module derives, kept by overrides.roles: workflows that gate on the role still run.
  const byOverrides = Object.entries(report.rolesEnabledByOverrides ?? {});
  if (byOverrides.length > 0) {
    lines.push("", "Roles");
    for (const [role, permissions] of byOverrides) {
      lines.push(...row(role, `enabled by overrides (${list(Object.entries(permissions).map(([scope, level]) => `${scope}:${level}`))})`));
    }
  }
  if (selected) lines.push(...renderTable(selected, resolvedValues(selected, config)));
  lines.push("", `Not available yet: ${list(report.notAvailable.map((entry) => `\`${entry.command}\``))} (#${report.notAvailable[0].issue}).`);
  return `${lines.join("\n")}\n`;
}

// ---- CLI ----

function usage() {
  return `Usage: mordecai explain [options]

  --module NAME      ${MODULE_NAMES.join(", ")}: also show every resolved value of that module and where it came from
  --json             print the report as JSON instead of text
  --forge NAME       github or gitlab: say "pull requests" or "merge requests" and leave out what GitLab cannot do (default: github)
  --app-id ID        the GitHub App id, shown with the identity
  --app-slug SLUG    the GitHub App slug, shown as the bot login (SLUG[bot])
  --repo OWNER/REPO  accepted and ignored: explain reads factory.yaml in the current directory
  --help             print this text
`;
}

const EXPLAIN_FLAGS = ["--json", "--module", "--forge", "--app-id", "--app-slug", "--repo", "--help"];

function parseArgs(argv) {
  const options = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      i += 1;
      if (argv[i] === undefined || argv[i].startsWith("--")) missing = flag;
      return argv[i];
    };
    let missing;
    if (flag === "--json") options.json = true;
    else if (flag === "--module") options.module = value();
    else if (flag === "--forge") options.forge = value();
    else if (flag === "--app-id") options.appId = value();
    else if (flag === "--app-slug") options.appSlug = value();
    else if (flag === "--repo") value(); // accepted for the sake of `init`/`try` habits; explain describes the repository it runs in
    else if (flag === "--help" || flag === "-h") options.help = true;
    else {
      const suggestion = didYouMean(flag, EXPLAIN_FLAGS);
      return { error: `Unknown argument: ${arg}${suggestion ? `\n${suggestion}` : ""}` };
    }
    if (missing !== undefined) return { error: `${missing} needs a value` };
  }
  return { options };
}

const RUNTIME_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * The commit and release the generated workflow in `cwd` pins (`.github/workflows/mordecai.yml`), or undefined when
 * there is none or it names no commit. The tag is the comment after the commit when it is a release tag.
 */
export function pinnedRelease(cwd) {
  const workflow = join(cwd, GITHUB_WORKFLOW_PATH);
  if (!existsSync(workflow)) return undefined;
  try {
    const { sha, tag } = readExisting(readFileSync(workflow, "utf8"), "github");
    return sha ? { sha, tag: tag && /^v\d+\.\d+\.\d+$/.test(tag) ? tag : undefined } : undefined;
  } catch {
    // An unreadable workflow says nothing about the pin.
    return undefined;
  }
}

/**
 * The release of the Mordecai checkout running this command, never from package.json (its version is not kept
 * in step with the tags): its exact tag, else `unreleased (<short sha>)`.
 */
export function releaseLabel(runtimeRoot = RUNTIME_ROOT) {
  return describeRelease(runtimeRoot);
}

/** As the user named it when relative; relative to the working directory when an absolute file is inside it. */
function displayPath(file, cwd) {
  if (!isAbsolute(file)) return file;
  const rel = relative(cwd, file);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : file;
}

/** @param {string[]} argv @param {{ cwd?: string, stdout?: (text: string) => void, stderr?: (text: string) => void, cliRelease?: { tag?: string, sha?: string } }} [io] @returns {Promise<number>} exit code */
export async function main(argv = [], io = {}) {
  const out = io.stdout ?? ((text) => process.stdout.write(text));
  const err = io.stderr ?? ((text) => process.stderr.write(text));
  const parsed = parseArgs(argv);
  if (parsed.error) {
    err(`${parsed.error}\n${usage()}`);
    return EX_USAGE;
  }
  const options = parsed.options;
  if (options.help) {
    out(usage());
    return 0;
  }
  if (options.module !== undefined && !MODULE_NAMES.includes(options.module)) {
    err(`Unknown module "${options.module}". Modules: ${MODULE_NAMES.join(", ")}\n`);
    return EX_USAGE;
  }
  if (options.forge !== undefined && !["github", "gitlab"].includes(options.forge)) {
    err(`Unknown forge "${options.forge}". Forges: github, gitlab\n`);
    return EX_USAGE;
  }
  const cwd = io.cwd ?? process.cwd();
  const cli = io.cliRelease ?? cliRelease(RUNTIME_ROOT);
  const pinned = pinnedRelease(cwd);
  const mismatch = releaseMismatch(cli, pinned);
  if (mismatch) {
    err(`${mismatch}\n`);
    return EX_USAGE;
  }
  let config;
  let configPath;
  try {
    const found = findConfig(undefined, env, { cwdOnly: true, cwd });
    configPath = displayPath(found, cwd);
    config = loadConfig(found, env);
  } catch (error) {
    if (error instanceof NoConfigError) {
      err(`${error.message}\n`);
      return EX_NO_CONFIG;
    }
    err(`${configLoadMessage(configPath ?? "factory.yaml", error)}\n`);
    return EX_NO_CONFIG;
  }
  for (const message of [...customExpertWarnings(config), ...configFileWarnings(findConfig(undefined, env, { cwdOnly: true, cwd }))]) err(`warning: ${message}\n`);
  out(explain(config, { ...options, release: cli.tag ?? releaseLabel(), cli: true, pinned, configPath }));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
