/**
 * `mordecai sync [--check] [--dry-run] [--upgrade TAG] [--forge github|gitlab]
 *                [--sha SHA] [--runtime PATH] [--no-verify-pin] [--ci-workflow NAME] [--release-workflow NAME] [--yes]`
 *
 * Regenerates the forge caller from factory.yaml, prints the diff, and writes
 * the file unless --check or --dry-run. Exit codes: 0 ok, 1 drift under
 * --check, 2 usage or generation error.
 *
 * `io` exists so tests run offline: every side effect (config, git, network,
 * output) can be replaced.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { env as processEnv } from "node:process";
import { fileURLToPath } from "node:url";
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
  isWorkflowModuleEnabled,
  gitlabCi,
  gitlabScheduleCommands,
  gitlabSchedules,
} from "./generate.mjs";
import { configFileWarnings, configLoadMessage, customExpertWarnings, findConfig, loadConfig } from "../config.mjs";
import { didYouMean } from "../cli/flags.mjs";
import { TAG, callableFiles, choosePin, defaultFetch } from "./pin.mjs";
import { cliRelease, defaultGit, releaseMismatch } from "./release.mjs";

const GITHUB_WORKFLOW_DIR = ".github/workflows";
const RUNTIME_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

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
  --runtime PATH            a Mordecai checkout: --upgrade tags resolve there (never on the network), and the pin is
                            checked for workflow_call there; the newest release comes from its tags when it has any
  --no-verify-pin           do not check that the pinned commit accepts workflow_call (a note is printed instead)
  --force                   write mordecai.yml even though copied factory-*.yml workflows exist
  --yes                     write even though modules enabled in the current mordecai.yml are no longer enabled in factory.yaml

Without a pin in the file, --sha or --upgrade, sync pins the newest vX.Y.Z release that accepts workflow_call
(it looks through the newest five; if none does, pass --sha).
Every pin is checked for workflow_call: with --runtime in that checkout, otherwise on raw.githubusercontent.com.

Examples:
  mordecai sync --sha <commit> --runtime PATH
  mordecai sync --check --sha <commit> --runtime PATH
`;

const BOOLEAN_FLAGS = new Set(["--check", "--dry-run", "--force", "--yes", "--allow-downgrade", "--no-verify-pin", "--help"]);
const VALUE_FLAGS = new Set(["--forge", "--upgrade", "--runtime-ref", "--sha", "--runtime", "--ci-workflow", "--release-workflow"]);

/** A mistake in the flags themselves (unknown, no value, a bad combination): the message is followed by the usage block. */
class UsageError extends Error {}

/** A flag with a value that cannot be used (a bad --sha, tag or forge): the message alone says what to fix. */
class ValueError extends Error {}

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
  if (options.upgrade !== undefined && !TAG.test(options.upgrade)) throw new ValueError(`--upgrade is not a valid tag: ${options.upgrade}`);
  if (options.allowDowngrade && options.upgrade === undefined && options.sha === undefined) throw new UsageError("--allow-downgrade only applies with --upgrade or --sha");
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
 * Never falls back to the Mordecai checkout's own factory.yaml: a missing file is an error.
 * Returns the `modules` view the generators read and the runtime repository the file names, if any.
 */
async function loadModules(io, cwd, err) {
  const env = io.env ?? processEnv;
  const load = io.loadConfig ?? ((dir) => {
    const found = findConfig(undefined, env, { cwdOnly: true, cwd: dir });
    try {
      return loadConfig(found, env);
    } catch (error) {
      throw new Error(configLoadMessage(found, error));
    }
  });
  const config = load(cwd);
  if (!config?.modules) throw new Error("factory.yaml did not produce config.modules; update Mordecai (config loader without module support)");
  for (const message of customExpertWarnings(config)) err(`warning: ${message}\n`);
  if (!io.loadConfig) {
    for (const message of configFileWarnings(findConfig(undefined, env, { cwdOnly: true, cwd }))) err(`warning: ${message}\n`);
  }
  return { modules: config.modules, runtimeRepository: config.runtime?.repository };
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
      if (isWorkflowModuleEnabled(modules, module)) {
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
 * The refusal for copied workflows of enabled modules: they would run next to mordecai.yml. Delete them, or say
 * (--force) that they are meant to stay.
 */
function duplicateMessage({ copies }) {
  const owning = new Set(copies.duplicates.map((file) => copies.owners.get(file)));
  const twice = listOf(Object.keys(MODULE_WORKFLOWS).filter((module) => owning.has(module)));
  return `Found copied Mordecai workflows (${copies.duplicates.join(", ")}). Writing mordecai.yml next to them would run ${twice} twice. ` +
    `Delete the copies (${copies.duplicates.map((file) => `git rm ${GITHUB_WORKFLOW_DIR}/${file}`).join("; ")}), then run \`mordecai sync\` again, or pass --force to keep them.`;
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
    const { modules, runtimeRepository } = await loadModules(io, cwd, err);
    const path = forge === "github" ? GITHUB_WORKFLOW_PATH : GITLAB_CI_PATH;
    const file = join(cwd, path);
    const current = readIfExists(file);
    const existing = readExisting(current, forge);
    // `runtime.repository` names a mirror of the runtime repository; otherwise the file's own pin, else the canonical one.
    const repository = runtimeRepository ?? existing.repository ?? DEFAULT_REPOSITORY;
    const cli = io.cliRelease ?? cliRelease(RUNTIME_ROOT);
    let duplicates = [];
    if (forge === "github") {
      const copies = copiedWorkflows(cwd, modules);
      duplicates = copies.duplicates;
      // A copy of a module factory.yaml does not enable is not a duplicate: it is the only thing running that module.
      for (const { module, files } of copies.running) {
        err(`note: ${files.join(", ")} still ${files.length === 1 ? "runs" : "run"} on ${files.length === 1 ? "its" : "their"} own triggers (module ${module} is not enabled)\n`);
      }
      if (copies.duplicates.length > 0 && !options.force) {
        const message = duplicateMessage({ copies });
        if (!options.check && !options.dryRun) throw new Error(message);
        err(`warning: ${message}\n`);
      }
    }
    const chosen = io.verifiedPin ?? await choosePin({
      options, existing, git, err, repository, cli,
      fetch: io.fetch ?? defaultFetch,
      files: forge === "github" ? callableFiles(modules) : null,
    });
    const pin = { ...existing, ...chosen };
    const mismatch = releaseMismatch(cli, pin);
    if (mismatch) throw new Error(mismatch);
    if (forge === "github" && modules.delivery?.enabled === true && options.ci.length === 0 && existing.ci === undefined) {
      err(`warning: assuming your CI workflow is named ${DEFAULT_CI_WORKFLOWS.map((name) => `"${name}"`).join(", ")}; pass --ci-workflow NAME if it differs (delivery's heartbeat listens for it)\n`);
    }

    let text = null;
    if (forge === "github") {
      const report = githubWorkflowReport(modules, {
        repository,
        sha: pin.sha,
        tag: pin.tag,
        ci: options.ci.length > 0 ? options.ci : (existing.ci ?? DEFAULT_CI_WORKFLOWS),
        release: options.release.length > 0 ? options.release : (existing.release ?? DEFAULT_RELEASE_WORKFLOWS),
      });
      text = report.text;
      for (const note of report.notes) err(`note: ${note}\n`);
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
    // A name the file lists that is no module today (an older release's name for one) is not a module this sync removes.
    const removed = text === null ? [] : (existing.modules ?? []).filter((name) => name in MODULE_WORKFLOWS && !nowEnabled.includes(name));
    for (const name of removed) {
      err(`warning: ${name} is enabled in ${path} but not in factory.yaml; this sync removes it\n`);
    }
    // Preview and check runs say the same thing a write would: the removal is refused until --yes.
    // --check and --dry-run still show the diff, so the refusal can be judged.
    if (removed.length > 0 && !options.yes) {
      if (options.check || options.dryRun) {
        const preview = unifiedDiff(current ?? "", text, { oldLabel: current === null ? "/dev/null" : `a/${path}`, newLabel: `b/${path}` });
        if (preview) out(preview);
      }
      throw new Error(`nothing was written. Pass --yes to remove ${removed.join(", ")}, or enable ${removed.length === 1 ? "it" : "them"} in factory.yaml.`);
    }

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

export default main;
