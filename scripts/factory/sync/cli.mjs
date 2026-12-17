/**
 * `mordecai sync [--check] [--dry-run] [--upgrade TAG] [--forge github|gitlab]
 *                [--sha SHA] [--ci-workflow NAME] [--release-workflow NAME]
 *                [--migrate [--apply] [--runtime PATH] [--from TAG|SHA]]`
 *
 * Regenerates the forge caller from factory.yaml, prints the diff, and writes
 * the file unless --check or --dry-run. Exit codes: 0 ok, 1 drift under
 * --check, 2 usage or generation error.
 *
 * `io` exists so tests run offline: every side effect (config, git, network,
 * output) can be replaced.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { unifiedDiff } from "./diff.mjs";
import {
  DEFAULT_CI_WORKFLOWS,
  DEFAULT_GITLAB_HOST,
  DEFAULT_GITLAB_PROJECT,
  DEFAULT_RELEASE_WORKFLOWS,
  DEFAULT_REPOSITORY,
  GITHUB_WORKFLOW_PATH,
  GITLAB_CI_PATH,
  githubWorkflowReport,
  gitlabCi,
  gitlabScheduleCommands,
  gitlabSchedules,
} from "./generate.mjs";
import { applyPlan, createGitSource, planMigration, renderPlan } from "./migrate.mjs";

const USAGE = `Usage: mordecai sync [options]

  --check                   exit 1 and print the diff when the generated file is out of date
  --dry-run                 print the diff, write nothing
  --forge github|gitlab     default: detected from \`git remote get-url origin\`
  --upgrade TAG             pin the Mordecai release TAG (resolved to a commit SHA)
  --sha SHA                 use this commit for the pin instead of resolving a tag (offline)
  --ci-workflow NAME        name of your CI workflow, for the delivery heartbeat (repeatable)
  --release-workflow NAME   name of your release workflow, for operations (repeatable)
  --migrate                 plan the move from copied factory-*.yml workflows
    --apply                 with --migrate: write the caller and delete identical copies
    --runtime PATH          with --migrate: a Mordecai checkout to read the pinned files from
    --from TAG|SHA          with --migrate: the Mordecai ref the copies were taken from (default: the pin)
`;

const SHA = /^[0-9a-f]{40}$/;
const TAG = /^[A-Za-z0-9._-]+$/;
const BOOLEAN_FLAGS = new Set(["--check", "--dry-run", "--migrate", "--apply", "--help"]);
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
  if ((options.runtime || options.from) && !options.migrate) throw new UsageError("--runtime and --from only apply with --migrate");
  if (options.check && options.migrate) throw new UsageError("--check cannot be combined with --migrate");
  if (options.upgrade !== undefined && options.migrate) throw new UsageError("--upgrade cannot be combined with --migrate");
  return options;
}

function defaultGit(args, options = {}) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function packageTag() {
  const manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  return `v${manifest.version}`;
}

/** Commit that `tag` points at: the peeled tag object first, then the ref itself. */
function resolveTag(git, repository, tag) {
  const url = `https://github.com/${repository}`;
  for (const ref of [`refs/tags/${tag}^{}`, `refs/tags/${tag}`]) {
    const result = git(["ls-remote", url, ref]);
    if (result.status !== 0) throw new Error(`git ls-remote ${url} failed: ${result.stderr.trim() || `exit ${result.status}`}`);
    const hit = result.stdout.split("\n").map((line) => line.split("\t")).find(([sha, name]) => SHA.test(sha ?? "") && name === ref);
    if (hit) return hit[0];
  }
  throw new Error(`tag ${tag} was not found in ${repository}; pass --sha to pin a commit without network access`);
}

/** Pin and generation options recorded in the file sync wrote last time. */
export function readExisting(text, forge) {
  if (text === null) return {};
  const found = {};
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

function resolvePin(options, existing, git, io) {
  const repository = existing.repository ?? DEFAULT_REPOSITORY;
  if (options.upgrade) {
    return { ...existing, tag: options.upgrade, sha: options.sha ?? resolveTag(git, repository, options.upgrade) };
  }
  if (existing.sha) return { ...existing, sha: options.sha ?? existing.sha };
  const tag = (io.packageTag ?? packageTag)();
  return { ...existing, tag, sha: options.sha ?? resolveTag(git, repository, tag) };
}

function detectForge(git, cwd) {
  const remote = git(["remote", "get-url", "origin"], { cwd });
  return remote.status === 0 && /gitlab/i.test(remote.stdout) ? "gitlab" : "github";
}

async function loadModules(io, cwd) {
  const load = io.loadConfig ?? (await import("../config.mjs")).loadConfig;
  const config = load(cwd);
  if (!config?.modules) throw new Error("factory.yaml did not produce config.modules; update Mordecai (config loader without module support)");
  return config.modules;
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
    const modules = await loadModules(io, cwd);
    const path = forge === "github" ? GITHUB_WORKFLOW_PATH : GITLAB_CI_PATH;
    const file = join(cwd, path);
    const current = readIfExists(file);
    const existing = readExisting(current, forge);
    const pin = resolvePin(options, existing, git, io);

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

    if (options.migrate) return await migrate({ options, io, cwd, out, git, modules, pin, generated: { path, text } });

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
      out(diff || `${path} is up to date.\n`);
    } else if (diff) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      out(diff);
      out(`wrote ${path}\n`);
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

async function migrate({ options, io, cwd, out, git, modules, pin, generated }) {
  const from = options.from ?? pin.sha;
  const sha = SHA.test(from) ? from : resolveTag(git, pin.repository ?? DEFAULT_REPOSITORY, from);
  const source =
    io.migrateSource ??
    createGitSource({ runtime: options.runtime, repository: pin.repository ?? DEFAULT_REPOSITORY, sha, run: io.run });
  try {
    const plan = await planMigration({ cwd, generated, modules, readUpstream: (name) => source.read(name) });
    out(renderPlan(plan));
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
