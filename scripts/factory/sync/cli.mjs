/**
 * `mordecai sync [--check] [--dry-run] [--upgrade TAG] [--forge github|gitlab]
 *                [--sha SHA] [--ci-workflow NAME] [--release-workflow NAME] [--yes]
 *                [--migrate [--apply] [--runtime PATH] [--from TAG|SHA]]`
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
import { customExpertWarnings, findConfig, loadConfig, missingInstructionFiles } from "../config.mjs";
import { applyPlan, createGitSource, planMigration, renderPlan } from "./migrate.mjs";
import { COMMIT as SHA, defaultGit, newestRelease } from "./release.mjs";


const USAGE = `Usage: mordecai sync [options]

  --check                   exit 1 and print the diff when the generated file is out of date
  --dry-run                 print the diff, write nothing
  --forge github|gitlab     default: detected from \`git remote get-url origin\`
  --upgrade TAG             pin the Mordecai release TAG (resolved to a commit SHA); refuses an older release than the current pin
  --allow-downgrade         with --upgrade: allow a release older than the current pin
  --sha SHA                 pin this commit (no tag lookup; with --migrate also pass --runtime to stay offline)
  --ci-workflow NAME        name of your CI workflow, for the delivery heartbeat (repeatable)
  --release-workflow NAME   name of your release workflow, for operations (repeatable)
  --runtime PATH            a Mordecai checkout: tags (--upgrade, --from, the newest release) resolve there before the network
  --force                   write mordecai.yml even though copied factory-*.yml workflows exist
  --yes                     write even though modules enabled in the current mordecai.yml are no longer enabled in factory.yaml
  --migrate                 plan the move from copied factory-*.yml workflows
    --apply                 with --migrate: write the caller and delete identical copies
    --from TAG|SHA          with --migrate: the Mordecai ref the copies were taken from (default: compare against the pin)

Without a pin in the file, --sha or --upgrade, sync pins the newest vX.Y.Z release.
`;

const TAG = /^[A-Za-z0-9._-]+$/;
const BOOLEAN_FLAGS = new Set(["--check", "--dry-run", "--migrate", "--apply", "--force", "--yes", "--allow-downgrade", "--help"]);
const VALUE_FLAGS = new Set(["--forge", "--upgrade", "--sha", "--runtime", "--from", "--ci-workflow", "--release-workflow"]);

class UsageError extends Error {}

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
  if (options.forge !== undefined && !["github", "gitlab"].includes(options.forge)) throw new UsageError("--forge must be github or gitlab");
  if (options.sha !== undefined && !SHA.test(options.sha)) throw new UsageError("--sha must be a full 40-character commit SHA");
  if (options.upgrade !== undefined && !TAG.test(options.upgrade)) throw new UsageError(`--upgrade is not a valid tag: ${options.upgrade}`);
  if (options.apply && !options.migrate) {
    throw new UsageError("--apply only exists with --migrate. GitLab pipeline schedules are not created by sync; run the printed glab commands yourself.");
  }
  if (options.from && !options.migrate) throw new UsageError("--from only applies with --migrate");
  if (options.allowDowngrade && options.upgrade === undefined) throw new UsageError("--allow-downgrade only applies with --upgrade");
  if (options.check && options.migrate) throw new UsageError("--check cannot be combined with --migrate");
  if (options.upgrade !== undefined && options.migrate) throw new UsageError("--upgrade cannot be combined with --migrate");
  return options;
}

/**
 * Commit that `tag` points at. A `--runtime` checkout answers first, so a tag
 * the user already has never needs the network; then the peeled tag object on
 * the remote, then the ref itself.
 */
function resolveTag(git, repository, tag, runtime, hint = "pass --sha to pin a commit without network access") {
  if (runtime) {
    const local = git(["-C", runtime, "rev-parse", "--verify", `refs/tags/${tag}^{commit}`]);
    const sha = local.stdout.trim();
    if (local.status === 0 && SHA.test(sha)) return sha;
  }
  const url = `https://github.com/${repository}`;
  for (const ref of [`refs/tags/${tag}^{}`, `refs/tags/${tag}`]) {
    const result = git(["ls-remote", url, ref]);
    if (result.status !== 0) throw new Error(`git ls-remote ${url} failed: ${result.stderr.trim() || `exit ${result.status}`}`);
    const hit = result.stdout.split("\n").map((line) => line.split("\t")).find(([sha, name]) => SHA.test(sha ?? "") && name === ref);
    if (hit) return hit[0];
  }
  throw new Error(`tag ${tag} was not found in ${repository}; ${hint}`);
}

/** Highest vX.Y.Z first; other tags after, in name order. */
function bySemverDescending(tags) {
  const semver = (tag) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(Number);
  return [...tags].sort((a, b) => {
    const [x, y] = [semver(a), semver(b)];
    if (x && y) return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    if (x || y) return x ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** A tag in the `--runtime` checkout that points at `sha`; the highest semver wins. */
function tagPointingAt(git, runtime, sha, preferred) {
  const result = git(["-C", runtime, "tag", "--points-at", sha]);
  if (result.status !== 0) return undefined;
  const tags = result.stdout.split("\n").map((line) => line.trim()).filter((tag) => TAG.test(tag));
  if (preferred && tags.includes(preferred)) return preferred;
  return bySemverDescending(tags)[0];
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

/**
 * The commit to pin and the tag the `# <tag>` comment names. A comment must
 * name a tag that points at the pinned commit: a tag is kept only when its
 * commit is known (resolved from it, or unchanged in the existing file), and
 * with `--runtime` it is always looked up there. Otherwise there is no comment.
 */
function resolvePin(options, existing, git, io, err) {
  const repository = existing.repository ?? DEFAULT_REPOSITORY;
  const verified = (sha) => {
    if (options.runtime) {
      if (git(["-C", options.runtime, "cat-file", "-e", `${sha}^{commit}`]).status !== 0) {
        throw new Error(`--sha ${sha} is not a commit in --runtime ${options.runtime}`);
      }
    } else {
      err(`note: --sha ${sha} was not verified locally; pass --runtime PATH to check it\n`);
    }
  };
  if (options.upgrade) {
    // The caller says which commit the tag is; with a checkout we can check it.
    if (options.sha && options.runtime) verified(options.sha);
    const sha = options.sha ?? resolveTag(git, repository, options.upgrade, options.runtime);
    if (!options.allowDowngrade) refuseDowngrade({ git, options, existing, sha, err });
    return { ...existing, tag: options.upgrade, sha };
  }
  let sha;
  let tag;
  if (options.sha) {
    verified(options.sha);
    sha = options.sha;
    tag = sha === existing.sha ? existing.tag : undefined;
  } else if (existing.sha) {
    ({ sha, tag } = existing);
  } else {
    // Never package.json: its version is not kept in step with the release tags.
    const release = (io.newestRelease ?? newestRelease)({ git, repository, runtime: options.runtime });
    err(`pinning ${release.tag} (newest release)\n`);
    ({ tag, sha } = release);
  }
  if (options.runtime && (options.sha || existing.sha)) tag = tagPointingAt(git, options.runtime, sha, tag);
  return { ...existing, sha, tag };
}

/**
 * The generated caller only works against a release whose workflows accept
 * `workflow_call`; older releases (everything before modular adoption) don't.
 * With a checkout, refuse such a pin. Without one, say it was not checked.
 */
function assertCallable({ git, runtime, pin, modules, err }) {
  const files = [...new Set(Object.entries(MODULE_WORKFLOWS)
    .filter(([name]) => modules[name]?.enabled === true || (name === "pullRequestReview" && modules.delivery?.enabled === true))
    .flatMap(([, definitions]) => definitions.map((definition) => definition.file)))];
  const label = pin.tag ? `${pin.tag} (${pin.sha})` : pin.sha;
  if (!runtime) {
    err(`note: could not check that ${label} accepts workflow_call; pass --runtime PATH to check it\n`);
    return;
  }
  const missing = files.filter((file) => {
    const shown = git(["-C", runtime, "show", `${pin.sha}:.github/workflows/${file}`]);
    return shown.status !== 0 || !/^\s{2}workflow_call:/m.test(String(shown.stdout ?? ""));
  });
  if (missing.length) {
    throw new Error(`${label} predates callable workflows (${missing.join(", ")} lack workflow_call); pin a release that includes them with --upgrade TAG or --sha SHA`);
  }
}

/**
 * `--upgrade TAG` must not move the pin back by accident. The commit is older
 * when it is an ancestor of the commit pinned today; that needs a checkout that has both.
 */
function refuseDowngrade({ git, options, existing, sha, err }) {
  if (!existing.sha || existing.sha === sha) return;
  const skip = (why) => err(`note: could not check whether ${options.upgrade} is older than the current pin (${why}); pass --runtime PATH to check it\n`);
  if (!options.runtime) return skip("no --runtime checkout");
  const has = (commit) => git(["-C", options.runtime, "cat-file", "-e", `${commit}^{commit}`]).status === 0;
  if (!has(existing.sha) || !has(sha)) return skip(`--runtime ${options.runtime} lacks one of the commits`);
  // Exit 0: the new commit is an ancestor of the pinned one. Exit 1: it is not. Anything else: git could not tell.
  const ancestry = git(["-C", options.runtime, "merge-base", "--is-ancestor", sha, existing.sha]);
  if (ancestry.status === 0) {
    throw new Error(`${options.upgrade} (${sha}) is older than the current pin ${existing.sha}; pass --allow-downgrade to move back`);
  }
  if (ancestry.status !== 1) skip(`git merge-base failed: ${ancestry.stderr.trim() || `exit ${ancestry.status}`}`);
}

function detectForge(git, cwd) {
  const remote = git(["remote", "get-url", "origin"], { cwd });
  return remote.status === 0 && /gitlab/i.test(remote.stdout) ? "gitlab" : "github";
}

/**
 * Never falls back to the Mordecai checkout's own factory.yaml: a missing file is an error.
 * `migrate` reads a legacy-shaped file that has `modules:` as the version 1 file it was meant to be.
 */
async function loadModules(io, cwd, err, { migrate = false } = {}) {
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
  return { modules: config.modules, conversion: config.conversion ?? [], configFile: config.configFile };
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
    const { modules, conversion, configFile } = await loadModules(io, cwd, err, { migrate: options.migrate === true });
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
    const pin = resolvePin(options, existing, git, io, err);
    if (forge === "github") assertCallable({ git, runtime: options.runtime, pin, modules, err });
    if (forge === "github" && modules.delivery?.enabled === true && options.ci.length === 0 && existing.ci === undefined) {
      err(`warning: assuming your CI workflow is named ${DEFAULT_CI_WORKFLOWS.map((name) => `"${name}"`).join(", ")}; pass --ci-workflow NAME if it differs (delivery's heartbeat listens for it)\n`);
    }

    let text;
    if (forge === "github") {
      const report = githubWorkflowReport(modules, {
        repository: pin.repository,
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
    const nowEnabled = text.match(/^# Modules: (.+)$/m)?.[1].split(",").map((name) => name.trim()) ?? [];
    const removed = (existing.modules ?? []).filter((name) => !nowEnabled.includes(name));
    for (const name of removed) {
      err(`warning: ${name} is enabled in ${path} but not in factory.yaml; this sync removes it\n`);
    }
    const writes = !options.check && !options.dryRun && (!options.migrate || options.apply === true);
    if (removed.length > 0 && writes && !options.yes) {
      throw new Error(`nothing was written. Pass --yes to remove ${removed.join(", ")}, or enable ${removed.length === 1 ? "it" : "them"} in factory.yaml.`);
    }

    if (options.migrate) return await migrate({ options, io, cwd, out, git, modules, pin, conversion: { notes: conversion, file: configFile }, generated: { path, text } });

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
    : resolveTag(git, repository, from, options.runtime,
      "pass --runtime PATH (a Mordecai checkout that has the tag) or give the commit as --from SHA");
  const fromTag = SHA.test(from)
    ? (options.runtime ? tagPointingAt(git, options.runtime, sha) : undefined) ?? (sha === pin.sha ? pin.tag : undefined)
    : from;
  // Without --from nobody said where the copies came from: say what they were compared against, no more.
  const notes = options.from
    ? [`Caller pins ${pin.sha} (${pin.tag ?? "untagged"}); copies were taken from ${from}`]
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
    if (options.apply) {
      for (const line of applyPlan(plan, { cwd })) out(`${line}\n`);
      out("Review `git status`, then commit. Nothing was committed.\n");
    } else {
      out("\nThis was a plan. Re-run with --apply to write and delete these files locally.\n");
    }
    return 0;
  } finally {
    source.dispose?.();
  }
}

export default main;
