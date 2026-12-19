/**
 * Configuration v1: the module shape of factory.yaml.
 *
 * A file with `version: 1` names the capabilities a repository wants
 * (`modules`) and nothing else; this file turns it into the internal shape the
 * roughly twenty consuming scripts already read (identity, identities, roles,
 * autonomy, limits, experts, runtime, workspace, operations, owner), so none
 * of them change. A file without `version` is the legacy shape and never
 * passes through here (see loadConfig).
 *
 * Detection uses only `version`, never the structure: top-level `experts:`
 * means a lens list in the legacy shape and a custom-expert map in v1.
 *
 * One code path both validates and normalizes. validateConfigV1 reports every
 * problem at once (each names its key path); normalizeConfig throws them as one
 * ConfigV1Error. Dependency-free by design: factory jobs run with no install.
 */
import { parseModelChain } from "./model-chain.mjs";
import { pathGlobProblem } from "./path-globs.mjs";
import { BUILTIN_EXPERTS, RELEASE_DEFAULTS, ROLE_NAMES } from "./release-defaults.mjs";

export const MODULE_NAMES = ["pullRequestReview", "dailyReview", "delivery", "operations"];

/** Every key v1 accepts, per section. The JSON Schema in factory-kit mirrors this table (a test compares them). */
export const V1_KEYS = Object.freeze({
  top: ["version", "owner", "modules", "experts", "tools", "overrides"],
  modules: MODULE_NAMES,
  pullRequestReview: ["skills"],
  dailyReview: ["schedule", "timezone", "experts", "publish"],
  delivery: ["intake", "merge", "conflicts", "checks", "limits", "generatedPaths", "oneWayPaths"],
  checks: ["required"],
  limits: ["concurrentChanges", "concurrentReviews", "attemptsPerTask", "issuesPerDay", "riskLabels"],
  operations: ["url", "apps", "recovery"],
  expert: ["instructions", "tools"],
  tool: ["type", "url", "tokenFrom"],
  overrides: ["roles", "limits", "runtime", "legacyLogins"],
  role: ["model", "permissions"],
  runtime: ["opencode", "browser", "modelChain", "compaction"],
  compaction: ["keepTokens", "buffer"],
});

export const ENUMS = Object.freeze({
  publish: ["preview", "digest", "issue"],
  intake: ["off", "advise", "handle"],
  merge: ["manual", "twoWayDoors"],
  conflicts: ["manual", "resolve"],
  recovery: ["report", "restart-once"],
});

const LEGACY_KEY_HINTS = {
  identity: "the App identity comes from FACTORY_APP_SLUG",
  identities: "the App identity comes from FACTORY_APP_SLUG",
  roles: "role permissions derive from the enabled modules; use overrides.roles to lower one",
  autonomy: "use modules.delivery.intake, merge and conflicts",
  limits: "use modules.delivery.limits or overrides.limits",
  runtime: "the runtime pin comes from the release; use overrides.runtime to change it",
  workspace: "use modules.delivery.generatedPaths",
  operations: "use modules.operations",
};

/** Top-level keys only the legacy shape has (`feedback` and `delivery` have no key hint: nothing in version 1 replaces the first, and `delivery` is a module). */
const LEGACY_TOP = [...Object.keys(LEGACY_KEY_HINTS), "delivery", "feedback"];

/**
 * The legacy keys a parsed file has. `experts` counts only in its legacy shape (a lens list):
 * version 1 uses the same key for custom experts.
 * @returns {string[]}
 */
export function legacyKeysOf(raw) {
  if (!isMap(raw)) return [];
  const keys = Object.keys(raw).filter((key) => LEGACY_TOP.includes(key));
  if (isMap(raw.experts) && (Object.hasOwn(raw.experts, "lenses") || Object.hasOwn(raw.experts, "orchestratorPrompt"))) keys.push("experts");
  return keys;
}

/** What every error about a file that mixes the two shapes ends with. */
export const MIGRATE_HINT = "run `mordecai sync --migrate --sha <commit> --runtime PATH` to convert this file";

const LEVEL_RANK = { read: 1, write: 2 };

/**
 * The scopes an override (or a converted legacy grant) may carry: an allowlist, not a blocklist. A scope not listed
 * here (organization_administration, members, dependabot_secrets, codespaces_secrets, environments, repository_hooks,
 * administration, workflows, secrets...) is refused, so a scope GitHub adds later is never granted by default.
 */
export const GRANTABLE_SCOPES = Object.freeze(["contents", "pull_requests", "issues", "checks", "actions", "discussions", "statuses"]);

/** The message for a scope outside the allowlist. */
export const notGrantable = (scope) => `${scope} cannot be granted from factory.yaml (grantable scopes: ${GRANTABLE_SCOPES.join(", ")})`;
/**
 * Warnings for a legacy-shaped config (or parsed file) whose roles grant a scope outside the allowlist. A legacy file keeps
 * its behaviour (the token action still requests the scope); version 1 and the conversion refuse it, so say so.
 * @returns {string[]} messages ready to print
 */
export function legacyScopeWarnings(config) {
  if (config?.version === 1 || (config?.version !== undefined && config.version !== null && config.version !== 0 && config.version !== "0")) return [];
  const warnings = [];
  const roles = config?.roles;
  if (roles === null || typeof roles !== "object" || Array.isArray(roles)) return warnings;
  for (const [role, entry] of Object.entries(roles)) {
    const permissions = entry?.permissions;
    if (permissions === null || typeof permissions !== "object" || Array.isArray(permissions)) continue;
    for (const scope of Object.keys(permissions)) {
      if (GRANTABLE_SCOPES.includes(scope)) continue;
      warnings.push(`roles.${role}.permissions.${scope}: version 1 and conversion refuse this scope; Mordecai will still request it for this legacy file`);
    }
  }
  return warnings;
}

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
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) issues.add(join(path, key), `unknown key (allowed: ${allowed.join(", ")})${didYouMean(key, allowed)}`);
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

// ---- permissions per module ----

const full = (defaults, role) => ({ ...defaults.roles[role].permissions });

/**
 * What each role may do, given the enabled modules. A role of a module that is
 * absent gets `{}`: it keeps its entry (resolveRole and the bot-login lists
 * still see it) but holds no permission.
 *
 * `delivery` also grants the reviewer: the delivery gate is the signed
 * review, and `checks: write` is a reviewer permission.
 */
/** @returns {Record<string, Record<string, string>>} role -> scope -> level, for all nine roles */
export function modulePermissions(modules, defaults = RELEASE_DEFAULTS) {
  const out = Object.fromEntries(ROLE_NAMES.map((role) => [role, {}]));
  if (modules.pullRequestReview?.enabled || modules.delivery?.enabled) out.reviewer = full(defaults, "reviewer");
  if (modules.dailyReview?.enabled) {
    // `preview` writes nothing to GitHub: it publishes a job summary and an artifact.
    out.orchestrator = modules.dailyReview.publish === "preview" ? { issues: "read" } : full(defaults, "orchestrator");
  }
  if (modules.delivery?.enabled) {
    for (const role of ["implementer", "repairer", "integrator", "janitor", "sweeper"]) out[role] = full(defaults, role);
    if (modules.delivery.merge === "twoWayDoors") out.merger = full(defaults, "merger");
  }
  if (modules.operations?.enabled) out.operator = full(defaults, "operator");
  return out;
}

/**
 * Roles that hold permissions only because `overrides.roles.<role>.permissions` grants them: no enabled module
 * derives them. `explain` marks them `enabled by overrides`. A legacy config (no `version`) has none: its roles are the file's.
 * @returns {string[]}
 */
export function rolesEnabledByOverrides(config, defaults = RELEASE_DEFAULTS) {
  if (!config?.version || !config.modules) return [];
  const derived = modulePermissions(config.modules, defaults);
  return ROLE_NAMES.filter((role) => Object.keys(derived[role]).length === 0 && Object.keys(config.roles?.[role]?.permissions ?? {}).length > 0);
}

/** The union of what the enabled modules need from the GitHub App: the least App permissions to request. */
/** @returns {Record<string, string>} scope -> level */
export function appPermissions(modules, defaults = RELEASE_DEFAULTS) {
  /** @type {Record<string, string>} */
  const union = {};
  for (const permissions of Object.values(modulePermissions(modules, defaults))) {
    for (const [scope, level] of Object.entries(permissions)) {
      if (!union[scope] || LEVEL_RANK[level] > LEVEL_RANK[union[scope]]) union[scope] = level;
    }
  }
  return union;
}

// ---- legacy view ----

/**
 * The modules view of a legacy config: what it effectively enables, for explain and doctor.
 * @returns {any}
 */
export function legacyModules(config, defaults = RELEASE_DEFAULTS) {
  const has = (role) => Object.keys(config.roles?.[role]?.permissions ?? {}).length > 0;
  const lenses = Array.isArray(config.experts?.lenses) ? [...config.experts.lenses] : [];
  const triage = config.autonomy?.triageMode ?? (config.autonomy?.promoteIssues === true ? "handle" : "off");
  const base = defaults.modules;
  // As normalizeConfig does: delivery's merge gate is the Reviewer's signed verdict, so delivery runs pull request review.
  const delivery = has("implementer");
  const implied = delivery && !has("reviewer");
  return {
    pullRequestReview: { enabled: has("reviewer") || delivery, skills: [], ...(implied ? { impliedBy: "delivery" } : {}) },
    dailyReview: {
      enabled: lenses.length > 0,
      schedule: base.dailyReview.schedule,
      timezone: base.dailyReview.timezone,
      experts: lenses,
      publish: "issue",
    },
    delivery: {
      enabled: delivery,
      intake: ENUMS.intake.includes(triage) ? triage : "off",
      merge: config.autonomy?.mergeTwoWayDoors === true ? "twoWayDoors" : "manual",
      conflicts: config.autonomy?.resolveConflicts === true ? "resolve" : "manual",
      requiredChecks: [...(config.delivery?.requiredChecks ?? [])],
      limits: { ...clone(base.delivery.limits), ...clone(config.limits ?? {}) },
      generatedPaths: [...(config.workspace?.generatedPaths ?? [])],
      oneWayPaths: [...(config.delivery?.oneWayPaths ?? [])],
    },
    operations: {
      enabled: isMap(config.operations),
      url: config.operations?.url ?? null,
      apps: [...(config.operations?.apps ?? [])],
      recovery: config.operations?.recovery ?? base.operations.recovery,
    },
  };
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

  for (const key of Object.keys(top)) {
    if (V1_KEYS.top.includes(key)) continue;
    const hint = LEGACY_KEY_HINTS[key];
    issues.add(key, hint ? `legacy key, not valid in version 1 (${hint})` : `unknown key (allowed: ${V1_KEYS.top.join(", ")})${didYouMean(key, V1_KEYS.top)}`);
  }

  let owner;
  if (Object.hasOwn(top, "owner")) {
    if (typeof top.owner === "string" && /^[a-z\d][a-z\d-]{0,38}$/i.test(top.owner)) {
      owner = top.owner;
      sources.owner = "file";
    } else issues.add("owner", "expected a GitHub login");
  }

  // Tools, then custom experts (which reference tools).
  const tools = {};
  const toolsMap = Object.hasOwn(top, "tools") ? mapAt(top.tools, "tools", issues) ?? {} : {};
  for (const [name, entry] of Object.entries(toolsMap)) {
    const at = join("tools", name);
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) issues.add(at, "invalid tool name (letters, digits and hyphens, starting with a letter)");
    const map = mapAt(entry, at, issues, V1_KEYS.tool);
    if (!map) continue;
    const type = field(map, "type", at, issues, {}, "mcp", oneOf(["mcp"]));
    if (!Object.hasOwn(map, "type")) issues.add(join(at, "type"), "required (only mcp is supported)");
    if (!Object.hasOwn(map, "url")) issues.add(join(at, "url"), "required");
    if (!Object.hasOwn(map, "tokenFrom")) issues.add(join(at, "tokenFrom"), "required (the NAME of a secret, never its value)");
    const url = Object.hasOwn(map, "url") ? field(map, "url", at, issues, sources, "", httpsUrl) : "";
    const tokenFrom = Object.hasOwn(map, "tokenFrom")
      ? field(map, "tokenFrom", at, issues, sources, "", (value, path, sink) => {
        if (typeof value !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(value)) {
          sink.add(path, "must look like a secret NAME (UPPER_SNAKE_CASE), never a value");
          return undefined;
        }
        if (RESERVED_SECRET_PREFIXES.some((prefix) => value.startsWith(prefix))) {
          sink.add(path, `must not name a ${RESERVED_SECRET_PREFIXES.join(" or ")} secret`);
          return undefined;
        }
        return value;
      })
      : "";
    tools[name] = { type, url, tokenFrom };
  }

  const customExperts = {};
  const expertsMap = Object.hasOwn(top, "experts") ? mapAt(top.experts, "experts", issues) ?? {} : {};
  for (const [name, entry] of Object.entries(expertsMap)) {
    const at = join("experts", name);
    if (!/^[a-z][a-z-]+$/.test(name)) issues.add(at, "invalid expert name (lowercase letters and hyphens)");
    const map = mapAt(entry, at, issues, V1_KEYS.expert, "has no value; write instructions: <path to a .md file> (or remove the key)");
    if (!map) continue;
    if (!Object.hasOwn(map, "instructions")) issues.add(join(at, "instructions"), "required (a repository-relative .md path)");
    const instructions = Object.hasOwn(map, "instructions")
      ? field(map, "instructions", at, issues, sources, "", repoPath({ extension: ".md" }))
      : "";
    const expertTools = field(map, "tools", at, issues, sources, [], listOf(nonEmptyLine("a tool name")));
    expertTools.forEach((tool, index) => {
      if (!Object.hasOwn(tools, tool)) issues.add(`${join(at, "tools")}[${index}]`, `unknown tool "${tool}" (define it under tools)`);
    });
    customExperts[name] = { instructions, tools: expertTools };
  }

  // Modules.
  const modulesMap = Object.hasOwn(top, "modules")
    ? mapAt(top.modules, "modules", issues, V1_KEYS.modules, "has no value; write {} for no modules (or remove the key)") ?? {}
    : {};
  const base = defaults.modules;
  const moduleMap = (name) => {
    const at = join("modules", name);
    const present = Object.hasOwn(modulesMap, name);
    sources[join(at, "enabled")] = present ? "file" : "default";
    if (!present) return { enabled: false, map: undefined, at };
    const map = mapAt(modulesMap[name], at, issues, V1_KEYS[name],
      `has no value; write {} to enable ${name} with the release defaults, or remove the key to disable it`);
    return { enabled: true, map, at };
  };

  const review = moduleMap("pullRequestReview");
  const pullRequestReview = {
    enabled: review.enabled,
    skills: field(review.map, "skills", review.at, issues, sources, base.pullRequestReview.skills, listOf(repoPath())),
  };

  const daily = moduleMap("dailyReview");
  const knownExperts = new Set([...BUILTIN_EXPERTS, ...Object.keys(customExperts)]);
  const expertName = (value, path, sink) => {
    if (typeof value !== "string" || !/^[a-z][a-z-]+$/.test(value)) {
      sink.add(path, "invalid expert name (lowercase letters and hyphens)");
      return undefined;
    }
    if (!knownExperts.has(value)) {
      sink.add(path, `unknown expert "${value}" (built-in: ${BUILTIN_EXPERTS.join(", ")}; or define it under experts)`);
      return undefined;
    }
    return value;
  };
  const dailyReview = {
    enabled: daily.enabled,
    schedule: field(daily.map, "schedule", daily.at, issues, sources, base.dailyReview.schedule, cron),
    timezone: field(daily.map, "timezone", daily.at, issues, sources, base.dailyReview.timezone, timezone),
    experts: field(daily.map, "experts", daily.at, issues, sources, base.dailyReview.experts, listOf(expertName, { min: 1 })),
    publish: field(daily.map, "publish", daily.at, issues, sources, base.dailyReview.publish, oneOf(ENUMS.publish)),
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
    intake: field(deliveryModule.map, "intake", deliveryModule.at, issues, sources, base.delivery.intake, oneOf(ENUMS.intake)),
    merge: field(deliveryModule.map, "merge", deliveryModule.at, issues, sources, base.delivery.merge, oneOf(ENUMS.merge)),
    conflicts: field(deliveryModule.map, "conflicts", deliveryModule.at, issues, sources, base.delivery.conflicts, oneOf(ENUMS.conflicts)),
    requiredChecks: field(checksMap, "required", join(deliveryModule.at, "checks"), issues, sources, base.delivery.checks.required,
      listOf(nonEmptyLine("a check name"))),
    limits: deliveryLimits,
    generatedPaths: field(deliveryModule.map, "generatedPaths", deliveryModule.at, issues, sources, base.delivery.generatedPaths, listOf(repoPath())),
    oneWayPaths: field(deliveryModule.map, "oneWayPaths", deliveryModule.at, issues, sources, base.delivery.oneWayPaths, listOf(pathGlob)),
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

  const modules = { pullRequestReview, dailyReview, delivery, operations };
  // Delivery's merge gate is the Reviewer's signed verdict, so delivery always
  // runs pull request review. Record it so `explain` says so.
  if (delivery.enabled && !pullRequestReview.enabled) {
    pullRequestReview.enabled = true;
    pullRequestReview.impliedBy = "delivery";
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
    const map = mapAt(entry, at, issues, V1_KEYS.role);
    if (!map) continue;
    const parsed = {};
    if (Object.hasOwn(map, "model")) {
      parsed.model = field(map, "model", at, issues, sources, undefined, (value, path, sink) => {
        try {
          parseModelChain([value]);
          return value;
        } catch {
          sink.add(path, "expected provider/model");
          return undefined;
        }
      });
    }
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
  const runtimeMap = optionalMap(overridesMap, "runtime", "overrides", issues, V1_KEYS.runtime);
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
    roles[role] = { permissions, ...(overrides.model === undefined ? {} : { model: overrides.model }) };
  }

  const limits = { ...deliveryLimits, ...limitOverrides };
  // The runtime lens list holds only experts that exist as agents: a custom expert is validated, not executed in this
  // release, so it stays out until custom experts run (modules.dailyReview.experts keeps what the file says).
  const experts = {
    orchestratorPrompt: defaults.experts.orchestratorPrompt,
    lenses: dailyReview.enabled ? dailyReview.experts.filter((name) => BUILTIN_EXPERTS.includes(name)) : [],
  };

  const config = {
    version: 1,
    identity: defaults.identity,
    identities: withLegacyLogins(clone(defaults.identities), defaults.identity, legacyLoginList),
    roles,
    autonomy: {
      triageMode: delivery.intake,
      promoteIssues: delivery.intake === "handle",
      mergeTwoWayDoors: delivery.merge === "twoWayDoors",
      resolveConflicts: delivery.conflicts === "resolve",
    },
    limits,
    experts,
    runtime,
    workspace: { generatedPaths: [...delivery.generatedPaths] },
    delivery: { requiredChecks: [...delivery.requiredChecks], oneWayPaths: [...delivery.oneWayPaths] },
    ...(operations.enabled ? { operations: { url: operations.url, apps: [...operations.apps], recovery: operations.recovery } } : {}),
    ...(owner === undefined ? {} : { owner }),
    modules,
    customExperts,
    tools,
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
  if (issues.length) {
    // A file that has legacy keys next to version: 1 is a conversion, not a list of typos: say how to convert it.
    throw new ConfigV1Error(legacyKeysOf(raw).length > 0 ? [...issues, { path: "", message: MIGRATE_HINT }] : issues);
  }
  return config;
}
