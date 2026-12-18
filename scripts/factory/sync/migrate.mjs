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

/** Which module owns each Mordecai workflow file, and the job of mordecai.yml that replaces it. */
function fileOwners() {
  const owners = new Map();
  for (const [module, definitions] of Object.entries(MODULE_WORKFLOWS)) {
    for (const definition of definitions) owners.set(definition.file, { module, job: definition.job });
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
 * @param {{ notes: string[], file?: string, action?: "add-version" | "convert" | "refused", text?: string, yaml?: string,
 *   warnings?: string[], differences?: string[], defaults?: string[], acceptedDefaults?: string[], refusal?: string[], hint?: string }} [input.conversion] what the migration does to the
 *   configuration file itself. `convert`: `text` is the whole converted file, `yaml` the same as YAML for display, `differences` where
 *   it would not behave like the legacy one; `refused`: version 1 cannot say what the file says (`refusal` names each key path).
 *   Both of the last two block --apply.
 */
export async function planMigration({ cwd, generated, modules, readUpstream, compared = "the compared ref", conversion }) {
  const owners = fileOwners();
  const directory = join(cwd, WORKFLOWS_DIR);
  const copies = existsSync(directory) ? readdirSync(directory).filter((name) => COPY.test(name)).sort() : [];
  const items = [];
  for (const file of copies) {
    const local = readFileSync(join(directory, file), "utf8");
    const upstream = await readUpstream(file);
    const owner = owners.get(file)?.module ?? null;
    const covered = owner !== null && modules[owner]?.enabled === true;
    const base = { file, path: `${WORKFLOWS_DIR}/${file}`, module: owner, covered };
    if (upstream === null) {
      items.push({ ...base, status: "unknown", action: "keep", reason: `not present in Mordecai at ${compared}` });
    } else if (upstream === local) {
      items.push(
        covered
          ? { ...base, status: "identical", action: "delete", reason: `replaced by the ${owners.get(file).job} job in mordecai.yml` }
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
  const configuration = conversion?.action
    ? {
        path: relative(cwd, conversion.file) || conversion.file,
        action: conversion.action,
        text: conversion.text,
        converted: conversion.yaml,
        warnings: conversion.warnings ?? [],
        differences: conversion.differences ?? [],
        defaults: conversion.defaults ?? [],
        acceptedDefaults: conversion.acceptedDefaults ?? [],
        refusal: conversion.refusal ?? [],
        hint: conversion.hint,
      }
    : null;
  // Nothing is written until the file is fixed: a refusal (what version 1 cannot say) or a difference (the converted file would behave otherwise).
  let blocked = null;
  if (configuration?.action === "refused") {
    blocked = `${configuration.path} cannot be converted to version 1: ${configuration.refusal.join("; ")}${configuration.hint ? `; ${configuration.hint}` : ""}`;
  } else if (configuration?.differences.length > 0) {
    blocked = `the converted ${configuration.path} does not behave like the legacy one (${configuration.differences.length} difference${configuration.differences.length === 1 ? "" : "s"} above)`;
  }
  const action = configuration?.action === "refused" ? "blocked" : current === null ? "add" : current === generated.text ? "unchanged" : "update";
  const workflow = { path: generated.path, text: generated.text, action };
  const nothing = configuration === null && blocked === null && action === "unchanged" && !items.some((item) => item.action === "delete");
  return {
    compared,
    notes: conversion?.notes ?? [],
    blocked,
    nothing,
    configuration,
    workflow,
    items,
    needsDecision: items.filter((item) => item.action === "keep"),
  };
}

/** A kept copy of an enabled module runs next to the job that replaces it: one warning per copy, the same in the plan and after a write. */
function twiceWarnings(plan) {
  return plan.needsDecision.filter((item) => item.covered).map((item) =>
    `warning: ${item.path} would run ${item.module} twice next to mordecai.yml. Choose one: move the copy's change into factory.yaml and delete the copy (git rm ${item.path}), or disable the module.`);
}

export function renderPlan(plan, { notes = [] } = {}) {
  // Nothing to do: say so, and only what was left alone. No pin notes, no upgrade, no apply.
  if (plan.nothing) {
    // Copies that are kept still run next to the caller: "nothing to migrate" would say the move is finished.
    const kept = plan.needsDecision.length;
    const lines = [kept > 0
      ? `Nothing to delete; ${kept} kept ${kept === 1 ? "copy still runs" : "copies still run"} alongside mordecai.yml`
      : "Nothing to migrate."];
    if (plan.items.length === 0) lines.push("No copied factory-*.yml workflows found.");
    if (plan.needsDecision.length > 0) {
      lines.push("", "Kept, needs your decision:");
      for (const item of plan.needsDecision) lines.push(`  keep      ${item.path}  (${item.reason})`);
      lines.push(...twiceWarnings(plan));
    }
    return `${lines.join("\n")}\n`;
  }
  // What is wrong with the configuration file comes first: everything below depends on it.
  const lines = ["Migration plan (nothing is committed):", ...plan.notes, ...notes, ""];
  const configuration = plan.configuration;
  if (configuration?.action === "add-version") lines.push(`  update    ${configuration.path}  (adds version: 1)`);
  if (configuration?.action === "convert") {
    // A conversion the gate holds back is a blocked entry, with the keys that differ; when every one is a release default, say how to accept.
    const keys = [...new Set(configuration.differences.map((line) => line.slice(0, line.indexOf(": "))))];
    const accept = configuration.differences.every((line) => configuration.defaults.includes(line)) ? "; pass --accept-defaults" : "";
    lines.push(keys.length > 0
      ? `  blocked   ${configuration.path} (legacy → version 1; differs: ${keys.join(", ")}${accept})`
      : `  convert   ${configuration.path} (legacy → version 1)`);
  }
  if (configuration?.action === "refused") lines.push(`  blocked   ${configuration.path} (legacy → version 1; cannot be converted)`, ...configuration.refusal.map((line) => `              ${line}`));
  lines.push(`  ${plan.workflow.action.padEnd(9)} ${plan.workflow.path}${plan.workflow.action === "blocked" ? " (fix factory.yaml first)" : ""}`);
  for (const item of plan.items.filter((entry) => entry.action === "delete")) {
    lines.push(`  delete    ${item.path}  (identical to ${plan.compared}; ${item.reason})`);
  }
  if (plan.items.length === 0) lines.push("", "No copied factory-*.yml workflows found.");
  if (configuration?.converted !== undefined) {
    lines.push("", `Converted ${configuration.path}:`, "-----", configuration.converted.trimEnd(), "-----");
  }
  if (configuration?.warnings.length > 0) {
    lines.push("", "Conversion notes:", ...configuration.warnings.map((warning) => `  - ${warning}`));
  }
  if (configuration?.differences.length > 0) {
    lines.push("", `The converted ${configuration.path} does not behave like the legacy one:`, ...configuration.differences.map((line) => `  - ${line}`));
    const filled = configuration.differences.filter((line) => configuration.defaults.includes(line)).length;
    if (filled > 0) {
      lines.push(`  ${filled} of these exist only because the legacy file omits the key and version 1 fills in the release default; pass --accept-defaults to accept ${filled === 1 ? "it" : "them"}.`);
    }
  }
  if (configuration?.acceptedDefaults.length > 0) {
    lines.push("", `Release defaults the converted ${configuration.path} adds, because the legacy file omits them (accepted with --accept-defaults):`, ...configuration.acceptedDefaults.map((line) => `  - ${line}`));
  }
  if (plan.needsDecision.length > 0) {
    lines.push("", "Kept, needs your decision:");
    for (const item of plan.needsDecision) lines.push(`  keep      ${item.path}  (${item.reason})`);
    lines.push(...twiceWarnings(plan));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * What `--migrate --apply` prints besides the lines of what it did, after them: what the plan block said that the
 * maintainer still has to act on (conversion notes, the upgrade, copies that were kept and the ones that would run twice).
 * Not the plan itself, and not its header lines (the pins): `before` is always empty.
 * @param {{ upgrade?: { from: string, to: string } | null }} [options] `upgrade`: the pin moves from one ref to another
 */
export function renderApplied(plan, { upgrade = null } = {}) {
  const after = [];
  const configuration = plan.configuration;
  if (configuration?.warnings.length > 0) after.push("", "Conversion notes:", ...configuration.warnings.map((warning) => `  - ${warning}`));
  if (configuration?.acceptedDefaults.length > 0) {
    after.push("", `Release defaults the converted ${configuration.path} adds, because the legacy file omits them (accepted with --accept-defaults):`, ...configuration.acceptedDefaults.map((line) => `  - ${line}`));
  }
  if (upgrade) after.push("", `Note: this also upgraded the pin from ${upgrade.from} to ${upgrade.to}.`);
  if (plan.needsDecision.length > 0) {
    after.push("", "Kept, needs your decision:", ...plan.needsDecision.map((item) => `  keep      ${item.path}  (${item.reason})`));
    after.push(...twiceWarnings(plan));
  }
  return { before: [], after };
}

/** Write the caller and delete identical copies. Returns what it did. */
export function applyPlan(plan, { cwd }) {
  const done = [];
  if (plan.configuration?.action === "add-version") {
    const target = join(cwd, plan.configuration.path);
    const text = readFileSync(target, "utf8");
    // JSON: version first, two-space indent, trailing newline. YAML: one line on top keeps the author's comments and layout.
    writeFileSync(target, target.endsWith(".json") ? `${JSON.stringify({ version: 1, ...JSON.parse(text) }, null, 2)}\n` : `version: 1\n${text}`);
    done.push(`updated ${plan.configuration.path} (added version: 1)`);
  } else if (plan.configuration?.action === "convert") {
    writeFileSync(join(cwd, plan.configuration.path), plan.configuration.text);
    done.push(`converted ${plan.configuration.path} to version 1`);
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
