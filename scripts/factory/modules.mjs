/**
 * Configuration v1: the one shape of factory.yaml.
 *
 * A file with `version: 1` names the capabilities a repository wants
 * (`modules`) and the few settings that apply to all of them (`model`,
 * `budget`, `labels`, `runtime`, `forge`, `inbox`, `trust`). This file turns it
 * into the internal view the roughly twenty consuming scripts read (identity,
 * identities, roles, autonomy, limits, experts, runtime, workspace, operations,
 * owner), using this release's defaults, so none of them parse the file
 * themselves.
 *
 * One code path both validates and normalizes. validateConfigV1 reports every
 * problem at once (each names its key path); normalizeConfig throws them as one
 * ConfigV1Error. Dependency-free by design: factory jobs run with no install.
 *
 * Some keys validate before the runtime that acts on them exists. NOT_YET_ACTIVE
 * names them and the issue that builds each; `mordecai explain` prints that.
 */
import { parseModelChain } from "./model-chain.mjs";
import { pathGlobProblem } from "./path-globs.mjs";
import { BUILTIN_EXPERTS, RELEASE_DEFAULTS, ROLE_NAMES } from "./release-defaults.mjs";

export const MODULE_NAMES = ["review", "botPullRequests", "scheduledReview", "triage", "delivery", "merge", "operations"];

/** Every key v1 accepts, per section. The JSON Schema in factory-kit mirrors this table (a test compares them). */
export const V1_KEYS = Object.freeze({
  top: ["version", "owner", "model", "budget", "labels", "runtime", "forge", "inbox", "trust", "modules", "overrides"],
  model: ["endpoint", "tokenFrom"],
  budget: ["monthlyUsd", "until", "onExceed"],
  labels: ["finding", "digest", "ready", "blocked"],
  runtime: ["repository"],
  forge: ["gitlab"],
  gitlab: ["host", "componentPath"],
  inbox: ["mention"],
  trust: ["autoPromote"],
  modules: MODULE_NAMES,
  review: ["publish", "comment", "check", "include", "exclude", "skip", "trigger", "catchUp", "minSeverity", "maxFindings", "language", "limits", "experts"],
  skip: ["drafts", "authors", "labels"],
  reviewLimits: ["reviewsPerDay", "maxDiffLines"],
  botPullRequests: ["authors", "action"],
  scheduledReview: ["schedule", "timezone", "experts", "publish", "sink", "limits", "pauseWhenNoiseAbove"],
  sink: ["webhook"],
  scheduledLimits: ["maxFindings"],
  triage: ["mode"],
  delivery: ["pilot", "repair", "conflicts", "checks", "limits", "generatedPaths", "oneWayPaths", "reportFactoryDefects"],
  checks: ["required"],
  limits: ["concurrentChanges", "concurrentReviews", "attemptsPerTask", "issuesPerDay", "riskLabels"],
  merge: ["scope"],
  operations: ["url", "apps", "recovery"],
  overrides: ["roles", "limits", "runtime", "legacyLogins"],
  role: ["permissions"],
  overridesRuntime: ["opencode", "browser", "modelChain", "compaction"],
  compaction: ["keepTokens", "buffer"],
});

export const ENUMS = Object.freeze({
  reviewPublish: ["summary", "comment"],
  reviewComment: ["update", "new", "none"],
  severity: ["critical", "high", "medium", "low", "info"],
  botAction: ["review", "label", "merge-when-green"],
  scheduledPublish: ["summary", "digest", "issues", "webhook"],
  triageMode: ["advise", "handle"],
  conflicts: ["manual", "resolve"],
  mergeScope: ["bots", "twoWayDoors"],
  recovery: ["report", "restart-once"],
  budgetUntil: ["quota", "monthly"],
  onExceed: ["pause"],
});

/**
 * Keys that validate before the runtime that acts on them exists, by the issue that builds it
 * (null: no issue is assigned yet). A path matches itself and everything under it. `explain` says
 * "accepted, not yet active (#NNN)" next to each.
 */
export const NOT_YET_ACTIVE = Object.freeze([
  ["model", 146],
  ["budget", 146],
  ["labels", 151],
  ["forge.gitlab", 153],
  ["inbox", 158],
  ["trust", 156],
  ["modules.review.publish", 144],
  ...["comment", "check", "include", "exclude", "skip", "trigger", "catchUp", "minSeverity", "maxFindings", "language", "limits"]
    .map((key) => [`modules.review.${key}`, 143]),
  ["modules.review.experts", 159],
  ["modules.botPullRequests", 152],
  ["modules.scheduledReview.limits", 150],
  ["modules.scheduledReview.pauseWhenNoiseAbove", 150],
  ["modules.scheduledReview.sink", 151],
  ["modules.triage", 155],
  ["modules.delivery.pilot", null],
  ["modules.delivery.repair", null],
]);

/**
 * The issue that builds the runtime for `path`, `null` when none is assigned yet, `undefined` when the key is active.
 * `value` matters for three keys whose other values do run: a built-in scheduled-review expert, a digest, and the
 * two-way-door merge scope.
 */
export function notYetActive(path, value) {
  if (path === "modules.scheduledReview.publish") return value === "webhook" ? 151 : undefined;
  if (path === "modules.scheduledReview.experts") {
    return Array.isArray(value) && value.some((name) => !BUILTIN_EXPERTS.includes(name)) ? 159 : undefined;
  }
  if (path === "modules.merge.scope") return value === "bots" ? 152 : undefined;
  const hit = NOT_YET_ACTIVE.find(([key]) => path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`));
  return hit ? hit[1] : undefined;
}

const NO_RUNTIME = "is not supported in this release: nothing reads it, so setting it would promise something that does not happen (#157)";

/** Top-level keys of the old shape of the file: what replaces each. No key is read under its old name. */
const REMOVED_TOP = {
  identity: "the App identity comes from FACTORY_APP_SLUG",
  identities: "the App identity comes from FACTORY_APP_SLUG",
  roles: "role permissions derive from the enabled modules; use overrides.roles to lower one",
  autonomy: "use modules.triage, modules.merge and modules.delivery.conflicts",
  limits: "use modules.delivery.limits or overrides.limits",
  workspace: "use modules.delivery.generatedPaths",
  delivery: "use modules.delivery",
  operations: "use modules.operations",
  feedback: "there is no replacement",
  tools: NO_RUNTIME,
  skills: NO_RUNTIME,
  experts: "custom experts are Markdown files at .mordecai/experts/<name>.md that you name in modules.review.experts or modules.scheduledReview.experts (accepted, not yet active, #159); tools and skills are not supported (#157)",
};

const REMOVED_KEYS = {
  modules: {
    pullRequestReview: "renamed to review; the old name is not accepted",
    dailyReview: "renamed to scheduledReview; the old name is not accepted",
  },
  "modules.review": { skills: NO_RUNTIME },
  "modules.delivery": {
    intake: "moved to modules.triage.mode (a repository without triage has no modules.triage)",
    merge: "moved to modules.merge.scope (a repository that never merges has no modules.merge)",
  },
  runtime: Object.fromEntries(["opencode", "browser", "modelChain", "compaction"].map((key) => [key, `moved to overrides.runtime.${key}`])),
};

const REMOVED_ROLE = { model: `${NO_RUNTIME}; the model chain is overrides.runtime.modelChain` };

const LEVEL_RANK = { read: 1, write: 2 };

/**
 * The scopes an override may carry: an allowlist, not a blocklist. A scope not listed
 * here (organization_administration, members, dependabot_secrets, codespaces_secrets, environments, repository_hooks,
 * administration, workflows, secrets...) is refused, so a scope GitHub adds later is never granted by default.
 */
export const GRANTABLE_SCOPES = Object.freeze(["contents", "pull_requests", "issues", "checks", "actions", "discussions", "statuses"]);

/** The message for a scope outside the allowlist. */
export const notGrantable = (scope) => `${scope} cannot be granted from factory.yaml (grantable scopes: ${GRANTABLE_SCOPES.join(", ")})`;

const RESERVED_SECRET_PREFIXES = ["FACTORY_", "GITHUB_"];

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const join = (path, key) => (path ? `${path}.${key}` : key);
const clone = (value) => structuredClone(value);

export function isV1(raw) {
  return isMap(raw) && raw.version === 1;
}

export class ConfigV1Error extends Error {
  constructor(issues) {
    super(issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join("\n"));
    this.name = "ConfigV1Error";
    this.issues = issues;
  }
}

class Issues {
  list = [];
  add(path, message) {
    this.list.push({ path, message });
  }
}

/** Edit distance, for "did you mean" on unknown keys. */
function distance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = row;
  }
  return previous[b.length];
}

/** ` did you mean "x"?` when an allowed key is within edit distance 2 of `key`. */
function didYouMean(key, allowed) {
  let best;
  for (const candidate of allowed) {
    const d = distance(key, candidate);
    if (d <= 2 && (best === undefined || d < best.d)) best = { d, candidate };
  }
  return best ? `; did you mean "${best.candidate}"?` : "";
}

const EMPTY = "has no value; write {} for the release defaults (or remove the key)";

/** A map-valued key. `null` (a key with nothing after it) is an error that says to write `{}`. */
function mapAt(value, path, issues, allowed, emptyMessage = EMPTY) {
  if (value === null || value === undefined) {
    issues.add(path, emptyMessage);
    return undefined;
  }
  if (!isMap(value)) {
    issues.add(path, "expected a map (write {} for an empty one)");
    return undefined;
  }
  if (allowed) {
    const removed = REMOVED_KEYS[path] ?? {};
    for (const key of Object.keys(value)) {
      if (allowed.includes(key)) continue;
      issues.add(join(path, key), Object.hasOwn(removed, key)
        ? `${removed[key]}`
        : `unknown key (allowed: ${allowed.join(", ")})${didYouMean(key, allowed)}`);
    }
  }
  return value;
}

/** An optional nested map: absent is fine, `null` is an error. */
function optionalMap(parent, key, path, issues, allowed) {
  if (!parent || !Object.hasOwn(parent, key)) return {};
  return mapAt(parent[key], join(path, key), issues, allowed) ?? {};
}

// ---- value checks: (value, path, issues) => value | undefined ----

const oneOf = (values) => (value, path, issues) => {
  if (typeof value === "string" && values.includes(value)) return value;
  issues.add(path, `expected one of ${values.join(", ")}`);
  return undefined;
};

const integer = (min) => (value, path, issues) => {
  if (Number.isInteger(value) && value >= min) return value;
  issues.add(path, `expected an integer >= ${min}`);
  return undefined;
};

function repoPath({ extension } = {}) {
  return (value, path, issues) => {
    const bad = (why) => {
      issues.add(path, `${why} (expected a repository-relative path)`);
      return undefined;
    };
    if (typeof value !== "string" || value.trim() === "") return bad("expected a non-empty string");
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\\]/.test(value)) return bad("contains a control or backslash character");
    if (value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.startsWith("~")) return bad("must not be absolute");
    if (value.split("/").includes("..")) return bad("must not contain '..'");
    if (extension && !value.endsWith(extension)) return bad(`must end with ${extension}`);
    return value;
  };
}

function listOf(item, { min = 0 } = {}) {
  return (value, path, issues) => {
    if (!Array.isArray(value)) {
      issues.add(path, "expected a list");
      return undefined;
    }
    const out = [];
    value.forEach((entry, index) => {
      const checked = item(entry, `${path}[${index}]`, issues);
      if (checked !== undefined) out.push(checked);
    });
    if (new Set(out).size !== out.length) issues.add(path, "must not contain duplicates");
    if (value.length < min) issues.add(path, `expected at least ${min} entr${min === 1 ? "y" : "ies"}`);
    return out;
  };
}

/** A repository path glob for `modules.delivery.oneWayPaths`: a repository-relative path, `*`, `**`, `?` and a trailing `/` allowed. */
const pathGlob = (value, path, issues) => {
  const problem = pathGlobProblem(value);
  if (problem) {
    issues.add(path, `${problem} (expected a repository-relative path glob)`);
    return undefined;
  }
  return value;
};

/** A bot login an earlier installation acted as. */
const botLogin = (value, path, issues) => {
  if (typeof value === "string" && /^[\w-]+\[bot\]$/.test(value)) return value;
  issues.add(path, "expected a bot login such as old-factory[bot]");
  return undefined;
};

const nonEmptyLine = (what, { max = 200, forbid } = {}) => (value, path, issues) => {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== "string" || value.trim() === "" || value.length > max || /[\u0000-\u001f]/.test(value) || (forbid && forbid.test(value))) {
    issues.add(path, `expected ${what}`);
    return undefined;
  }
  return value;
};

const FIELD_SPECS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
const FIELD_NAMES = [
  null, null, null,
  Object.fromEntries(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].map((n, i) => [n, i + 1])),
  Object.fromEntries(["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"].map((n, i) => [n, i])),
];

/** @returns {string|null} a problem description, or null when the 5-field cron is acceptable. */
export function cronProblem(text) {
  if (typeof text !== "string") return "expected a string";
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 5) return `expected 5 fields (minute hour day-of-month month day-of-week), got ${text.trim() === "" ? 0 : fields.length}`;
  for (let index = 0; index < 5; index++) {
    const [min, max] = FIELD_SPECS[index];
    const toNumber = (token) => {
      if (/^\d+$/.test(token)) return Number.parseInt(token, 10);
      return FIELD_NAMES[index]?.[token.toUpperCase()];
    };
    for (const part of fields[index].split(",")) {
      const match = /^(\*|[A-Za-z0-9]+(?:-[A-Za-z0-9]+)?)(?:\/(\d+))?$/.exec(part);
      if (!match) return `field ${index + 1} ("${fields[index]}") is not valid cron syntax`;
      if (match[2] !== undefined && Number.parseInt(match[2], 10) < 1) return `field ${index + 1} has a step below 1`;
      if (match[1] === "*") continue;
      const bounds = match[1].split("-").map(toNumber);
      if (bounds.some((n) => n === undefined || n < min || n > max)) return `field ${index + 1} ("${part}") is outside ${min}-${max}`;
      if (bounds.length === 2 && bounds[0] > bounds[1]) return `field ${index + 1} ("${part}") is a descending range`;
    }
  }
  return null;
}

const cron = (value, path, issues) => {
  const problem = cronProblem(value);
  if (problem) {
    issues.add(path, `invalid cron schedule: ${problem}`);
    return undefined;
  }
  return value.trim().split(/\s+/).join(" ");
};

const timezone = (value, path, issues) => {
  let ok = typeof value === "string" && /^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(value);
  if (ok) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    issues.add(path, "expected an IANA time zone name such as UTC or Europe/Lisbon");
    return undefined;
  }
  return value;
};

const httpsUrl = (value, path, issues) => {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return value;
  } catch { /* fall through */ }
  issues.add(path, "expected an https URL without credentials, query string or fragment");
  return undefined;
};

const LIMIT_CHECKS = {
  concurrentChanges: integer(1),
  concurrentReviews: integer(1),
  attemptsPerTask: integer(1),
  issuesPerDay: integer(0),
  riskLabels: listOf(nonEmptyLine("a label without commas", { max: 50, forbid: /,/ })),
};

/** A key with a default: absent -> default (source "default"); present -> checked value (source "file"). */
function field(map, key, path, issues, sources, fallback, check) {
  const at = join(path, key);
  if (map && Object.hasOwn(map, key)) {
    const value = map[key];
    if (value === null) {
      issues.add(at, "has no value");
      return clone(fallback);
    }
    const checked = check(value, at, issues);
    sources[at] = "file";
    return checked === undefined ? clone(fallback) : checked;
  }
  sources[at] = "default";
  return clone(fallback);
}


const bool = (value, path, issues) => {
  if (typeof value === "boolean") return value;
  issues.add(path, "expected true or false");
  return undefined;
};

const positiveNumber = (value, path, issues) => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  issues.add(path, "expected a number greater than 0");
  return undefined;
};

const fraction = (value, path, issues) => {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) return value;
  issues.add(path, "expected a number from 0 to 1");
  return undefined;
};

/** The name of an expert in an `experts` list: a built-in, or a custom expert in .mordecai/experts/<name>.md. Only the shape is checked. */
const expertName = (value, path, issues) => {
  if (typeof value === "string" && /^[a-z][a-z0-9-]+$/.test(value)) return value;
  issues.add(path, "invalid expert name (lowercase letters, digits and hyphens, starting with a letter; a custom expert is the file .mordecai/experts/<name>.md)");
  return undefined;
};

/** The NAME of a secret, never its value. */
const secretName = (value, path, issues) => {
  if (typeof value !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(value)) {
    issues.add(path, "must look like a secret NAME (UPPER_SNAKE_CASE), never a value");
    return undefined;
  }
  if (RESERVED_SECRET_PREFIXES.some((prefix) => value.startsWith(prefix))) {
    issues.add(path, `must not name a ${RESERVED_SECRET_PREFIXES.join(" or ")} secret`);
    return undefined;
  }
  return value;
};

const dotSegment = (value) => value.split("/").some((part) => part === "." || part === "..");

const repositoryName = (value, path, issues) => {
  if (typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) && !dotSegment(value)) return value;
  issues.add(path, "expected owner/name");
  return undefined;
};

const gitlabHost = (value, path, issues) => {
  if (typeof value === "string" && /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d{1,5})?$/.test(value)) return value;
  issues.add(path, "expected a host name such as gitlab.example.com (no scheme, path or credentials)");
  return undefined;
};

const gitlabProjectPath = (value, path, issues) => {
  if (typeof value === "string" && /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(value) && !dotSegment(value)) return value;
  issues.add(path, "expected a group/project path such as platform/mordecai");
  return undefined;
};

/** A user, or an organization/team, to @-mention. */
const mention = (value, path, issues) => {
  if (typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99})?$/.test(value)) return value;
  issues.add(path, "expected a GitHub login (name) or team (org/team), without @");
  return undefined;
};

/** An author a review skips or a dependency bot lane covers: a login, with `[bot]` for an App. */
const authorLogin = (value, path, issues) => {
  if (typeof value === "string" && /^[A-Za-z0-9][\w.-]{0,38}(\[bot\])?$/.test(value)) return value;
  issues.add(path, "expected an author login such as maintainer or renovate[bot]");
  return undefined;
};

const labelName = nonEmptyLine("a label name without commas (a GitLab scoped label such as type::bug is fine)", { max: 255, forbid: /,/ });

const language = (value, path, issues) => {
  if (typeof value === "string" && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value)) return value;
  issues.add(path, "expected a language tag such as en or pt-PT");
  return undefined;
};

const reviewTrigger = (value, path, issues) => {
  if (typeof value === "string" && (["opened", "ready_for_review", "push", "manual"].includes(value) || /^label:[^\s,]{1,100}$/.test(value))) return value;
  issues.add(path, "expected opened, ready_for_review, push, manual or label:<name>");
  return undefined;
};

const catchUp = (value, path, issues) => {
  if (value === "off" || value === "hourly") return value;
  if (typeof value === "string" && cronProblem(value) === null) return value.trim().split(/\s+/).join(" ");
  issues.add(path, `expected off, hourly or a five-field cron${typeof value === "string" && value !== "" ? ` (${cronProblem(value) ?? "not a cron"})` : ""}`);
  return undefined;
};


// ---- permissions per module ----

const full = (defaults, role) => ({ ...defaults.roles[role].permissions });

const raise = (permissions, scope, level) => {
  if (!permissions[scope] || LEVEL_RANK[level] > LEVEL_RANK[permissions[scope]]) permissions[scope] = level;
};

/**
 * What each role may do, given the enabled modules. A role of a module that is
 * absent gets `{}`: it keeps its entry (resolveRole and the bot-login lists
 * still see it) but holds no permission.
 *
 * `delivery` also grants the reviewer: the delivery gate is the signed
 * review, and `checks: write` is a reviewer permission. `triage` holds the
 * orchestrator's `issues: write` and nothing else; a scheduled review that only
 * writes the job summary holds `issues: read`.
 */
/** @returns {Record<string, Record<string, string>>} role -> scope -> level, for all nine roles */
export function modulePermissions(modules, defaults = RELEASE_DEFAULTS) {
  const out = Object.fromEntries(ROLE_NAMES.map((role) => [role, {}]));
  if (modules.review?.enabled || modules.delivery?.enabled) out.reviewer = full(defaults, "reviewer");
  if (modules.scheduledReview?.enabled) {
    // `summary` writes nothing to GitHub: it publishes a job summary and an artifact. So does `webhook` until it has a runtime (#151).
    const writes = ["digest", "issues"].includes(modules.scheduledReview.publish);
    for (const [scope, level] of Object.entries(writes ? full(defaults, "orchestrator") : { issues: "read" })) raise(out.orchestrator, scope, level);
  }
  if (modules.triage?.enabled) for (const [scope, level] of Object.entries(full(defaults, "orchestrator"))) raise(out.orchestrator, scope, level);
  if (modules.delivery?.enabled) {
    for (const role of ["implementer", "repairer", "integrator", "janitor", "sweeper"]) out[role] = full(defaults, role);
  }
  // `scope: bots` has no runtime yet (#152): it asks for no merge authority until it does.
  if (modules.merge?.enabled && modules.merge.scope === "twoWayDoors") out.merger = full(defaults, "merger");
  if (modules.operations?.enabled) out.operator = full(defaults, "operator");
  return out;
}

/**
 * Roles that hold permissions only because `overrides.roles.<role>.permissions` grants them: no enabled module
 * derives them. `explain` marks them `enabled by overrides`.
 * @returns {string[]}
 */
export function rolesEnabledByOverrides(config, defaults = RELEASE_DEFAULTS) {
  if (!config?.modules) return [];
  const derived = modulePermissions(config.modules, defaults);
  return ROLE_NAMES.filter((role) => Object.keys(derived[role]).length === 0 && Object.keys(config.roles?.[role]?.permissions ?? {}).length > 0);
}

/** The union of what the enabled modules need from the GitHub App: the least App permissions to request. */
/** @returns {Record<string, string>} scope -> level */
export function appPermissions(modules, defaults = RELEASE_DEFAULTS) {
  /** @type {Record<string, string>} */
  const union = {};
  for (const permissions of Object.values(modulePermissions(modules, defaults))) {
    for (const [scope, level] of Object.entries(permissions)) raise(union, scope, level);
  }
  return union;
}

// ---- compile: validate and normalize in one pass ----

/** `identities` with the default identity's legacyLogins set (only when there are any). */
function withLegacyLogins(identities, identity, logins) {
  if (logins.length > 0 && isMap(identities[identity])) identities[identity].legacyLogins = [...logins];
  return identities;
}

function compile(raw, defaults) {
  const issues = new Issues();
  const sources = {};
  const top = raw;
  const base = defaults.modules;

  for (const key of Object.keys(top)) {
    if (V1_KEYS.top.includes(key)) continue;
    const hint = REMOVED_TOP[key];
    issues.add(key, hint ? `not a key in version 1 (${hint})` : `unknown key (allowed: ${V1_KEYS.top.join(", ")})${didYouMean(key, V1_KEYS.top)}`);
  }

  let owner;
  if (Object.hasOwn(top, "owner")) {
    if (typeof top.owner === "string" && /^[a-z\d][a-z\d-]{0,38}$/i.test(top.owner)) {
      owner = top.owner;
      sources.owner = "file";
    } else issues.add("owner", "expected a GitHub login");
  }

  // Settings that apply to every module. A key that is absent is not set: there is no default endpoint, budget or label map.
  const settings = {};

  if (Object.hasOwn(top, "model")) {
    const map = mapAt(top.model, "model", issues, V1_KEYS.model, "has no value; write endpoint and tokenFrom (or remove the key)");
    if (map) {
      for (const key of V1_KEYS.model) if (!Object.hasOwn(map, key)) issues.add(join("model", key), "required");
      settings.model = {
        endpoint: Object.hasOwn(map, "endpoint") ? field(map, "endpoint", "model", issues, sources, "", httpsUrl) : "",
        tokenFrom: Object.hasOwn(map, "tokenFrom") ? field(map, "tokenFrom", "model", issues, sources, "", secretName) : "",
      };
    }
  }

  if (Object.hasOwn(top, "budget")) {
    const map = mapAt(top.budget, "budget", issues, V1_KEYS.budget, "has no value; write monthlyUsd (or remove the key)");
    if (map) {
      if (!Object.hasOwn(map, "monthlyUsd")) issues.add("budget.monthlyUsd", "required (US dollars per month, greater than 0)");
      settings.budget = {
        monthlyUsd: Object.hasOwn(map, "monthlyUsd") ? field(map, "monthlyUsd", "budget", issues, sources, 0, positiveNumber) : 0,
        until: field(map, "until", "budget", issues, sources, "monthly", oneOf(ENUMS.budgetUntil)),
        onExceed: field(map, "onExceed", "budget", issues, sources, "pause", oneOf(ENUMS.onExceed)),
      };
    }
  }

  if (Object.hasOwn(top, "labels")) {
    const map = mapAt(top.labels, "labels", issues, V1_KEYS.labels, "has no value; map a logical label to a name (or remove the key)");
    if (map) {
      settings.labels = {};
      for (const key of Object.keys(map)) {
        if (!V1_KEYS.labels.includes(key)) continue;
        const value = field(map, key, "labels", issues, sources, undefined, labelName);
        if (value !== undefined) settings.labels[key] = value;
      }
    }
  }

  let runtimeRepository;
  if (Object.hasOwn(top, "runtime")) {
    const map = mapAt(top.runtime, "runtime", issues, V1_KEYS.runtime, "has no value; write repository: owner/name (or remove the key)");
    if (map && Object.hasOwn(map, "repository")) runtimeRepository = field(map, "repository", "runtime", issues, sources, undefined, repositoryName);
  }

  if (Object.hasOwn(top, "forge")) {
    const map = mapAt(top.forge, "forge", issues, V1_KEYS.forge, "has no value; write gitlab: { host, componentPath } (or remove the key)");
    if (map && Object.hasOwn(map, "gitlab")) {
      const gitlab = mapAt(map.gitlab, "forge.gitlab", issues, V1_KEYS.gitlab, "has no value; write host and componentPath (or remove the key)");
      if (gitlab) {
        settings.forge = { gitlab: {} };
        for (const [key, check] of [["host", gitlabHost], ["componentPath", gitlabProjectPath]]) {
          if (!Object.hasOwn(gitlab, key)) continue;
          const value = field(gitlab, key, "forge.gitlab", issues, sources, undefined, check);
          if (value !== undefined) settings.forge.gitlab[key] = value;
        }
      }
    }
  }

  if (Object.hasOwn(top, "inbox")) {
    const map = mapAt(top.inbox, "inbox", issues, V1_KEYS.inbox, "has no value; write mention (or remove the key)");
    if (map) settings.inbox = { mention: field(map, "mention", "inbox", issues, sources, [], listOf(mention)) };
  }

  if (Object.hasOwn(top, "trust")) {
    const map = mapAt(top.trust, "trust", issues, V1_KEYS.trust, "has no value; write autoPromote: false (or remove the key)");
    if (map) {
      settings.trust = {
        autoPromote: field(map, "autoPromote", "trust", issues, sources, false, (value, path, sink) => {
          if (value === false) return false;
          sink.add(path, typeof value === "boolean" ? "must be false: Mordecai never moves itself to a higher trust level; the owner does" : "expected false");
          return undefined;
        }),
      };
    }
  }

  // Modules.
  const modulesMap = Object.hasOwn(top, "modules")
    ? mapAt(top.modules, "modules", issues, V1_KEYS.modules, "has no value; write {} for no modules (or remove the key)") ?? {}
    : {};
  const moduleMap = (name) => {
    const at = join("modules", name);
    const present = Object.hasOwn(modulesMap, name);
    sources[join(at, "enabled")] = present ? "file" : "default";
    if (!present) return { enabled: false, map: undefined, at };
    const map = mapAt(modulesMap[name], at, issues, V1_KEYS[name],
      `has no value; write {} to enable ${name} with the release defaults, or remove the key to disable it`);
    return { enabled: true, map, at };
  };
  const nested = (module, key, allowed) => {
    const at = join(module.at, key);
    const map = optionalMap(module.map, key, module.at, issues, allowed);
    return { map, at };
  };

  const reviewModule = moduleMap("review");
  const reviewSkip = nested(reviewModule, "skip", V1_KEYS.skip);
  const reviewLimits = nested(reviewModule, "limits", V1_KEYS.reviewLimits);
  const review = {
    enabled: reviewModule.enabled,
    publish: field(reviewModule.map, "publish", reviewModule.at, issues, sources, base.review.publish, oneOf(ENUMS.reviewPublish)),
    comment: field(reviewModule.map, "comment", reviewModule.at, issues, sources, base.review.comment, oneOf(ENUMS.reviewComment)),
    check: field(reviewModule.map, "check", reviewModule.at, issues, sources, base.review.check,
      nonEmptyLine("none, neutral or the name of a check context", { max: 100 })),
    include: field(reviewModule.map, "include", reviewModule.at, issues, sources, base.review.include, listOf(pathGlob)),
    exclude: field(reviewModule.map, "exclude", reviewModule.at, issues, sources, base.review.exclude, listOf(pathGlob)),
    skip: {
      drafts: field(reviewSkip.map, "drafts", reviewSkip.at, issues, sources, base.review.skip.drafts, bool),
      authors: field(reviewSkip.map, "authors", reviewSkip.at, issues, sources, base.review.skip.authors, listOf(authorLogin)),
      labels: field(reviewSkip.map, "labels", reviewSkip.at, issues, sources, base.review.skip.labels, listOf(labelName)),
    },
    trigger: field(reviewModule.map, "trigger", reviewModule.at, issues, sources, base.review.trigger, listOf(reviewTrigger, { min: 1 })),
    catchUp: field(reviewModule.map, "catchUp", reviewModule.at, issues, sources, base.review.catchUp, catchUp),
    minSeverity: field(reviewModule.map, "minSeverity", reviewModule.at, issues, sources, base.review.minSeverity, oneOf(ENUMS.severity)),
    maxFindings: field(reviewModule.map, "maxFindings", reviewModule.at, issues, sources, base.review.maxFindings, integer(1)),
    language: field(reviewModule.map, "language", reviewModule.at, issues, sources, base.review.language, language),
    limits: {
      reviewsPerDay: field(reviewLimits.map, "reviewsPerDay", reviewLimits.at, issues, sources, base.review.limits.reviewsPerDay, integer(1)),
      maxDiffLines: field(reviewLimits.map, "maxDiffLines", reviewLimits.at, issues, sources, base.review.limits.maxDiffLines, integer(1)),
    },
    experts: field(reviewModule.map, "experts", reviewModule.at, issues, sources, base.review.experts, listOf(expertName)),
  };

  const bots = moduleMap("botPullRequests");
  const botPullRequests = {
    enabled: bots.enabled,
    authors: field(bots.map, "authors", bots.at, issues, sources, base.botPullRequests.authors, listOf(authorLogin, { min: 1 })),
    action: field(bots.map, "action", bots.at, issues, sources, base.botPullRequests.action, oneOf(ENUMS.botAction)),
  };

  const scheduled = moduleMap("scheduledReview");
  const scheduledSink = nested(scheduled, "sink", V1_KEYS.sink);
  const scheduledLimits = nested(scheduled, "limits", V1_KEYS.scheduledLimits);
  const scheduledReview = {
    enabled: scheduled.enabled,
    schedule: field(scheduled.map, "schedule", scheduled.at, issues, sources, base.scheduledReview.schedule, cron),
    timezone: field(scheduled.map, "timezone", scheduled.at, issues, sources, base.scheduledReview.timezone, timezone),
    experts: field(scheduled.map, "experts", scheduled.at, issues, sources, base.scheduledReview.experts, listOf(expertName, { min: 1 })),
    publish: field(scheduled.map, "publish", scheduled.at, issues, sources, base.scheduledReview.publish, oneOf(ENUMS.scheduledPublish)),
    sink: { webhook: field(scheduledSink.map, "webhook", scheduledSink.at, issues, sources, base.scheduledReview.sink.webhook, httpsUrl) },
    limits: { maxFindings: field(scheduledLimits.map, "maxFindings", scheduledLimits.at, issues, sources, base.scheduledReview.limits.maxFindings, integer(1)) },
    pauseWhenNoiseAbove: field(scheduled.map, "pauseWhenNoiseAbove", scheduled.at, issues, sources, base.scheduledReview.pauseWhenNoiseAbove, fraction),
  };
  if (scheduledReview.enabled) {
    const webhook = scheduledReview.publish === "webhook";
    if (webhook && scheduledReview.sink.webhook === null) issues.add(join(scheduled.at, "sink.webhook"), "required when publish is webhook (the URL that receives the findings)");
  }

  const triageModule = moduleMap("triage");
  const triage = {
    enabled: triageModule.enabled,
    mode: field(triageModule.map, "mode", triageModule.at, issues, sources, base.triage.mode, oneOf(ENUMS.triageMode)),
  };

  const deliveryModule = moduleMap("delivery");
  const checksMap = optionalMap(deliveryModule.map, "checks", deliveryModule.at, issues, V1_KEYS.checks);
  const limitsAt = join(deliveryModule.at, "limits");
  const limitsMap = optionalMap(deliveryModule.map, "limits", deliveryModule.at, issues, V1_KEYS.limits);
  const deliveryLimits = {};
  for (const key of V1_KEYS.limits) {
    if (Object.hasOwn(limitsMap, key) || Object.hasOwn(base.delivery.limits, key)) {
      deliveryLimits[key] = field(limitsMap, key, limitsAt, issues, sources, base.delivery.limits[key], LIMIT_CHECKS[key]);
    }
  }
  const delivery = {
    enabled: deliveryModule.enabled,
    pilot: field(deliveryModule.map, "pilot", deliveryModule.at, issues, sources, base.delivery.pilot, bool),
    repair: field(deliveryModule.map, "repair", deliveryModule.at, issues, sources, base.delivery.repair, bool),
    conflicts: field(deliveryModule.map, "conflicts", deliveryModule.at, issues, sources, base.delivery.conflicts, oneOf(ENUMS.conflicts)),
    requiredChecks: field(checksMap, "required", join(deliveryModule.at, "checks"), issues, sources, base.delivery.checks.required,
      listOf(nonEmptyLine("a check name"))),
    limits: deliveryLimits,
    generatedPaths: field(deliveryModule.map, "generatedPaths", deliveryModule.at, issues, sources, base.delivery.generatedPaths, listOf(repoPath())),
    oneWayPaths: field(deliveryModule.map, "oneWayPaths", deliveryModule.at, issues, sources, base.delivery.oneWayPaths, listOf(pathGlob)),
    reportFactoryDefects: field(deliveryModule.map, "reportFactoryDefects", deliveryModule.at, issues, sources, base.delivery.reportFactoryDefects, bool),
  };

  const mergeModule = moduleMap("merge");
  const merge = {
    enabled: mergeModule.enabled,
    scope: field(mergeModule.map, "scope", mergeModule.at, issues, sources, base.merge.scope, oneOf(ENUMS.mergeScope)),
  };

  const ops = moduleMap("operations");
  const operations = {
    enabled: ops.enabled,
    url: field(ops.map, "url", ops.at, issues, sources, base.operations.url, httpsUrl),
    apps: field(ops.map, "apps", ops.at, issues, sources, base.operations.apps,
      listOf(nonEmptyLine("an app name", { max: 63, forbid: /[^A-Za-z0-9._-]/ }))),
    recovery: field(ops.map, "recovery", ops.at, issues, sources, base.operations.recovery, oneOf(ENUMS.recovery)),
  };
  // A url that is present but invalid already has its own message; "required" is for an absent key only.
  if (operations.enabled && operations.url === null && !(ops.map && Object.hasOwn(ops.map, "url"))) {
    issues.add("modules.operations.url", "required when operations is enabled (the public health URL)");
  }

  const modules = { review, botPullRequests, scheduledReview, triage, delivery, merge, operations };
  // Delivery's merge gate is the Reviewer's signed verdict, so delivery always
  // runs pull request review. Record it so `explain` says so.
  if (delivery.enabled && !review.enabled) {
    review.enabled = true;
    review.impliedBy = "delivery";
  }
  // The dependencies that are real: merging needs review. Nothing else is required of another module.
  if (merge.enabled && !review.enabled) {
    issues.add("modules.merge", "merging needs review: add `review: {}` under modules (delivery also runs review)");
  }
  if (botPullRequests.enabled && botPullRequests.action === "merge-when-green" && !merge.enabled) {
    issues.add("modules.botPullRequests.action", "merge-when-green needs modules.merge (add `merge: {}`)");
  }

  // Overrides.
  const overridesMap = Object.hasOwn(top, "overrides") ? mapAt(top.overrides, "overrides", issues, V1_KEYS.overrides) ?? {} : {};
  const roleOverrides = {};
  const rolesMap = optionalMap(overridesMap, "roles", "overrides", issues);
  for (const [role, entry] of Object.entries(rolesMap)) {
    const at = join("overrides.roles", role);
    if (!ROLE_NAMES.includes(role)) {
      issues.add(at, `unknown role (known: ${ROLE_NAMES.join(", ")})`);
      continue;
    }
    const map = mapAt(entry, at, issues);
    if (!map) continue;
    for (const key of Object.keys(map)) {
      if (V1_KEYS.role.includes(key)) continue;
      issues.add(join(at, key), Object.hasOwn(REMOVED_ROLE, key)
        ? REMOVED_ROLE[key]
        : `unknown key (allowed: ${V1_KEYS.role.join(", ")})${didYouMean(key, V1_KEYS.role)}`);
    }
    const parsed = {};
    if (Object.hasOwn(map, "permissions")) {
      const permissionsAt = join(at, "permissions");
      const permissions = mapAt(map.permissions, permissionsAt, issues) ?? {};
      parsed.permissions = {};
      for (const [scope, level] of Object.entries(permissions)) {
        const scopeAt = join(permissionsAt, scope);
        if (!/^[a-z][a-z_]*$/.test(scope)) issues.add(scopeAt, "invalid permission scope");
        else if (!GRANTABLE_SCOPES.includes(scope)) issues.add(scopeAt, notGrantable(scope));
        else {
          const checked = oneOf(["read", "write", "none"])(level, scopeAt, issues);
          if (checked !== undefined) parsed.permissions[scope] = checked;
        }
      }
    }
    roleOverrides[role] = parsed;
  }

  // Bot logins an earlier installation acted as; recorded on the identity so every reader finds them in one place.
  const legacyLoginList = Object.hasOwn(overridesMap, "legacyLogins")
    ? field(overridesMap, "legacyLogins", "overrides", issues, sources, [], listOf(botLogin))
    : [];

  const limitOverrides = {};
  const limitOverridesMap = optionalMap(overridesMap, "limits", "overrides", issues, V1_KEYS.limits);
  for (const key of Object.keys(limitOverridesMap)) {
    if (!V1_KEYS.limits.includes(key)) continue;
    const value = field(limitOverridesMap, key, "overrides.limits", issues, sources, undefined, LIMIT_CHECKS[key]);
    if (value !== undefined) limitOverrides[key] = value;
  }

  const runtime = clone(defaults.runtime);
  const runtimeMap = optionalMap(overridesMap, "runtime", "overrides", issues, V1_KEYS.overridesRuntime);
  const semver = (value, path, sink) => {
    if (typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value)) return value;
    sink.add(path, "expected a pinned version such as 2.4.5");
    return undefined;
  };
  for (const key of ["opencode", "browser"]) {
    if (Object.hasOwn(runtimeMap, key)) runtime[key] = field(runtimeMap, key, "overrides.runtime", issues, sources, runtime[key], semver);
  }
  if (Object.hasOwn(runtimeMap, "modelChain")) {
    runtime.modelChain = field(runtimeMap, "modelChain", "overrides.runtime", issues, sources, runtime.modelChain, (value, path, sink) => {
      try {
        parseModelChain(value);
        return value;
      } catch (error) {
        sink.add(path, error instanceof Error ? error.message : String(error));
        return undefined;
      }
    });
  }
  if (Object.hasOwn(runtimeMap, "compaction")) {
    const compactionMap = optionalMap(runtimeMap, "compaction", "overrides.runtime", issues, V1_KEYS.compaction);
    const at = "overrides.runtime.compaction";
    if (Object.hasOwn(compactionMap, "keepTokens")) {
      runtime.compaction.keepTokens = field(compactionMap, "keepTokens", at, issues, sources, runtime.compaction.keepTokens, integer(1));
    }
    if (Object.hasOwn(compactionMap, "buffer")) {
      runtime.compaction.buffer = field(compactionMap, "buffer", at, issues, sources, runtime.compaction.buffer, (value, path, sink) => {
        if (typeof value === "string" && /^\d{1,2}%$/.test(value)) return value;
        sink.add(path, 'expected a percentage such as "15%"');
        return undefined;
      });
    }
  }
  if (runtimeRepository !== undefined) runtime.repository = runtimeRepository;

  // Roles: derived from the modules, then the owner's explicit overrides.
  const derived = modulePermissions(modules, defaults);
  const roles = {};
  for (const role of ROLE_NAMES) {
    const permissions = { ...derived[role] };
    const overrides = roleOverrides[role] ?? {};
    // No enabled module gives this role anything: an override may still grant it, up to the release profile.
    const latent = Object.keys(derived[role]).length === 0;
    for (const [scope, level] of Object.entries(overrides.permissions ?? {})) {
      const at = `overrides.roles.${role}.permissions.${scope}`;
      sources[at] = "file";
      if (Object.hasOwn(permissions, scope)) {
        if (level === "none") delete permissions[scope];
        else if (LEVEL_RANK[level] > LEVEL_RANK[permissions[scope]]) {
          issues.add(at, `cannot raise ${scope} above ${permissions[scope]}, which the enabled modules grant ${role}`);
        } else permissions[scope] = level;
      } else if (level === "none") {
        // Nothing to remove.
      } else if (latent && Object.hasOwn(defaults.roles[role].permissions, scope)) {
        // A role no module enables (a merger without twoWayDoors, an operator without operations) that the owner
        // keeps on purpose: workflows gate on the role holding a permission. Never above the release profile.
        const release = defaults.roles[role].permissions[scope];
        if (LEVEL_RANK[level] > LEVEL_RANK[release]) issues.add(at, `cannot raise ${scope} above ${release}, the release profile for ${role}`);
        else permissions[scope] = level;
      } else if (Object.hasOwn(defaults.roles[role].permissions, scope)) {
        issues.add(at, `would raise ${role} above what the enabled modules grant; enable the module that needs ${role} instead`);
      } else {
        // An explicit owner grant of a scope no release profile carries (e.g. discussions).
        permissions[scope] = level;
      }
    }
    roles[role] = { permissions };
  }

  const limits = { ...deliveryLimits, ...limitOverrides };
  // The runtime lens list holds only experts that exist as agents: a custom expert is validated, not executed in this
  // release (#159), so it stays out until custom experts run (modules.scheduledReview.experts keeps what the file says).
  const experts = {
    orchestratorPrompt: defaults.experts.orchestratorPrompt,
    lenses: scheduledReview.enabled ? scheduledReview.experts.filter((name) => BUILTIN_EXPERTS.includes(name)) : [],
  };

  const config = {
    version: 1,
    identity: defaults.identity,
    identities: withLegacyLogins(clone(defaults.identities), defaults.identity, legacyLoginList),
    roles,
    autonomy: {
      triageMode: triage.enabled ? triage.mode : "off",
      promoteIssues: triage.enabled && triage.mode === "handle",
      mergeTwoWayDoors: merge.enabled && merge.scope === "twoWayDoors",
      resolveConflicts: delivery.conflicts === "resolve",
    },
    limits,
    experts,
    runtime,
    workspace: { generatedPaths: [...delivery.generatedPaths] },
    delivery: { requiredChecks: [...delivery.requiredChecks], oneWayPaths: [...delivery.oneWayPaths] },
    feedback: { reportFactoryDefects: delivery.enabled && delivery.reportFactoryDefects === true },
    ...(operations.enabled ? { operations: { url: operations.url, apps: [...operations.apps], recovery: operations.recovery } } : {}),
    ...(owner === undefined ? {} : { owner }),
    ...settings,
    modules,
    sources,
  };
  return { issues: issues.list, config };
}

/** @returns {{ path: string, message: string }[]} every problem in a v1 file; empty when valid. */
export function validateConfigV1(raw, defaults = RELEASE_DEFAULTS) {
  if (!isV1(raw)) return [{ path: "version", message: "expected version: 1" }];
  return compile(raw, defaults).issues;
}

/**
 * Turn a v1 file into the internal config shape. Throws ConfigV1Error naming every offending key path.
 * @returns {any}
 */
export function normalizeConfig(raw, defaults = RELEASE_DEFAULTS) {
  if (!isV1(raw)) throw new ConfigV1Error([{ path: "version", message: "expected version: 1" }]);
  const { issues, config } = compile(raw, defaults);
  if (issues.length) throw new ConfigV1Error(issues);
  return config;
}
