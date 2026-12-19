import { existsSync, readFileSync, statSync } from "node:fs";
import { env } from "node:process";
import { basename, extname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { parseSimpleYaml } from "./factory-yaml.mjs";
import { parseModelChain } from "./model-chain.mjs";
import { MIGRATE_HINT, isV1, legacyKeysOf, legacyModules, normalizeConfig } from "./modules.mjs";
import { BUILTIN_EXPERTS } from "./release-defaults.mjs";
import { pathGlobProblem } from "./path-globs.mjs";
import { canonicalRepository } from "./repository.mjs";

/**
 * Factory configuration, in precedence order (highest first):
 *
 *   1. FACTORY_* environment variables. GitHub repository variables reach the
 *      loader this way — workflows bind `vars.FACTORY_*` into the job env —
 *      so deployment-specific values (and anything secret-adjacent) never
 *      need to be committed. See applyFactoryEnvOverrides for the mappings.
 *   2. factory.yaml (or factory.yml) at the project root — the canonical
 *      committed policy, reviewed like code. Parsed by the dependency-free
 *      subset parser in factory-yaml.mjs because several factory jobs run
 *      with no install step.
 *   3. factory.json at the project root — legacy fallback for checkouts and
 *      FACTORY_CONFIG targets that still speak JSON.
 *   4. No implicit defaults: the file must be complete, as factory.json was.
 *
 * When this loader itself lives in an extracted runtime checkout (Mordecai
 * consumed as a submodule under .factory-runtime/), the consumer root — the
 * process cwd — wins over the runtime's own root, so the consumer's
 * factory.yaml is found without setting FACTORY_CONFIG.
 *
 * FACTORY_CONFIG (env or the explicit file argument) selects the file — or a
 * directory, resolved by the same yaml-before-json rule — and wins over the
 * project-root lookup. File format follows the extension.
 *
 * Two shapes. A file with `version: 1` is the module shape (modules.mjs turns
 * it into the internal shape below, using this release's defaults). A file
 * without `version` is the legacy shape and loads exactly as before; it only
 * gains `version: 0` and a `modules` view of what it effectively enables.
 */
const CONFIG_NAMES = ["factory.yaml", "factory.yml", "factory.json"];
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** No factory.yaml where a CLI command looked. Never falls back to the CLI's own checkout. */
/**
 * How a failure to load a config file is told: a file the system could not read says so (`Cannot read <path>: ENOENT ...`);
 * a file that was read and is not valid is named by its path alone (`<path>: <message>`).
 */
export function configLoadMessage(path, error) {
  const message = error instanceof Error ? error.message : String(error);
  const unreadable = typeof error?.code === "string" && /^E[A-Z0-9]+$/.test(error.code);
  return unreadable ? `Cannot read ${path}: ${message}` : `${path}: ${message}`;
}

export class NoConfigError extends Error {
  constructor(cwd) {
    super(`No factory.yaml in ${cwd}. Run \`mordecai init --module pullRequestReview --sha <commit> --runtime PATH\` (PATH is a local clone of ${canonicalRepository()}; see docs/tutorials/review-your-first-pull-request.md#pin-a-commit) to start, or set FACTORY_CONFIG.`);
    this.name = "NoConfigError";
  }
}

function resolveConfigFile(file, sourceEnv, { cwdOnly = false, cwd = process.cwd() } = {}) {
  const isDirectory = (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  const existingInDirectory = (directory) => {
    for (const name of CONFIG_NAMES) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  };
  const inDirectory = (directory) => existingInDirectory(directory) ?? join(directory, CONFIG_NAMES[0]);

  const explicit = file ?? sourceEnv.FACTORY_CONFIG;
  if (explicit) return isDirectory(explicit) ? inDirectory(explicit) : explicit;
  // CLI commands (explain, sync) describe the repository they run in. The
  // runtime scripts' fallback to this checkout's own policy would describe
  // Mordecai itself, so a command that asks for cwdOnly fails instead.
  if (cwdOnly) {
    const hit = existingInDirectory(cwd);
    if (hit) return hit;
    throw new NoConfigError(cwd);
  }
  // Submodule consumption: this loader lives at <consumer>/.factory-runtime/,
  // so the consumer root is the runtime root's parent. Subprocesses spawned
  // with a temp cwd (tests, handoffs) still find the consumer policy there.
  const orderedRoots =
    basename(ROOT) === ".factory-runtime" ? [process.cwd(), join(ROOT, ".."), ROOT] : [process.cwd(), ROOT];
  for (const directory of orderedRoots) {
    const hit = existingInDirectory(directory);
    if (hit) return hit;
  }
  return inDirectory(ROOT);
}

const present = (value) => value !== undefined && String(value).trim() !== "";

function parseCount(sourceEnv, name, minimum) {
  const raw = String(sourceEnv[name]).trim();
  if (!/^\d+$/.test(raw) || Number.parseInt(raw, 10) < minimum) {
    throw new Error(`Invalid ${name}: expected an integer >= ${minimum}, got "${sourceEnv[name]}"`);
  }
  return Number.parseInt(raw, 10);
}

/** The deployment's blocked-hold label (custom via FACTORY_BLOCKED_LABEL). */
export function blockedLabel(sourceEnv = env) {
  return present(sourceEnv.FACTORY_BLOCKED_LABEL) ? String(sourceEnv.FACTORY_BLOCKED_LABEL).trim() : "factory:blocked";
}

/** The deployment's ready-queue label (custom via FACTORY_READY_LABEL). */
export function readyLabel(sourceEnv = env) {
  return present(sourceEnv.FACTORY_READY_LABEL) ? String(sourceEnv.FACTORY_READY_LABEL).trim() : "ready-for-agent";
}

/**
 * Layer 1: FACTORY_* env overrides on top of the loaded file config.
 * Empty values count as unset (unbound GitHub variables arrive as "").
 * FACTORY_MODEL_CHAIN replaces the whole chain; FACTORY_MODEL then replaces
 * only its head, so a deployment can pin today's primary while the committed
 * fallbacks stay in place.
 */
export function applyFactoryEnvOverrides(config, sourceEnv = env) {
  config.runtime ??= {};
  config.limits ??= {};
  // A v1 config carries a `sources` map (where each resolved value came from);
  // an env override marks the value it replaced. Legacy configs have none.
  const mark = (path) => {
    if (config.sources) config.sources[path] = "env";
  };

  if (present(sourceEnv.FACTORY_MODEL_CHAIN)) {
    const entries = String(sourceEnv.FACTORY_MODEL_CHAIN).split(",").map((entry) => entry.trim());
    try {
      parseModelChain(entries);
    } catch (error) {
      throw new Error(`Invalid FACTORY_MODEL_CHAIN: ${error instanceof Error ? error.message : String(error)}`);
    }
    config.runtime.modelChain = entries;
    mark("overrides.runtime.modelChain");
  }

  if (present(sourceEnv.FACTORY_MODEL)) {
    let model = String(sourceEnv.FACTORY_MODEL).trim();
    // Bare alias (e.g. "deepseek-v4.1-flash"): resolve against the committed
    // chain by model id when unambiguous, instead of dying at startup.
    // Guarded: an absent/empty chain falls through to the wrapped throw
    // below, preserving the Invalid FACTORY_MODEL error contract.
    if (!model.includes("/") && Array.isArray(config.runtime.modelChain) && config.runtime.modelChain.length) {
      const matches = parseModelChain(config.runtime.modelChain)
        .filter((entry) => entry.id === model);
      if (matches.length === 1) model = `${matches[0].providerID}/${matches[0].id}`;
    }
    try {
      parseModelChain([model]);
    } catch (error) {
      throw new Error(`Invalid FACTORY_MODEL: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Dedupe: FACTORY_MODEL may equal a later chain entry (a consumer pinning
    // today's fallback as primary). Manufacturing a duplicate chain made
    // parseModelChain reject the config and killed every agent run at
    // startup.
    const rest = parseModelChain(config.runtime.modelChain ?? [model]).slice(1)
      .filter((entry) => `${entry.providerID}/${entry.id}` !== model);
    config.runtime.modelChain = [model, ...rest.map((entry) => `${entry.providerID}/${entry.id}`)];
    mark("overrides.runtime.modelChain");
  }

  if (present(sourceEnv.FACTORY_CONCURRENT_CHANGES)) {
    config.limits.concurrentChanges = parseCount(sourceEnv, "FACTORY_CONCURRENT_CHANGES", 1);
    mark("modules.delivery.limits.concurrentChanges");
  }
  if (present(sourceEnv.FACTORY_CONCURRENT_REVIEWS)) {
    config.limits.concurrentReviews = parseCount(sourceEnv, "FACTORY_CONCURRENT_REVIEWS", 1);
    mark("modules.delivery.limits.concurrentReviews");
  }
  if (present(sourceEnv.FACTORY_ATTEMPTS_PER_TASK)) {
    config.limits.attemptsPerTask = parseCount(sourceEnv, "FACTORY_ATTEMPTS_PER_TASK", 1);
    mark("modules.delivery.limits.attemptsPerTask");
  }
  if (present(sourceEnv.FACTORY_ISSUES_PER_DAY)) {
    config.limits.issuesPerDay = parseCount(sourceEnv, "FACTORY_ISSUES_PER_DAY", 0);
    mark("modules.delivery.limits.issuesPerDay");
  }
  if (present(sourceEnv.FACTORY_APP_SLUG)) {
    const slug = String(sourceEnv.FACTORY_APP_SLUG).trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("Invalid FACTORY_APP_SLUG");
    // A legacy file that names no identity has no login to replace; the converter refuses it (see convertConfiguration).
    const account = config.identities?.[config.identity];
    if (account) {
      account.login = `${slug}[bot]`;
      mark("identities.master.login");
    }
  }

  if (present(sourceEnv.FACTORY_OWNER)) {
    config.owner = String(sourceEnv.FACTORY_OWNER).trim();
    mark("owner");
  }
  if (present(sourceEnv.FACTORY_RISK_LABELS)) {
    config.limits.riskLabels = String(sourceEnv.FACTORY_RISK_LABELS)
      .split(",").map((entry) => entry.trim()).filter(Boolean);
    mark("modules.delivery.limits.riskLabels");
  }

  const triage = config.autonomy?.triageMode;
  if (triage !== undefined && !["off", "advise", "handle"].includes(triage)) {
    throw new Error(`Invalid autonomy.triageMode: ${triage} (want off, advise, or handle)`);
  }

  return config;
}

/**
 * How far the factory may go in offering untriaged Issues to itself:
 *   off     — never; a human applies the ready label (default).
 *   advise  — assess and comment; the ready label is applied only after the
 *             owner agrees on the Issue (`/factory agree`).
 *   handle  — assess and offer automatically; only genuine owner choices
 *             escalate, as a question, never as an offer.
 * Legacy `promoteIssues: true` maps to handle for intake-on-open compat.
 */
export function triageMode(config = loadConfig()) {
  const mode = config.autonomy?.triageMode;
  if (mode !== undefined && !["off", "advise", "handle"].includes(mode)) {
    throw new Error(`Invalid autonomy.triageMode: ${mode} (want off, advise, or handle)`);
  }
  return mode ?? (config.autonomy?.promoteIssues === true ? "handle" : "off");
}

/**
 * The file loadConfig would read. With `cwdOnly`, only an explicit file
 * (argument or FACTORY_CONFIG) or `cwd` is considered, and a miss throws
 * NoConfigError instead of falling back to this checkout.
 */
export function findConfig(file, sourceEnv = env, options = {}) {
  return resolveConfigFile(file, sourceEnv, options);
}

/** What `loadConfig(..., { convertModulesWithoutVersion: true })` records when it adds the missing `version: 1` to `file`. */
export const modulesWithoutVersion = (file) => `${basename(String(file))} has modules: without version: 1; the conversion adds version: 1`;

function loadV1(raw, sourceEnv) {
  const config = applyFactoryEnvOverrides(normalizeConfig(raw), sourceEnv);
  // The modules view reports the effective limits, including env overrides.
  config.modules.delivery.limits = { ...config.modules.delivery.limits, ...config.limits };
  return config;
}

/**
 * The legacy-shaped config a parsed file's legacy keys describe, as `loadConfig` builds it: a `version` key and a
 * stray `modules:` block are not read. `mordecai sync --migrate` compares the file it converts with this.
 */
export function legacyConfigFrom(raw, sourceEnv = env) {
  const { version: _version, modules: _modules, ...legacy } = structuredClone(raw);
  const config = applyFactoryEnvOverrides(legacy, sourceEnv);
  assertLegacyExtras(config);
  config.version = 0;
  config.modules = legacyModules(config);
  return config;
}

/**
 * `options.convertModulesWithoutVersion` is for `mordecai sync --migrate` only: a file that has
 * `modules:` and nothing legacy but no `version` is read as the version 1 file its author meant, and the
 * result carries `conversion` (what the migration will change). Every other caller keeps the rejection.
 */
export function loadConfig(file, sourceEnv = env, options = {}) {
  const target = resolveConfigFile(file, sourceEnv, options);
  const text = readFileSync(target, "utf8");
  const extension = extname(String(target)).toLowerCase();
  const raw = extension === ".yaml" || extension === ".yml" ? parseSimpleYaml(text) : JSON.parse(text);
  if (isV1(raw)) return loadV1(raw, sourceEnv);
  if (options.convertModulesWithoutVersion === true && raw !== null && typeof raw === "object" && !Array.isArray(raw) &&
      !Object.hasOwn(raw, "version") && Object.hasOwn(raw, "modules") && legacyKeysOf(raw).length === 0) {
    return { ...loadV1({ ...raw, version: 1 }, sourceEnv), conversion: [modulesWithoutVersion(target)], configFile: target };
  }
  // `version` selects the module shape. An absent key, `version:` with no value
  // and `version: 0` / `"0"` are the legacy shape (what a loaded legacy config
  // reports is `version: 0`); any other value is not a legacy file and must not
  // be silently read as one.
  const isObject = raw !== null && typeof raw === "object" && !Array.isArray(raw);
  if (isObject && Object.hasOwn(raw, "version") && raw.version !== null && raw.version !== 0 && raw.version !== "0") {
    throw new Error(`Unsupported factory config version: ${JSON.stringify(raw.version)} (this release reads version: 1, or no version for the legacy shape)`);
  }
  // A `modules:` map in a file the loader reads as legacy would be dropped
  // without a word and replaced by what the legacy keys imply.
  if (isObject && Object.hasOwn(raw, "modules")) {
    throw new Error(`modules: requires a version: 1 line in ${basename(String(target))}; ${MIGRATE_HINT}.`);
  }
  const config = applyFactoryEnvOverrides(raw, sourceEnv);
  assertLegacyExtras(config);
  config.version = 0;
  config.modules = legacyModules(config);
  return config;
}

const BOT_LOGIN = /^[\w-]+\[bot\]$/;

/**
 * What is wrong with the legacy-only extras a file may carry: `identities.<id>.legacyLogins` (bot logins an earlier
 * installation acted as) and `delivery.oneWayPaths` (repository path globs). Version 1 validates its own spellings
 * (`overrides.legacyLogins`, `modules.delivery.oneWayPaths`) in modules.mjs.
 * @returns {string[]}
 */
export function legacyExtrasProblems(config) {
  const problems = [];
  const identities = config?.identities;
  if (identities !== null && typeof identities === "object" && !Array.isArray(identities)) {
    for (const [name, account] of Object.entries(identities)) {
      if (account === null || typeof account !== "object" || !Object.hasOwn(account, "legacyLogins")) continue;
      const logins = account.legacyLogins;
      if (!Array.isArray(logins)) problems.push(`identities.${name}.legacyLogins: expected a list of bot logins`);
      else logins.forEach((login, index) => {
        if (typeof login !== "string" || !BOT_LOGIN.test(login)) problems.push(`identities.${name}.legacyLogins[${index}]: expected a bot login such as old-factory[bot]`);
      });
    }
  }
  const delivery = config?.delivery;
  if (delivery !== null && typeof delivery === "object" && Object.hasOwn(delivery, "oneWayPaths")) {
    const paths = delivery.oneWayPaths;
    if (!Array.isArray(paths)) problems.push("delivery.oneWayPaths: expected a list of path globs");
    else paths.forEach((glob, index) => {
      const problem = pathGlobProblem(glob);
      if (problem) problems.push(`delivery.oneWayPaths[${index}]: ${problem} (expected a repository-relative path glob)`);
    });
  }
  return problems;
}

function assertLegacyExtras(config) {
  const problems = legacyExtrasProblems(config);
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

/**
 * Bot logins an earlier factory installation acted as, from `identities.<id>.legacyLogins`
 * (legacy shape) or `overrides.legacyLogins` (version 1). Historical comments and commits
 * from them still count as the factory's own. None by default.
 * @returns {string[]}
 */
export function legacyLogins(config = loadConfig()) {
  const logins = Object.values(config?.identities ?? {}).flatMap((account) => (Array.isArray(account?.legacyLogins) ? account.legacyLogins : []));
  return [...new Set(logins.filter((login) => typeof login === "string" && BOT_LOGIN.test(login)))];
}

/** The configured owner, or an error that says where it comes from. */
export function requireOwner(config = loadConfig()) {
  if (typeof config?.owner !== "string" || config.owner === "") {
    throw new Error("No owner configured: set owner in factory.yaml or the FACTORY_OWNER variable");
  }
  return config.owner;
}

export function resolveRole(config, role) {
  if (!Object.hasOwn(config.roles, role)) throw new Error(`Unknown role ${role}`);
  const identity = config.roles[role].identity ?? config.identity;
  const account = config.identities[identity];
  if (!account || !/^[\w-]+\[bot\]$/.test(account.login)) throw new Error(`Unknown identity ${identity}`);
  return { identity, login: account.login };
}

export function roleLogin(role) {
  return resolveRole(loadConfig(), role).login;
}

/** Keep contributor administration aligned with the active role registry. */
export function claAllowlist(config = loadConfig()) {
  if (!/^[a-z\d][a-z\d-]{0,38}$/i.test(config.owner ?? "")) throw new Error("Invalid CLA owner");
  const accounts = Object.keys(config.roles).map(role => resolveRole(config, role).login);
  return [...new Set([
    config.owner, "GitHub", "web-flow", "dependabot[bot]", "github-actions[bot]", "renovate[bot]",
    // Historical commits may still belong to a previous factory installation.
    ...legacyLogins(config), ...accounts,
  ])].join(",");
}

/**
 * Warnings about how a factory.yaml spells a value (not what it means): an unquoted `schedule:` that starts with `*`.
 * This parser reads it as the cron it is, but in YAML a leading `*` is an alias, so other tools (an editor, a linter,
 * a full YAML parser) reject the file or read something else. Messages are ready to print.
 * @param {string} text the file's text
 * @returns {string[]}
 */
export function scheduleSpellingWarnings(text) {
  const messages = [];
  for (const line of String(text).split("\n")) {
    const match = /^\s*schedule:[ \t]+(\*[^#\n]*?)[ \t]*(?:#.*)?$/.exec(line);
    if (match) messages.push(`modules.dailyReview.schedule: quote it ("${match[1]}"); other YAML tools read a leading * as an alias`);
  }
  return messages;
}

/** `scheduleSpellingWarnings` for a config file on disk; none for JSON, or when it cannot be read (the loader reports that). */
export function configFileWarnings(file) {
  const extension = extname(String(file)).toLowerCase();
  if (extension !== ".yaml" && extension !== ".yml") return [];
  try {
    return scheduleSpellingWarnings(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/**
 * Errors for custom experts whose `instructions` file is missing under
 * `root` (the repository root). Messages are ready to print.
 */
export function missingInstructionFiles(config, root) {
  const messages = [];
  for (const [name, entry] of Object.entries(config?.customExperts ?? {})) {
    const path = entry?.instructions;
    if (typeof path === "string" && !existsSync(join(root, path))) {
      messages.push(`experts.${name}.instructions: ${path} does not exist; create it or correct the path`);
    }
  }
  return messages;
}

/** Why a daily review whose list names only custom experts does nothing: they are validated, not executed. */
export const NOTHING_TO_RUN = "no built-in expert is listed, so the daily review has nothing to run";

/**
 * Warnings for custom experts. Custom experts are validated but not run in
 * this release. A custom expert named like a built-in overrides it by design;
 * until custom experts run, the built-in still does. Messages are ready to print.
 *
 * Only experts the daily review would use are mentioned, and a custom name is
 * attributed to `dailyReview.experts` only when the file itself lists it there.
 */
export function customExpertWarnings(config) {
  if (config?.modules?.dailyReview?.enabled !== true) return [];
  const custom = config.customExperts ?? {};
  const selected = config.modules.dailyReview.experts ?? [];
  const listed = config.sources?.["modules.dailyReview.experts"] !== "default";
  const messages = [];
  for (const name of selected) {
    if (!Object.hasOwn(custom, name)) continue;
    if (BUILTIN_EXPERTS.includes(name)) {
      messages.push(`experts.${name} overrides the built-in ${name} expert; in this release the built-in still runs and ${custom[name].instructions} is not read`);
    } else if (listed) {
      messages.push(`dailyReview.experts: ${name} is a custom expert; custom experts are validated but not run in this release`);
    }
  }
  // Custom experts are not executed: with no built-in left in the list, the daily review would run nothing.
  if (!selected.some((name) => BUILTIN_EXPERTS.includes(name))) {
    messages.push(`dailyReview.experts: ${NOTHING_TO_RUN}`);
  }
  return messages;
}
