#!/usr/bin/env node
/**
 * Where a Mordecai job is dispatched and listed.
 *
 * In Mordecai's own repository each job is its own workflow file. In a
 * consumer that adopted the generated caller (`.github/workflows/mordecai.yml`)
 * those files do not exist: every job is one `workflow_dispatch` with a `job`
 * choice input, and its runs are titled `mordecai <job>` (the caller's
 * `run-name`). FACTORY_CALLER_WORKFLOW names that caller; unset means native.
 *
 * CLI (for shell): `dispatch.mjs target <file>` prints `workflow<TAB>args...`;
 * `dispatch.mjs run-filter <file>` prints the run title to match, or nothing.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const FILE_TO_JOB = Object.freeze({
  "factory-reviewer.yml": "pull-request-review",
  "factory-daily.yml": "daily-review",
  "factory-issue.yml": "delivery-issue",
  "factory-fix-loop.yml": "delivery-fix-loop",
  "factory-janitor.yml": "delivery-janitor",
  "factory-decisions.yml": "delivery-decisions",
  "factory-merge.yml": "delivery-merge",
  "factory-automerge.yml": "delivery-automerge",
  "factory-sweep.yml": "delivery-sweep",
  "factory-operations.yml": "operations",
});

const CALLER = /^[a-z0-9][a-z0-9._-]*\.ya?ml$/;

export function dispatchTarget(file, env = process.env) {
  const caller = env.FACTORY_CALLER_WORKFLOW;
  if (!caller) return { workflow: file, args: [], runName: null };
  if (!CALLER.test(caller)) throw new Error(`FACTORY_CALLER_WORKFLOW must be a workflow file name, got ${JSON.stringify(caller)}`);
  const id = Object.hasOwn(FILE_TO_JOB, file) ? FILE_TO_JOB[file] : undefined;
  if (!id) throw new Error(`no module job for ${JSON.stringify(file)}`);
  return { workflow: caller, args: ["-f", `job=${id}`], runName: `mordecai ${id}` };
}

/**
 * Whether this file is the program being run. Both sides go through realpath:
 * a consumer reaches the runtime through the `.factory-runtime` symlink, so
 * argv[1] is the link while import.meta.url is the file it points at.
 */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  const [mode, file] = process.argv.slice(2);
  try {
    if (!file || (mode !== "target" && mode !== "run-filter")) throw new Error("usage: dispatch.mjs target|run-filter <workflow-file>");
    const t = dispatchTarget(file);
    process.stdout.write(mode === "target" ? [t.workflow, ...t.args].join("\t") + "\n" : (t.runName ?? "") + "\n");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
