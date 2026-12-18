/**
 * `mordecai sync [--check] [--dry-run] [--upgrade TAG] [--forge github|gitlab]
 *                [--sha SHA] [--runtime PATH] [--no-verify-pin] [--ci-workflow NAME] [--release-workflow NAME] [--yes]
 *                [--migrate [--apply] [--from TAG|SHA] [--accept-defaults]]`
 *
 * Regenerates the forge caller from factory.yaml, prints the diff, and writes
 * the file unless --check or --dry-run. Exit codes: 0 ok, 1 drift under
 * --check, 2 usage or generation error (and a --migrate plan with a blocked entry).
 *
 * `io` exists so tests run offline: every side effect (config, git, network,
 * output) can be replaced.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { env as processEnv } from "node:process";
import { diffStat, unifiedDiff } from "./diff.mjs";
import {
  DEFAULT_CI_WORKFLOWS,
  DEFAULT_GITLAB_HOST,
  DEFAULT_GITLAB_PROJECT,
  DEFAULT_RELEASE_WORKFLOWS,
  DEFAULT_REPOSITORY,
  GITHUB_WORKFLOW_PATH,
  GITLAB_CI_PATH,
  MODULE_WORKFLOWS,
  githubWorkflowReport,
  gitlabCi,
  gitlabScheduleCommands,
  gitlabSchedules,
} from "./generate.mjs";
import { applyFactoryEnvOverrides, configFileWarnings, configLoadMessage, customExpertWarnings, findConfig, legacyConfigFrom, loadConfig, missingInstructionFiles } from "../config.mjs";
import { parseSimpleYaml } from "../factory-yaml.mjs";
import { normalizeConfig } from "../modules.mjs";
import { RELEASE_DEFAULTS } from "../release-defaults.mjs";
import { didYouMean } from "../cli/flags.mjs";
import { ConversionRefused, classify, convertLegacy, declaredDefaultLogin, equivalenceReport, loginRefusal } from "./convert.mjs";
import { applyPlan, createGitSource, planMigration, renderApplied, renderPlan } from "./migrate.mjs";
import { TAG, callableFiles, choosePin, defaultFetch, releaseTagOf, resolveTag } from "./pin.mjs";
import { COMMIT as SHA, defaultGit } from "./release.mjs";

const GITHUB_WORKFLOW_DIR = ".github/workflows";

const USAGE = `Usage: mordecai sync [options]

  --check                   exit 1 and print the diff when the generated file is out of date
                            (exit 2, with the diff, when the file would also drop a module and --yes is absent)
  --check with --sha/--upgrade
                            compare against that pin, so a file that pins another commit is drift
  --check alone             compare against the file's own pin and factory.yaml; the pin's workflows are fetched from
                            raw.githubusercontent.com unless you pass --runtime PATH or --no-verify-pin
  --dry-run                 print the diff, write nothing (same exit 2 and diff for a module that would be dropped)
  --forge github|gitlab     default: detected from \`git remote get-url origin\`
  --upgrade TAG             pin the Mordecai release TAG (resolved to a commit SHA); refuses an older release than the current pin
  --runtime-ref TAG         the same as --upgrade TAG (the name "mordecai init" uses)
  --allow-downgrade         with --upgrade or --sha: allow a commit older than the current pin
  --sha SHA                 pin this commit (no tag lookup); the pin is checked in --runtime PATH, or on raw.githubusercontent.com without it
                            With --upgrade TAG, --runtime checks that TAG is this commit; without it the file names no tag
  --ci-workflow NAME        name of your CI workflow, for the delivery heartbeat (repeatable)
  --release-workflow NAME   name of your release workflow, for operations (repeatable)
  --runtime PATH            a Mordecai checkout: --upgrade and --from tags resolve there (never on the network), and the pin is
                            checked for workflow_call there; the newest release comes from its tags when it has any
  --no-verify-pin           do not check that the pinned commit accepts workflow_call (a note is printed instead)
  --force                   write mordecai.yml even though copied factory-*.yml workflows exist
  --yes                     write even though modules enabled in the current mordecai.yml are no longer enabled in factory.yaml
  --migrate                 plan the move from copied factory-*.yml workflows
    --apply                 with --migrate: write the caller and delete identical copies
    --from TAG|SHA          with --migrate: the Mordecai ref the copies were taken from (default: compare against the pin)
    --accept-defaults       with --migrate: accept differences that exist only because the legacy file omits a key that version 1
                            fills with the release default (the model chain, a limit); the plan lists them

Without a pin in the file, --sha or --upgrade, sync pins the newest vX.Y.Z release that accepts workflow_call
(it looks through the newest five; if none does, pass --sha).
Every pin is checked for workflow_call: with --runtime in that checkout, otherwise on raw.githubusercontent.com.

Examples:
  mordecai sync --sha <commit> --runtime PATH
  mordecai sync --check --sha <commit> --runtime PATH
  mordecai sync --migrate --from vX.Y.Z --sha <commit> --runtime PATH
`;

const BOOLEAN_FLAGS = new Set(["--check", "--dry-run", "--migrate", "--apply", "--accept-defaults", "--force", "--yes", "--allow-downgrade", "--no-verify-pin", "--help"]);
const VALUE_FLAGS = new Set(["--forge", "--upgrade", "--runtime-ref", "--sha", "--runtime", "--from", "--ci-workflow", "--release-workflow"]);

/** A mistake in the flags themselves (unknown, no value, a bad combination): the message is followed by the usage block. */
class UsageError extends Error {}

/** A flag with a value that cannot be used (a bad --sha, tag or forge): the message alone says what to fix. */
class ValueError extends Error {}

/** Flags that are each fine and cannot be used together: the message names them, then points at --help instead of printing the usage block. */
class CombinationError extends ValueError {}

export function parseArgs(argv) {
  /** @type {Record<string, any>} */
  const options = { ci: [], release: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (BOOLEAN_FLAGS.has(flag) && inline === undefined) {
      options[flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = true;
    } else if (VALUE_FLAGS.has(flag)) {
      const value = inline ?? argv[++index];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
      if (flag === "--ci-workflow") options.ci.push(value);
      else if (flag === "--release-workflow") options.release.push(value);
      else if (flag === "--runtime-ref") {
        // The name `mordecai init` gives the same option.
        if (options.upgrade !== undefined && options.upgrade !== value) throw new UsageError("--runtime-ref is another name for --upgrade; pass one tag");
        options.upgrade = value;
      } else if (flag === "--upgrade" && options.upgrade !== undefined && options.upgrade !== value) {
        throw new UsageError("--runtime-ref is another name for --upgrade; pass one tag");
      } else options[flag.slice(2)] = value;
    } else {
      const suggestion = didYouMean(flag, [...BOOLEAN_FLAGS, ...VALUE_FLAGS]);
      throw new UsageError(`unknown option ${arg}${suggestion ? `\n${suggestion}` : ""}`);
    }
  }
  if (options.forge !== undefined && !["github", "gitlab"].includes(options.forge)) throw new ValueError("--forge must be github or gitlab");
  // A commit SHA is lowercase hex everywhere it is compared or written; an uppercase one is the same commit.
  if (options.sha !== undefined) {
    if (!/^[0-9a-f]{40}$/i.test(options.sha)) throw new ValueError("--sha must be a full 40-character commit SHA");
    options.sha = options.sha.toLowerCase();
  }
  if (options.from !== undefined && /^[0-9a-f]{40}$/i.test(options.from)) options.from = options.from.toLowerCase();
  if (options.upgrade !== undefined && !TAG.test(options.upgrade)) throw new ValueError(`--upgrade is not a valid tag: ${options.upgrade}`);
  if (options.acceptDefaults && !options.migrate) throw new UsageError("--accept-defaults only applies with --migrate");
  if (options.apply && !options.migrate) {
    throw new UsageError("--apply only exists with --migrate. GitLab pipeline schedules are not created by sync; run the printed glab commands yourself.");
  }
  if (options.from && !options.migrate) throw new UsageError("--from only applies with --migrate");
  if (options.allowDowngrade && options.upgrade === undefined && options.sha === undefined) throw new UsageError("--allow-downgrade only applies with --upgrade or --sha");
  if (options.check && options.migrate) throw new UsageError("--check cannot be combined with --migrate");
  if (options.upgrade !== undefined && options.migrate) throw new CombinationError("--upgrade cannot be combined with --migrate");
  return options;
}

/** Pin and generation options recorded in the file sync wrote last time. */
export function readExisting(text, forge) {
  if (text === null) return {};
  const found = {};
  const modules = text.match(/^# Modules: (.+)$/m);
  if (modules) found.modules = modules[1].split(",").map((name) => name.trim()).filter(Boolean);
  if (forge === "github") {
    const pin = text.match(/^\s+uses: ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/\.github\/workflows\/[\w.-]+@([0-9a-f]{40})(?: # (\S+))?$/m);
    if (pin) Object.assign(found, { repository: pin[1], sha: pin[2], tag: pin[3] });
    const recorded = text.match(/^# options: (\{.*\})$/m);
    if (recorded) {
      try {
        const parsed = JSON.parse(recorded[1]);
        for (const key of ["ci", "release"]) {
          if (Array.isArray(parsed[key]) && parsed[key].every((name) => typeof name === "string")) found[key] = parsed[key];
        }
      } catch {
        // A hand-edited options line is ignored; defaults apply.
      }
    }
  } else {
    const pin = text.match(/^\s+- component: ([A-Za-z0-9.$_-]+)\/(\S+)\/[a-z-]+@([0-9a-f]{40})(?: # (\S+))?$/m);
    if (pin) Object.assign(found, { host: pin[1], project: pin[2], sha: pin[3], tag: pin[4] });
  }
  return found;
}

function detectForge(git, cwd) {
  const remote = git(["remote", "get-url", "origin"], { cwd });
  return remote.status === 0 && /gitlab/i.test(remote.stdout) ? "gitlab" : "github";
}

/**
 * A legacy factory.yaml (or factory.json) as the version 1 file it converts to, and what the conversion needs the plan to say.
 * `modules` are the converted file's: the caller is generated for what the file will be after --apply.
 * A file that cannot be converted still gets the modules its legacy keys imply, so a pin can be chosen and the plan printed.
 * Both sides are loaded under `env` (the process environment): the bot login and every FACTORY_* override must agree.
 */
function convertConfiguration({ file, text, raw, env, acceptDefaults }) {
  let converted;
  const refused = (refusal, hint) => {
    const { modules } = legacyConfigFrom(raw, {});
    return { modules, conversion: { file, notes: [], action: "refused", refusal, ...(hint ? { hint } : {}) } };
  };
  try {
    converted = convertLegacy(raw);
  } catch (error) {
    if (!(error instanceof ConversionRefused)) throw error;
    return refused(error.issues.map((issue) => `${issue.path}: ${issue.message}`), error.hint);
  }
  const config = applyFactoryEnvOverrides(normalizeConfig(parseSimpleYaml(converted.yaml)), env);
  const login = loginRefusal(raw, config);
  if (login !== null) return refused([login]);
  // FACTORY_APP_SLUG replaces the login of the identity the file names; a file that declares none has nothing to replace.
  const identity = typeof raw?.identity === "string" ? raw.identity : "master";
  if (String(env.FACTORY_APP_SLUG ?? "").trim() !== "" && !(raw?.identities && typeof raw.identities === "object" && identity in raw.identities)) {
    return refused([`identities.${identity} is not declared; version 1 takes the login from FACTORY_APP_SLUG. Declare the identity the file names, then run again`]);
  }
  const legacy = legacyConfigFrom(raw, env);
  const { differences, defaults } = equivalenceReport(legacy, config);
  const warnings = [...converted.warnings];
  if (extname(file) !== ".json" && /^\s*#|\s#/m.test(text)) warnings.push("comments are not carried over; git history keeps them");
  return {
    modules: config.modules,
    conversion: {
      file, notes: [], action: "convert", yaml: converted.yaml, warnings,
      // The bot login the legacy file declares: version 1 takes it from FACTORY_APP_SLUG, which the repository must keep setting.
      declaredLogin: declaredDefaultLogin(raw),
      // Defaults the release fills in for keys the legacy file omits are differences until --accept-defaults says otherwise.
      differences: acceptDefaults ? differences : [...differences, ...defaults],
      defaults, acceptedDefaults: acceptDefaults ? defaults : [],
      text: extname(file) === ".json" ? `${JSON.stringify(parseSimpleYaml(converted.yaml), null, 2)}\n` : converted.yaml,
    },
  };
}

/**
 * Never falls back to the Mordecai checkout's own factory.yaml: a missing file is an error.
 * `migrate` reads a legacy-shaped file that has `modules:` as the version 1 file it was meant to be, and converts a
 * legacy file (one the plan then writes as version 1). A test that supplies its own `io.loadConfig` converts nothing.
 */
async function loadModules(io, cwd, err, { migrate = false, acceptDefaults = false } = {}) {
  const env = io.env ?? processEnv;
  if (migrate && !io.loadConfig) {
    const found = findConfig(undefined, env, { cwdOnly: true, cwd });
    let text;
    let raw;
    try {
      text = readFileSync(found, "utf8");
      raw = extname(found).toLowerCase() === ".json" ? JSON.parse(text) : parseSimpleYaml(text);
    } catch (error) {
      throw new Error(configLoadMessage(found, error));
    }
    if (["legacy", "mixed"].includes(classify(raw))) return convertConfiguration({ file: found, text, raw, env, acceptDefaults });
  }
  const load = io.loadConfig ?? ((dir) => {
    const found = findConfig(undefined, env, { cwdOnly: true, cwd: dir });
    try {
      return loadConfig(found, env, { convertModulesWithoutVersion: migrate });
    } catch (error) {
      throw new Error(configLoadMessage(found, error));
    }
  });
  const config = load(cwd, { migrate });
  if (!config?.modules) throw new Error("factory.yaml did not produce config.modules; update Mordecai (config loader without module support)");
  const missing = missingInstructionFiles(config, cwd);
  if (missing.length > 0) throw new Error(missing.join("\n"));
  for (const message of customExpertWarnings(config)) err(`warning: ${message}\n`);
  if (!io.loadConfig) {
    for (const message of configFileWarnings(findConfig(undefined, env, { cwdOnly: true, cwd }))) err(`warning: ${message}\n`);
  }
  const versionless = (config.conversion ?? []).length > 0;
  return {
    modules: config.modules,
    conversion: versionless ? { file: config.configFile, notes: config.conversion, action: "add-version" } : null,
  };
}

/**
 * Copied `factory-*.yml` workflows (any a module's caller would replace) in the repository, split by whether the
 * module that owns them is enabled: an enabled module's copy would run twice next to mordecai.yml (`duplicates`);
 * a disabled module's copy is the only thing running that job and keeps its own triggers (`running`).
 * `owners` maps each duplicate to the module that owns it.
 * @returns {{ duplicates: string[], owners: Map<string, string>, running: { module: string, files: string[] }[] }}
 */
function copiedWorkflows(cwd, modules) {
  const duplicates = [];
  const owners = new Map();
  const running = new Map();
  for (const [module, definitions] of Object.entries(MODULE_WORKFLOWS)) {
    for (const { file } of definitions) {
      if (!existsSync(join(cwd, ".github/workflows", file))) continue;
      if (modules[module]?.enabled === true) {
        duplicates.push(file);
        owners.set(file, module);
      }
      else running.set(module, [...(running.get(module) ?? []), file]);
    }
  }
  return {
    duplicates: [...new Set(duplicates)].sort(),
    owners,
    running: [...running].map(([module, files]) => ({ module, files: files.sort() })),
  };
}

const listOf = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

/**
 * The refusal for copied workflows of enabled modules. Where a source for the compared commit is at hand
 * (`io.migrateSource`, or --runtime with the commit the file or --sha pins), a copy that differs from it is named as
 * differing from the pin. A plain sync has no --from, so it never says "modified copy": the copy may be an older release's.
 * Anywhere else a copy is not known to differ.
 */
async function duplicateMessage({ copies, cwd, options, io, existing, repository }) {
  const sha = options.sha ?? existing.sha;
  const source = io.migrateSource ?? (options.runtime && sha && SHA.test(sha) ? createGitSource({ runtime: options.runtime, repository, sha, run: io.run }) : null);
  const modified = [];
  try {
    for (const file of source ? copies.duplicates : []) {
      let upstream = null;
      try {
        upstream = await source.read(file);
      } catch {
        // A commit the checkout does not have says nothing about the copy.
      }
      if (upstream !== null && upstream !== readFileSync(join(cwd, ".github/workflows", file), "utf8")) modified.push(file);
    }
  } finally {
    source?.dispose?.();
  }
  const rest = copies.duplicates.filter((file) => !modified.includes(file));
  const owning = new Set(copies.duplicates.map((file) => copies.owners.get(file)));
  const twice = listOf(Object.keys(MODULE_WORKFLOWS).filter((module) => owning.has(module)));
  const lead = `Found copied Mordecai workflows (${copies.duplicates.join(", ")}). Writing mordecai.yml next to them would run ${twice} twice.`;
  if (modified.length === 0) return `${lead} Run \`mordecai sync --migrate\` to replace them, or pass --force.`;
  return [lead,
    // No --from is known in a plain sync: a copy that differs from the pin may be an older release's copy as well as an edited one.
    ...modified.map((file) => `${file} differs from the pinned commit ${sha}; if it came from a release, run mordecai sync --migrate --from TAG. If you changed it, move your change into factory.yaml, then delete the copy (git rm ${GITHUB_WORKFLOW_DIR}/${file}), or disable the module.`),
    ...(rest.length > 0 ? [`Run \`mordecai sync --migrate\` to replace ${rest.join(", ")}.`] : []),
    "Or pass --force."].join(" ");
}

function readIfExists(path) {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export async function main(argv, io = {}) {
  const cwd = io.cwd ?? process.cwd();
  const out = io.stdout ?? ((text) => process.stdout.write(text));
  const err = io.stderr ?? ((text) => process.stderr.write(text));
  const git = io.git ?? defaultGit;
  let options;
  try {
    options = parseArgs(argv);
    if (options.help) {
      out(USAGE);
      return 0;
    }
    const forge = options.forge ?? detectForge(git, cwd);
    if (options.migrate && forge !== "github") throw new CombinationError("--migrate only applies to GitHub workflows");
    const { modules, conversion } = await loadModules(io, cwd, err, { migrate: options.migrate === true, acceptDefaults: options.acceptDefaults === true });
    const path = forge === "github" ? GITHUB_WORKFLOW_PATH : GITLAB_CI_PATH;
    const file = join(cwd, path);
    const current = readIfExists(file);
    const existing = readExisting(current, forge);
    const repository = existing.repository ?? DEFAULT_REPOSITORY;
    let duplicates = [];
    if (forge === "github" && !options.migrate) {
      const copies = copiedWorkflows(cwd, modules);
      duplicates = copies.duplicates;
      // A copy of a module factory.yaml does not enable is not a duplicate: it is the only thing running that module.
      for (const { module, files } of copies.running) {
        err(`note: ${files.join(", ")} still ${files.length === 1 ? "runs" : "run"} on ${files.length === 1 ? "its" : "their"} own triggers (module ${module} is not enabled)\n`);
      }
      if (copies.duplicates.length > 0 && !options.force) {
        const message = await duplicateMessage({ copies, cwd, options, io, existing, repository });
        if (!options.check && !options.dryRun) throw new Error(message);
        err(`warning: ${message}\n`);
      }
    }
    const chosen = io.verifiedPin ?? await choosePin({
      options, existing, git, err, repository,
      fetch: io.fetch ?? defaultFetch,
      files: forge === "github" ? callableFiles(modules) : null,
    });
    const pin = { ...existing, ...chosen };
    if (forge === "github" && modules.delivery?.enabled === true && options.ci.length === 0 && existing.ci === undefined) {
      err(`warning: assuming your CI workflow is named ${DEFAULT_CI_WORKFLOWS.map((name) => `"${name}"`).join(", ")}; pass --ci-workflow NAME if it differs (delivery's heartbeat listens for it)\n`);
    }

    let text = null;
    if (forge === "github") {
      try {
        const report = githubWorkflowReport(modules, {
          repository: pin.repository,
          sha: pin.sha,
          tag: pin.tag,
          ci: options.ci.length > 0 ? options.ci : (existing.ci ?? DEFAULT_CI_WORKFLOWS),
          release: options.release.length > 0 ? options.release : (existing.release ?? DEFAULT_RELEASE_WORKFLOWS),
        });
        text = report.text;
        for (const note of report.notes) err(`note: ${note}\n`);
      } catch (error) {
        // A file that cannot be converted is blocked: the plan says so (what version 1 cannot say comes first)
        // instead of the generator's complaint about modules it could not read.
        if (!(options.migrate && conversion?.action === "refused")) throw error;
      }
    } else {
      text = gitlabCi(modules, {
        project: pin.project ?? DEFAULT_GITLAB_PROJECT,
        host: pin.host ?? DEFAULT_GITLAB_HOST,
        sha: pin.sha,
        tag: pin.tag,
      });
    }

    // A module the file enables today but factory.yaml no longer does would be
    // dropped silently by the write. Say so; writing needs --yes.
    const nowEnabled = text?.match(/^# Modules: (.+)$/m)?.[1].split(",").map((name) => name.trim()) ?? [];
    const removed = text === null ? [] : (existing.modules ?? []).filter((name) => !nowEnabled.includes(name));
    for (const name of removed) {
      err(`warning: ${name} is enabled in ${path} but not in factory.yaml; this sync removes it\n`);
    }
    // Preview and check runs say the same thing a write would: the removal is refused until --yes.
    // --check and --dry-run still show the diff, so the refusal can be judged.
    const refuses = options.check || options.dryRun || !options.migrate || options.apply === true;
    if (removed.length > 0 && refuses && !options.yes) {
      if ((options.check || options.dryRun) && !options.migrate) {
        const preview = unifiedDiff(current ?? "", text, { oldLabel: current === null ? "/dev/null" : `a/${path}`, newLabel: `b/${path}` });
        if (preview) out(preview);
      }
      throw new Error(`nothing was written. Pass --yes to remove ${removed.join(", ")}, or enable ${removed.length === 1 ? "it" : "them"} in factory.yaml.`);
    }

    if (options.migrate) return await migrate({ options, io, cwd, out, git, modules, pin, conversion, generated: { path, text } });

    const diff = unifiedDiff(current ?? "", text, { oldLabel: current === null ? "/dev/null" : `a/${path}`, newLabel: `b/${path}` });
    let code = 0;
    if (options.check) {
      // An up-to-date caller next to copies of the workflows it replaces still runs reviews and delivery twice.
      // The warning above says so; --force says the copies are meant to stay.
      if (duplicates.length > 0 && !options.force) code = 1;
      if (diff) {
        out(diff);
        // The fix repeats the check's own pin and checkout: a bare `mordecai sync` would pick the pin again.
        err(`${path} is out of date. Run \`mordecai sync --sha ${pin.sha}${options.runtime ? ` --runtime ${options.runtime}` : ""}\` and commit the result.\n`);
        code = 1;
      } else {
        out(`${path} is up to date.\n`);
        if (code === 1) err(`${path} is current, but the copied workflows above still run next to it.\n`);
      }
    } else if (options.dryRun) {
      const state = current === null ? "created" : diff ? "updated" : "unchanged";
      out(`mordecai sync (dry run): ${path} would be ${state}. Nothing was written.\n`);
      out(diff || `${path} is up to date.\n`);
    } else if (diff) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      // The diff is for --dry-run and --check; a write says what it did in one line.
      if (current === null) out(`wrote ${path} (new file, ${text.split("\n").length - (text.endsWith("\n") ? 1 : 0)} lines)\n`);
      else {
        const { added, removed } = diffStat(current, text);
        out(`updated ${path} (+${added} -${removed} lines)\n`);
      }
    } else {
      out(`${path} is up to date.\n`);
    }
    if (forge === "gitlab") printGitlabNotes({ modules, cwd, out });
    return code;
  } catch (error) {
    err(`mordecai sync: ${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) err(`\n${USAGE}`);
    else if (error instanceof CombinationError) err("Run mordecai sync --help for options.\n");
    return 2;
  }
}

function printGitlabNotes({ modules, cwd, out }) {
  const ciFile = readIfExists(join(cwd, ".gitlab-ci.yml"));
  if (ciFile === null || !ciFile.includes(GITLAB_CI_PATH)) {
    out(`\nAdd the generated file to .gitlab-ci.yml:\n  include:\n    - local: ${GITLAB_CI_PATH}\n`);
  }
  const schedules = gitlabSchedules(modules);
  if (schedules.length > 0) {
    out(
      "\nGitLab pipeline schedules are not part of the YAML. Create each one once (sync never does):\n\n" +
        `${gitlabScheduleCommands(schedules).join("\n")}\n`,
    );
  }
}

async function migrate({ options, io, cwd, out, git, modules, pin, conversion, generated }) {
  const from = options.from ?? pin.sha;
  const repository = pin.repository ?? DEFAULT_REPOSITORY;
  const sha = SHA.test(from)
    ? from
    : resolveTag(git, repository, from, options.runtime, {
      hint: "pass --runtime PATH (a Mordecai checkout that has the tag) or give the commit as --from SHA",
      alternative: "--from SHA",
    });
  // The tag a commit goes by: --runtime says, else what is already known, else the release list of the remote; none means untagged.
  const known = sha === pin.sha ? pin.tag : undefined;
  const lookedUp = () => releaseTagOf({ git, repository, runtime: options.runtime, sha, preferred: known });
  const fromTag = SHA.test(from) ? (options.runtime ? lookedUp() ?? known : known ?? lookedUp()) : from;
  // Without --from nobody said where the copies came from: say what they were compared against, no more.
  const named = SHA.test(from) ? `${sha} (${fromTag ?? "untagged"})` : from;
  const notes = options.from
    ? [`Caller pins ${pin.sha} (${pin.tag ?? "untagged"}); copies were taken from ${named}`]
    : [`Copies compared against ${sha} (${fromTag ?? "untagged"}); pass --from to name the release they came from`];
  const upgrade = sha !== pin.sha ? { from: fromTag ?? sha.slice(0, 12), to: pin.tag ?? pin.sha.slice(0, 12) } : null;
  if (upgrade) notes.push(`Applying this also upgrades from ${upgrade.from} to ${upgrade.to}.`);
  const source =
    io.migrateSource ??
    createGitSource({ runtime: options.runtime, repository, sha, run: io.run });
  try {
    const plan = await planMigration({
      cwd, generated, modules, readUpstream: (name) => source.read(name),
      compared: options.from ? "the --from ref" : "the compared ref", conversion,
    });
    // A write says what it did; the plan block is for a run that writes nothing (and for one that cannot).
    const writing = options.apply === true && !plan.blocked && !plan.nothing;
    if (!writing) out(renderPlan(plan, { notes }));
    // A blocked plan is a failed one: exit 2, whether or not --apply was asked for.
    if (plan.blocked) throw new Error(`nothing was changed. ${plan.blocked}`);
    if (plan.nothing) return 0;
    if (options.apply) {
      // The plan header (the pins, the upgrade) belongs to the plan; a write says what it did, then what is left to act on.
      const applied = renderApplied(plan, { upgrade });
      for (const line of applyPlan(plan, { cwd })) out(`${line}\n`);
      if (applied.after.length > 0) out(`${applied.after.join("\n")}\n`);
      out("Review `git status`, then commit. Nothing was committed.\n");
      // The converted file has no identity: without the variable the bot would log in as the release default.
      const login = conversion?.action === "convert" ? conversion.declaredLogin : undefined;
      if (typeof login === "string" && login !== RELEASE_DEFAULTS.identities.master.login) {
        out(`Set the repository variable so the bot login stays ${login}: gh variable set FACTORY_APP_SLUG --body ${login.replace(/\[bot\]$/, "")}\n`);
      }
    } else {
      out("\nThis was a plan. Re-run with --apply to write and delete these files locally.\n");
    }
    return 0;
  } finally {
    source.dispose?.();
  }
}

export default main;
