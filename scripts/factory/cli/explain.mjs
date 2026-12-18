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
 * its value), no factory.yaml here, a custom expert's instructions file that is missing, or an unreadable or invalid configuration.
 */
import { existsSync, readFileSync } from "node:fs";
import { env } from "node:process";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { configFileWarnings, configLoadMessage, customExpertWarnings, findConfig, loadConfig, missingInstructionFiles, NOTHING_TO_RUN, NoConfigError } from "../config.mjs";
import { MODULE_NAMES, legacyScopeWarnings, rolesEnabledByOverrides } from "../modules.mjs";
import { BUILTIN_EXPERTS } from "../release-defaults.mjs";
import { GITHUB_WORKFLOW_PATH, MODULE_WORKFLOWS } from "../sync/generate.mjs";
import { readExisting } from "../sync/cli.mjs";
import { didYouMean } from "./flags.mjs";
import { describeRelease } from "../sync/release.mjs";
import { REQUIRED_CHECKS } from "../automerge-eligibility.ts";
import { DIGEST_LABEL, EXPLORED_LABEL } from "../../daily-review/labels.mjs";

const EX_USAGE = 2;
const EX_NO_CONFIG = 2;
const READY_LABEL = "ready-for-agent";
const NOT_RUN = "(validated, not executed yet)";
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

/** Paths of a legacy file that the release, not the file, decides. */
const LEGACY_RELEASE_PATHS = new Set([
  "modules.dailyReview.schedule",
  "modules.dailyReview.timezone",
  "modules.dailyReview.publish",
]);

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

function intakeWording(intake) {
  const base = `issues labelled ${READY_LABEL}`;
  if (intake === "handle") {
    return `${base}; Mordecai assesses new issues and offers them itself, and only genuine owner choices escalate, as a question`;
  }
  if (intake === "advise") {
    return `${base}; Mordecai assesses new issues and comments, and the label is applied only after the owner agrees`;
  }
  return `${base}; a maintainer applies the label, Mordecai never offers issues itself`;
}

const DIGEST_WORDING = `one digest issue per day titled "Mordecai daily review YYYY-MM-DD", labelled ${DIGEST_LABEL}, never queued for delivery`;

function publishWording(publish) {
  if (publish === "preview") return "a job summary only; nothing is posted";
  if (publish === "issue") {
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

// ---- data model ----

function sourceOf(config, path, legacy) {
  // The file spells requiredChecks as checks.required.
  const recorded = config.sources?.[path.replace(/\.requiredChecks$/, ".checks.required")];
  if (recorded === "env") return "env";
  if (legacy) return LEGACY_RELEASE_PATHS.has(path) ? "default" : "file";
  if (recorded) return recorded;
  const limit = /^modules\.delivery\.limits\.(.+)$/.exec(path);
  if (limit && config.sources?.[`overrides.limits.${limit[1]}`]) return config.sources[`overrides.limits.${limit[1]}`];
  return "default";
}

function modelOf(config, legacy) {
  const chain = config.runtime?.modelChain ?? [];
  const path = "overrides.runtime.modelChain";
  const source = legacy ? (config.sources?.[path] === "env" ? "env" : "file") : (config.sources?.[path] ?? "default");
  return { model: chain[0] ?? null, source: sourceLabel(source, path) };
}

function identityOf(config, { appId, appSlug, forge }, legacy) {
  const login = config.identities?.[config.identity]?.login;
  const fromEnv = config.sources?.["identities.master.login"] === "env";
  let slug = null;
  if (appSlug) slug = String(appSlug).replace(/\[bot\]$/, "");
  else if (legacy || fromEnv) slug = login ? login.replace(/\[bot\]$/, "") : null;
  return {
    login: slug ? `${slug}[bot]` : null,
    text: slug
      ? `${slug}[bot]`
      : legacy || forge === "gitlab"
        ? `not set yet (mordecai init configures it; until then ${login ?? "mordecai-factory[bot]"})`
        // A version 1 file has no identity key: the login is the GitHub variable FACTORY_APP_SLUG, or the release default (GitLab has no App).
        : `not set (set FACTORY_APP_SLUG: gh variable set FACTORY_APP_SLUG --body <slug>; mordecai init sets it on a new install; until then ${login ?? "mordecai-factory[bot]"})`,
    appId: appId ? String(appId) : null,
  };
}

function expertsOf(config) {
  const custom = config.customExperts ?? {};
  const tools = config.tools ?? {};
  const describeTool = (name) => {
    const tool = tools[name];
    return {
      name,
      type: tool?.type ?? "mcp",
      host: tool?.url ? hostOf(tool.url) : null,
      secret: tool?.tokenFrom ?? null,
    };
  };
  const names = config.modules.dailyReview.experts;
  const experts = names.map((name) => {
    const entry = custom[name];
    return entry
      ? {
          name, source: "custom", listed: true, instructions: entry.instructions, tools: entry.tools.map(describeTool),
          ...(BUILTIN_EXPERTS.includes(name) ? { overridesBuiltin: true } : {}),
        }
      : { name, source: "builtin", listed: true, instructions: null, tools: [] };
  });
  // A custom expert the file defines but dailyReview.experts does not name is still declared (and validated): say so.
  for (const [name, entry] of Object.entries(custom)) {
    if (names.includes(name)) continue;
    experts.push({
      name, source: "custom", listed: false, instructions: entry.instructions, tools: entry.tools.map(describeTool),
      ...(BUILTIN_EXPERTS.includes(name) ? { overridesBuiltin: true } : {}),
    });
  }
  const used = new Set(experts.flatMap((expert) => expert.tools.map((tool) => tool.name)));
  return { experts, tools: [...used].map(describeTool) };
}

/** The listed experts that run: a built-in, or a custom one named like a built-in (the built-in still runs). */
const runsOf = (experts) => experts.filter((expert) => expert.listed && (expert.source === "builtin" || expert.overridesBuiltin));

function moduleData(name, config, ctx, legacy) {
  const view = config.modules[name];
  const common = { enabled: view.enabled === true, ...(view.impliedBy ? { impliedBy: view.impliedBy } : {}) };
  if (!common.enabled) {
    const example = name === "operations" ? "operations: { url: https://example.com/health }" : `${name}: {}`;
    const add = `add \`${example}\` under modules`;
    return { ...common, howToEnable: ctx.legacy ? `switch to version: 1 first (mordecai sync --migrate), then ${add}` : add };
  }
  const forge = ctx.forge === "gitlab" ? "gitlab" : "github";
  const request = forge === "gitlab" ? "merge requests" : "pull requests";
  const identity = ctx.identity;
  const model = ctx.model;
  const schedules = schedulesOf(name, view, forge);
  const scheduleText = list(schedules.map((entry) => entry.text));
  if (name === "pullRequestReview") {
    return {
      ...common,
      runsOn: `${request} opened, updated, reopened or marked ready, from branches in this repository (forks are skipped)${
        schedules.length ? `; also ${scheduleText}, to catch missed events` : ""
      }`,
      backgroundPasses: backgroundPasses(name, forge),
      schedules: schedules.map(({ cron, timezone }) => ({ cron, timezone })),
      identity,
      model,
      skills: [...view.skills],
      publishes: forge === "gitlab"
        ? 'one review comment and a "Factory Review" status per head'
        : 'one review comment and a "Factory Review" check per head',
      merges: "never. Merges stay with maintainers.",
    };
  }
  if (name === "dailyReview") {
    const { experts, tools } = expertsOf(config);
    return {
      ...common,
      runsOn: `${scheduleText}, or on demand${runsOf(experts).length === 0 ? `; ${NOTHING_TO_RUN}` : ""}`,
      schedules: schedules.map(({ cron, timezone }) => ({ cron, timezone })),
      schedule: view.schedule,
      timezone: view.timezone,
      backgroundPasses: backgroundPasses(name, forge),
      identity,
      model,
      experts,
      tools,
      publish: view.publish,
      publishes: publishWording(view.publish),
    };
  }
  if (name === "delivery") {
    const twoWay = view.merge === "twoWayDoors";
    const checks = [...new Set([...REQUIRED_CHECKS, ...view.requiredChecks])];
    return {
      ...common,
      runsOn: intakeWording(view.intake),
      backgroundPasses: backgroundPasses(name, forge),
      schedules: schedules.map(({ cron, timezone }) => ({ cron, timezone })),
      intake: view.intake,
      identity,
      model,
      publishes: "Changes on factory/* branches",
      merge: view.merge,
      merges: twoWay
        ? `two-way-door Changes that pass review and required checks: ${list(checks)}; one-way doors wait for the owner`
        : "never. Merges stay with maintainers.",
      requiredChecks: twoWay ? checks : [...view.requiredChecks],
      conflicts: view.conflicts,
      limits: { ...view.limits },
    };
  }
  return {
    ...common,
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

function resolvedValues(name, config, legacy) {
  return leaves(config.modules[name], `modules.${name}`).map(([path, value]) => ({
    path,
    value,
    source: sourceLabel(sourceOf(config, path, legacy), path),
  }));
}

function buildReport(config, options) {
  const legacy = !config.version;
  const ctx = {
    legacy,
    forge: options.forge,
    identity: identityOf(config, options, legacy),
    model: modelOf(config, legacy),
  };
  const modules = {};
  for (const name of MODULE_NAMES) {
    modules[name] = moduleData(name, config, ctx, legacy);
  }
  const byOverrides = Object.fromEntries(rolesEnabledByOverrides(config).map((role) => [role, { ...config.roles[role].permissions }]));
  return {
    release: options.release ?? "unknown",
    configVersion: legacy ? null : config.version,
    legacy,
    ...(Object.keys(byOverrides).length > 0 ? { rolesEnabledByOverrides: byOverrides } : {}),
    header: header(options.release ?? "unknown", legacy, options.cli === true),
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.pinned ? { pinned: { sha: options.pinned.sha, tag: options.pinned.tag ?? null } } : {}),
    modules,
  };
}

/** `cli`: the release is the checkout running this command, not the one a repository pins. */
function header(release, legacy, cli = false) {
  return `Mordecai ${cli ? "CLI " : ""}${release} · ${legacy ? "legacy factory.yaml (no version key)" : "factory.yaml v1"}`;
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

function renderModule(name, data) {
  const head = name.padEnd(19);
  if (!data.enabled) return [`${head}disabled (${data.howToEnable})`];
  const lines = [`${head}enabled${data.impliedBy ? ` (required by ${data.impliedBy})` : ""}`];
  lines.push(...row("Runs on", data.runsOn));
  // One line per background pass, so the cron and the job it wakes are never lost in a sentence.
  data.backgroundPasses?.forEach(({ cron, job, purpose }, index) => {
    lines.push(`  ${(index === 0 ? "Background" : "").padEnd(LABEL_WIDTH)}${cron}  ${job} (${purpose})`);
  });
  const id = data.identity;
  lines.push(...row("Identity", id.appId ? `${id.text} (GitHub App ${id.appId})` : id.text));
  if (data.model) {
    lines.push(...row("Model", data.model.model ? `${data.model.model} (${data.model.source})` : "none configured"));
  }
  if (data.skills?.length) lines.push(...row("Skills", list(data.skills)));
  if (data.experts) {
    // A custom expert is validated, not executed (config.experts.lenses leaves it out): it is listed below as such, never as running.
    const runs = runsOf(data.experts);
    lines.push(...row("Experts", runs.length > 0 ? list(runs.map((expert) => expert.name)) : "none run yet (every listed expert is custom)"));
    for (const expert of data.experts.filter((entry) => entry.source === "custom")) {
      const tools = expert.tools.length ? `; tools: ${list(expert.tools.map((tool) => tool.name))}` : "";
      if (!expert.listed) {
        lines.push(...row("", `${expert.name}: custom, instructions ${expert.instructions}${tools}; not in dailyReview.experts ${NOT_RUN}`));
      } else if (expert.overridesBuiltin) {
        lines.push(...row("", `${expert.name}: custom override of the built-in (not executed yet; the built-in runs)`));
      } else {
        lines.push(...row("", `${expert.name}: custom, instructions ${expert.instructions}${tools} ${NOT_RUN}`));
      }
    }
    for (const tool of data.tools) {
      lines.push(...row("Tool", `${tool.name}: ${tool.type}, host ${tool.host ?? "unknown"}, token from secret ${tool.secret ?? "unknown"} ${NOT_RUN}`));
    }
    if (data.tools.length > 0 || data.experts.some((expert) => expert.source === "custom")) {
      lines.push(...row("Note", "Custom experts and tools are validated but not run in this release."));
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
  return lines;
}

/**
 * The value as the table shows it. dailyReview.experts is the list that runs: a custom expert is validated, never
 * executed, so a name that is only custom carries `(custom, not run)` (a custom file named like a built-in leaves the built-in running).
 */
function tableValue(entry, config) {
  if (entry.path !== "modules.dailyReview.experts" || !Array.isArray(entry.value)) return valueText(entry.value);
  const custom = config.customExperts ?? {};
  return entry.value.map((expert) => (Object.hasOwn(custom, expert) && !BUILTIN_EXPERTS.includes(expert) ? `${expert} (custom, not run)` : expert)).join(", ") || "none";
}

function renderTable(name, rows, config) {
  const texts = rows.map((entry) => tableValue(entry, config));
  const width = Math.max(...rows.map((entry) => entry.path.length), 4);
  const valueWidth = Math.max(...texts.map((text) => text.length), 5);
  const line = (a, b, c) => `  ${a.padEnd(width)}  ${b.padEnd(valueWidth)}  ${c}`.trimEnd();
  return [
    "",
    `Resolved values for ${name}`,
    line("Path", "Value", "Source"),
    ...rows.map((entry, index) => line(entry.path, texts[index], entry.source)),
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
  const legacy = report.legacy;
  const selected = options.module;
  if (options.json) {
    if (selected) {
      report.resolved = { [selected]: resolvedValues(selected, config, legacy) };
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
  // A role no enabled module derives, kept by overrides.roles: workflows that gate on the role still run.
  const byOverrides = Object.entries(report.rolesEnabledByOverrides ?? {});
  if (byOverrides.length > 0) {
    lines.push("", "Roles");
    for (const [role, permissions] of byOverrides) {
      lines.push(...row(role, `enabled by overrides (${list(Object.entries(permissions).map(([scope, level]) => `${scope}:${level}`))})`));
    }
  }
  if (selected) lines.push(...renderTable(selected, resolvedValues(selected, config, legacy), config));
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

/** @param {string[]} argv @returns {Promise<number>} exit code */
export async function main(argv = []) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n${usage()}`);
    return EX_USAGE;
  }
  const options = parsed.options;
  if (options.help) {
    process.stdout.write(usage());
    return 0;
  }
  if (options.module !== undefined && !MODULE_NAMES.includes(options.module)) {
    process.stderr.write(`Unknown module "${options.module}". Modules: ${MODULE_NAMES.join(", ")}\n`);
    return EX_USAGE;
  }
  if (options.forge !== undefined && !["github", "gitlab"].includes(options.forge)) {
    process.stderr.write(`Unknown forge "${options.forge}". Forges: github, gitlab\n`);
    return EX_USAGE;
  }
  const cwd = process.cwd();
  let config;
  let configPath;
  try {
    const found = findConfig(undefined, env, { cwdOnly: true, cwd });
    configPath = displayPath(found, cwd);
    config = loadConfig(found, env);
  } catch (error) {
    if (error instanceof NoConfigError) {
      process.stderr.write(`${error.message}\n`);
      return EX_NO_CONFIG;
    }
    process.stderr.write(`${configLoadMessage(configPath ?? "factory.yaml", error)}\n`);
    return EX_NO_CONFIG;
  }
  const missing = missingInstructionFiles(config, cwd);
  if (missing.length > 0) {
    process.stderr.write(`${missing.join("\n")}\n`);
    return EX_NO_CONFIG;
  }
  for (const message of [...customExpertWarnings(config), ...legacyScopeWarnings(config), ...configFileWarnings(findConfig(undefined, env, { cwdOnly: true, cwd }))]) process.stderr.write(`warning: ${message}\n`);
  process.stdout.write(explain(config, { ...options, release: releaseLabel(), cli: true, pinned: pinnedRelease(cwd), configPath }));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
