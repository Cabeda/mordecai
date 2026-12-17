/**
 * `mordecai sync [--check] [--dry-run] [--upgrade TAG] [--forge github|gitlab]
 *                [--sha SHA] [--runtime PATH] [--no-verify-pin] [--ci-workflow NAME] [--release-workflow NAME] [--yes]
 *                [--migrate [--apply] [--from TAG|SHA]]`
 *
 * Regenerates the forge caller from factory.yaml, prints the diff, and writes
 * the file unless --check or --dry-run. Exit codes: 0 ok, 1 drift under
 * --check, 2 usage or generation error.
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
import { customExpertWarnings, findConfig, legacyConfigFrom, loadConfig, missingInstructionFiles } from "../config.mjs";
import { parseSimpleYaml } from "../factory-yaml.mjs";
import { normalizeConfig } from "../modules.mjs";
import { ConversionRefused, classify, convertLegacy, equivalenceDifferences } from "./convert.mjs";
import { applyPlan, createGitSource, planMigration, renderPlan } from "./migrate.mjs";
import { TAG, callableFiles, choosePin, defaultFetch, releaseTagOf, resolveTag } from "./pin.mjs";
import { COMMIT as SHA, defaultGit } from "./release.mjs";

const USAGE = `Usage: mordecai sync [options]

  --check                   exit 1 and print the diff when the generated file is out of date
                            (exit 2, with the diff, when the file would also drop a module and --yes is absent).
                            With --sha or --upgrade it regenerates with that pin, so a file that pins another commit is drift;
                            without either it validates consistency only: the file against factory.yaml and the pin it records
  --dry-run                 print the diff, write nothing (same exit 2 and diff for a module that would be dropped)
  --forge github|gitlab     default: detected from \`git remote get-url origin\`
  --upgrade TAG             pin the Mordecai release TAG (resolved to a commit SHA); refuses an older release than the current pin
  --allow-downgrade         with --upgrade or --sha: allow a commit older than the current pin
  --sha SHA                 pin this commit (no tag lookup; with --migrate also pass --runtime to stay offline).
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

Without a pin in the file, --sha or --upgrade, sync pins the newest vX.Y.Z release that accepts workflow_call
(it looks through the newest five; none qualifies yet: pin a commit with --sha).
Every pin is checked for workflow_call: with --runtime in that checkout, otherwise on raw.githubusercontent.com.
`;

const BOOLEAN_FLAGS = new Set(["--check", "--dry-run", "--migrate", "--apply", "--force", "--yes", "--allow-downgrade", "--no-verify-pin", "--help"]);
const VALUE_FLAGS = new Set(["--forge", "--upgrade", "--sha", "--runtime", "--from", "--ci-workflow", "--release-workflow"]);

/** A mistake in the flags themselves (unknown, no value, a bad combination): the message is followed by the usage block. */
class UsageError extends Error {}

/** A flag with a value that cannot be used (a bad --sha, tag or forge): the message alone says what to fix. */
class ValueError extends Error {}

export function parseArgs(argv) {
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
      else options[flag.slice(2)] = value;
    } else {
      throw new UsageError(`unknown option ${arg}`);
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
  if (options.apply && !options.migrate) {
    throw new UsageError("--apply only exists with --migrate. GitLab pipeline schedules are not created by sync; run the printed glab commands yourself.");
  }
  if (options.from && !options.migrate) throw new UsageError("--from only applies with --migrate");
  if (options.allowDowngrade && options.upgrade === undefined && options.sha === undefined) throw new UsageError("--allow-downgrade only applies with --upgrade or --sha");
  if (options.check && options.migrate) throw new UsageError("--check cannot be combined with --migrate");
  if (options.upgrade !== undefined && options.migrate) throw new UsageError("--upgrade cannot be combined with --migrate");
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
 */
function convertConfiguration({ file, text, raw }) {
  let converted;
  try {
    converted = convertLegacy(raw);
  } catch (error) {
    if (!(error instanceof ConversionRefused)) throw error;
    const { modules } = legacyConfigFrom(raw, {});
    const refusal = error.issues.map((issue) => `${issue.path}: ${issue.message}`);
    return { modules, conversion: { file, notes: [], action: "refused", refusal } };
  }
  const config = normalizeConfig(parseSimpleYaml(converted.yaml));
  const differences = equivalenceDifferences(legacyConfigFrom(raw, {}), config);
  const warnings = [...converted.warnings];
  if (extname(file) !== ".json" && /^\s*#|\s#/m.test(text)) warnings.push("comments are not carried over; git history keeps them");
  return {
    modules: config.modules,
    conversion: {
      file, notes: [], action: "convert", yaml: converted.yaml, warnings, differences,
      text: extname(file) === ".json" ? `${JSON.stringify(parseSimpleYaml(converted.yaml), null, 2)}\n` : converted.yaml,
    },
  };
}

/**
 * Never falls back to the Mordecai checkout's own factory.yaml: a missing file is an error.
 * `migrate` reads a legacy-shaped file that has `modules:` as the version 1 file it was meant to be, and converts a
 * legacy file (one the plan then writes as version 1). A test that supplies its own `io.loadConfig` converts nothing.
 */
async function loadModules(io, cwd, err, { migrate = false } = {}) {
  if (migrate && !io.loadConfig) {
    const found = findConfig(undefined, processEnv, { cwdOnly: true, cwd });
    let text;
    let raw;
    try {
      text = readFileSync(found, "utf8");
      raw = extname(found).toLowerCase() === ".json" ? JSON.parse(text) : parseSimpleYaml(text);
    } catch (error) {
      throw new Error(`Cannot read ${found}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (["legacy", "mixed"].includes(classify(raw))) return convertConfiguration({ file: found, text, raw });
  }
  const load = io.loadConfig ?? ((dir) => {
    const found = findConfig(undefined, processEnv, { cwdOnly: true, cwd: dir });
    try {
      return loadConfig(found, processEnv, { convertModulesWithoutVersion: migrate });
    } catch (error) {
      throw new Error(`Cannot read ${found}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const config = load(cwd, { migrate });
  if (!config?.modules) throw new Error("factory.yaml did not produce config.modules; update Mordecai (config loader without module support)");
  const missing = missingInstructionFiles(config, cwd);
  if (missing.length > 0) throw new Error(missing.join("\n"));
  for (const message of customExpertWarnings(config)) err(`warning: ${message}\n`);
  const versionless = (config.conversion ?? []).length > 0;
  return {
    modules: config.modules,
    conversion: versionless ? { file: config.configFile, notes: config.conversion, action: "add-version" } : null,
  };
}

/** Copied `factory-*.yml` workflows (any a module's caller would replace) in the repository. */
function copiedWorkflows(cwd) {
  const names = new Set(Object.values(MODULE_WORKFLOWS).flatMap((definitions) => definitions.map((definition) => definition.file)));
  return [...names].filter((name) => existsSync(join(cwd, ".github/workflows", name))).sort();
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
    if (options.migrate && forge !== "github") throw new UsageError("--migrate only applies to GitHub workflows");
    const { modules, conversion } = await loadModules(io, cwd, err, { migrate: options.migrate === true });
    if (forge === "github" && !options.migrate) {
      const copies = copiedWorkflows(cwd);
      if (copies.length > 0) {
        const message =
          `Found copied Mordecai workflows (${copies.join(", ")}). Writing mordecai.yml next to them would run reviews and delivery twice. ` +
          "Run `mordecai sync --migrate` to replace them, or pass --force.";
        if (!options.force && !options.check && !options.dryRun) throw new Error(message);
        if (!options.force) err(`warning: ${message}\n`);
      }
    }
    const path = forge === "github" ? GITHUB_WORKFLOW_PATH : GITLAB_CI_PATH;
    const file = join(cwd, path);
    const current = readIfExists(file);
    const existing = readExisting(current, forge);
    const repository = existing.repository ?? DEFAULT_REPOSITORY;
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
      if (diff) {
        out(diff);
        err(`${path} is out of date. Run \`mordecai sync\` and commit the result.\n`);
        code = 1;
      } else {
        out(`${path} is up to date.\n`);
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
  if (sha !== pin.sha) {
    notes.push(`Applying this also upgrades from ${fromTag ?? sha.slice(0, 12)} to ${pin.tag ?? pin.sha.slice(0, 12)}.`);
  }
  const source =
    io.migrateSource ??
    createGitSource({ runtime: options.runtime, repository, sha, run: io.run });
  try {
    const plan = await planMigration({
      cwd, generated, modules, readUpstream: (name) => source.read(name),
      compared: options.from ? "the --from ref" : "the compared ref", conversion,
    });
    out(renderPlan(plan, { notes }));
    if (options.apply && plan.blocked) throw new Error(`nothing was changed. ${plan.blocked}`);
    if (plan.nothing) return 0;
    if (options.apply) {
      for (const line of applyPlan(plan, { cwd })) out(`${line}\n`);
      out("Review `git status`, then commit. Nothing was committed.\n");
    } else if (!plan.blocked) {
      out("\nThis was a plan. Re-run with --apply to write and delete these files locally.\n");
    }
    return 0;
  } finally {
    source.dispose?.();
  }
}

export default main;
