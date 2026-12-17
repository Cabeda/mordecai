/**
 * `mordecai sync --migrate`: move a consumer from copied `factory-*.yml`
 * workflows to the generated `mordecai.yml` caller.
 *
 * A copied workflow that is byte-identical to the one at the Mordecai ref it
 * was copied from carries no local decision, so it is safe to delete once the
 * caller replaces it. A modified copy is kept and listed: only the maintainer
 * knows whether the change should survive. The plan never commits anything.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { diffStat, unifiedDiff } from "./diff.mjs";
import { MODULE_WORKFLOWS } from "./generate.mjs";
import { defaultGit } from "./release.mjs";

const COPY = /^factory-[A-Za-z0-9._-]+\.ya?ml$/;
const WORKFLOWS_DIR = ".github/workflows";

/** Which module owns each Mordecai workflow file. */
function fileOwners() {
  const owners = new Map();
  for (const [module, definitions] of Object.entries(MODULE_WORKFLOWS)) {
    for (const definition of definitions) owners.set(definition.file, module);
  }
  return owners;
}

const defaultRun = defaultGit;

/**
 * Reads files as they were at a Mordecai commit via `git show`. With
 * `runtime` it reads that checkout; otherwise it fetches the one commit into
 * a temporary repository. `dispose()` removes the temporary one.
 */
export function createGitSource({ runtime, repository, sha, run = defaultRun }) {
  let directory = runtime;
  let temporary = null;
  const prepare = () => {
    if (directory) return;
    temporary = mkdtempSync(join(tmpdir(), "mordecai-sync-"));
    directory = temporary;
    for (const args of [
      ["init", "--quiet"],
      ["fetch", "--quiet", "--depth", "1", `https://github.com/${repository}.git`, sha],
    ]) {
      const result = run(args, { cwd: directory });
      if (result.status !== 0) throw new Error(`git ${args[0]} failed while fetching ${repository}@${sha}: ${result.stderr.trim()}`);
    }
  };
  return {
    async read(file) {
      prepare();
      const commit = run(["-C", directory, "cat-file", "-e", `${sha}^{commit}`]);
      if (commit.status !== 0) throw new Error(`commit ${sha} is not in the Mordecai checkout ${directory}`);
      const spec = `${sha}:${WORKFLOWS_DIR}/${file}`;
      if (run(["-C", directory, "cat-file", "-e", spec]).status !== 0) return null;
      const shown = run(["-C", directory, "show", spec]);
      if (shown.status !== 0) throw new Error(`git show ${spec} failed: ${shown.stderr.trim()}`);
      return shown.stdout;
    },
    dispose() {
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    },
  };
}

/**
 * @param {object} input
 * @param {string} input.cwd consumer repository root
 * @param {{ path: string, text: string | null }} input.generated the caller `sync` would write (null when it could not be generated)
 * @param {object} input.modules the Modules object
 * @param {(file: string) => Promise<string | null>} input.readUpstream the file at the compared ref
 * @param {string} [input.compared] how the plan names that ref: "the --from ref", or "the compared ref" when --from was not given
 * @param {{ notes: string[], file?: string, blocked?: boolean }} [input.conversion] changes the migration makes to the configuration file itself;
 *   `blocked`: the file mixes legacy keys with modules:, so --apply must not touch it
 */
export async function planMigration({ cwd, generated, modules, readUpstream, compared = "the compared ref", conversion }) {
  const owners = fileOwners();
  const directory = join(cwd, WORKFLOWS_DIR);
  const copies = existsSync(directory) ? readdirSync(directory).filter((name) => COPY.test(name)).sort() : [];
  const items = [];
  for (const file of copies) {
    const local = readFileSync(join(directory, file), "utf8");
    const upstream = await readUpstream(file);
    const owner = owners.get(file) ?? null;
    const covered = owner !== null && modules[owner]?.enabled === true;
    const base = { file, path: `${WORKFLOWS_DIR}/${file}`, module: owner };
    if (upstream === null) {
      items.push({ ...base, status: "unknown", action: "keep", reason: `not present in Mordecai at ${compared}` });
    } else if (upstream === local) {
      items.push(
        covered
          ? { ...base, status: "identical", action: "delete", reason: `replaced by the ${owner} job in mordecai.yml` }
          : {
              ...base,
              status: "identical",
              action: "keep",
              reason:
                owner === null
                  ? "no module replaces this workflow"
                  : `module ${owner} is disabled in factory.yaml; deleting this copy would stop it`,
            },
      );
    } else {
      const stat = diffStat(upstream, local);
      items.push({
        ...base,
        status: "modified",
        action: "keep",
        reason: `locally modified (+${stat.added} -${stat.removed} lines against ${compared})`,
        stat,
        diff: unifiedDiff(upstream, local, { oldLabel: `mordecai/${file}`, newLabel: `local/${file}` }),
      });
    }
  }
  const target = join(cwd, generated.path);
  const current = existsSync(target) ? readFileSync(target, "utf8") : null;
  // The file has modules: but no version: 1. It is converted by adding the key, unless it also has legacy keys:
  // then adding version: 1 would turn them into errors, and only its owner knows which side to keep.
  const versionless = conversion?.notes?.length > 0 && conversion.file && conversion.blocked !== true;
  return {
    compared,
    notes: conversion?.notes ?? [],
    blocked: conversion?.blocked === true ? conversion.notes[0] : null,
    configuration: versionless ? { path: relative(cwd, conversion.file) || conversion.file, action: "add-version" } : null,
    workflow: {
      path: generated.path,
      text: generated.text,
      // Blocked: the file mixes legacy keys with modules:, so the caller cannot be generated until its owner fixes it.
      action: conversion?.blocked === true ? "blocked" : current === null ? "add" : current === generated.text ? "unchanged" : "update",
    },
    items,
    needsDecision: items.filter((item) => item.action === "keep"),
  };
}

export function renderPlan(plan, { notes = [] } = {}) {
  // What is wrong with the configuration file comes first: everything below depends on it.
  const lines = ["Migration plan (nothing is committed):", ...plan.notes, ...notes, ""];
  if (plan.configuration) lines.push(`  update    ${plan.configuration.path}  (adds version: 1)`);
  lines.push(`  ${plan.workflow.action.padEnd(9)} ${plan.workflow.path}${plan.workflow.action === "blocked" ? " (fix factory.yaml first)" : ""}`);
  for (const item of plan.items.filter((entry) => entry.action === "delete")) {
    lines.push(`  delete    ${item.path}  (identical to ${plan.compared}; ${item.reason})`);
  }
  if (plan.items.length === 0) lines.push("", "No copied factory-*.yml workflows found.");
  if (plan.needsDecision.length > 0) {
    lines.push("", "Kept, needs your decision:");
    for (const item of plan.needsDecision) lines.push(`  keep      ${item.path}  (${item.reason})`);
  }
  return `${lines.join("\n")}\n`;
}

/** Write the caller and delete identical copies. Returns what it did. */
export function applyPlan(plan, { cwd }) {
  const done = [];
  if (plan.configuration) {
    const target = join(cwd, plan.configuration.path);
    const text = readFileSync(target, "utf8");
    // JSON: version first, two-space indent, trailing newline. YAML: one line on top keeps the author's comments and layout.
    writeFileSync(target, target.endsWith(".json") ? `${JSON.stringify({ version: 1, ...JSON.parse(text) }, null, 2)}\n` : `version: 1\n${text}`);
    done.push(`updated ${plan.configuration.path} (added version: 1)`);
  }
  if (plan.workflow.action !== "unchanged") {
    const target = join(cwd, plan.workflow.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, plan.workflow.text);
    done.push(`${plan.workflow.action === "add" ? "wrote" : "updated"} ${plan.workflow.path}`);
  }
  for (const item of plan.items.filter((entry) => entry.action === "delete")) {
    rmSync(join(cwd, item.path));
    done.push(`deleted ${item.path}`);
  }
  return done;
}
