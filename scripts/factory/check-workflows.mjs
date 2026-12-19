#!/usr/bin/env node
/**
 * Consumer workflow guard — the checks GitHub's loader and the Mordecai
 * consumption contract actually enforce, as a dependency-free script a
 * consumer can run in Gate 1 / pre-push / CI.
 *
 * Why this exists (lessons from migrating a repository onto Mordecai):
 *  - A childless `with:` parses as YAML null locally but GitHub refuses the
 *    whole workflow file at load time — no checks are ever created for the
 *    head. Local YAML validity is not evidence; shape is.
 *  - `submodules:` / `git submodule` consumption reintroduces the stale-pin
 *    class (a branch switch moves the gitlink while the tree stays put).
 *    Mordecai is consumed by versioned ref (`factory-runtime@<ref>`), which
 *    materializes an untracked tree nothing can stage over.
 *  - Local action references (`uses: ./...`) silently break when the runtime
 *    is no longer vendored; remote refs must carry a version or SHA.
 *  - A job that invokes `scripts/factory/` through the symlinks without the
 *    factory-runtime step runs against a dangling symlink (or, worse, a
 *    stale one from a previous materialization).
 *
 * Usage: node scripts/factory/check-workflows.mjs [--consumer] [workflows-dir]
 * Exit:  0 clean · 1 findings (each printed as file:line: rule).
 *
 * Two modes. Default is model-independent: empty `with:` mappings, submodule
 * consumption, and unpinned remote actions fail for every workflow on
 * GitHub. `--consumer` additionally enforces the versioned-ref consumption
 * contract (no local action refs, Mordecai refs pinned to a version or SHA,
 * factory-runtime step in every job invoking scripts/factory/) — the model
 * the tagged releases (v1.0.0+) ship to consumers. Mordecai's own templates
 * on main follow the trusted-runtime model instead and are checked in
 * default mode; the two template generations converge in a follow-up.
 *
 * Line-based by design (no YAML dependency in the runtime): it checks the
 * shapes above, not full schema validity. GitHub still loads the file; this
 * guard exists so the failure is found in seconds locally, not at push.
 */
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalRepository } from "./repository.mjs";

const dir = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? ".github/workflows";
const PINNED = /^(v\d+(?:\.\d+){0,2}|[a-f0-9]{40})$/;
/** The Mordecai repository slug, from package.json, as a regular-expression source. */
const MORDECAI = canonicalRepository();
const MORDECAI_SOURCE = MORDECAI.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

function indentOf(line) {
  return line.length - line.trimStart().length;
}

export function checkWorkflow(file, text, consumer = false) {
  const findings = [];
  const lines = text.split("\n");
  const report = (lineNo, rule) => findings.push(`${file}:${lineNo}: ${rule}`);

  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const lineNo = i + 1;

    if (/submodules:|git submodule|--recurse-submodules/.test(line)) {
      report(lineNo, "git submodule consumption is forbidden — pin Mordecai by versioned ref (factory-runtime action)");
    }
    if (consumer && /uses:\s*\.\//.test(line)) {
      report(lineNo, `local action reference — use a pinned remote ref (${MORDECAI}/...@<version-or-sha>)`);
    }
    const anyRef = line.match(new RegExp(`uses:\\s*(?:${MORDECAI_SOURCE}/)?(\\S+@\\S+)`));
    if (anyRef && !consumer) {
      const ref = anyRef[1].split("@")[1] ?? "";
      if (!PINNED.test(ref)) {
        report(lineNo, `action ref @${ref || "(none)"} is not pinned — use @v<major>[.<minor>[.<patch>]] or a full SHA`);
      }
    }
    const remote = line.match(new RegExp(`uses:\\s*(${MORDECAI_SOURCE}/\\S+)`));
    if (consumer && remote) {
      const [target, ref = ""] = remote[1].split("@");
      if (new RegExp(`^${MORDECAI_SOURCE}/\\.github/workflows/`).test(target)) {
        // A reusable workflow runs with `secrets: inherit` and, for review,
        // under pull_request_target: a tag can move under it, a commit cannot.
        if (!/^[a-f0-9]{40}$/.test(ref) || !new RegExp(`^${MORDECAI_SOURCE}/\\.github/workflows/[a-z\\d][a-z\\d-]*\\.ya?ml$`).test(target)) {
          report(lineNo, `Mordecai reusable workflow ref @${ref || "(none)"} is not a full commit SHA — run \`mordecai sync\``);
        }
      } else if (!PINNED.test(ref)) {
        report(lineNo, `Mordecai ref @${ref || "(none)"} is not pinned — use @v<major>[.<minor>[.<patch>]] or a full SHA`);
      }
    }
    if (/^\s*with:\s*$/.test(line)) {
      const next = lines.slice(i + 1).find((l) => l.trim());
      if (!next || indentOf(next) <= indentOf(line)) {
        report(lineNo, "empty `with:` mapping — GitHub rejects the whole workflow file at load time");
      }
    }
  });

  if (!consumer) return findings;

  // Jobs invoking scripts/factory/ must carry the runtime step. Jobs are the
  // indent-2 keys under `jobs:` in every template this runtime ships.
  let job = null;
  let inJobs = false;
  const flush = (endLine) => {
    if (!job) return;
    if (job.invokes && !job.hasRuntime) {
      report(job.line, `job ${job.name} invokes scripts/factory/ without the factory-runtime step (dangling symlink in CI)`);
    }
    job = null;
    void endLine;
  };
  lines.forEach((line, i) => {
    if (/^jobs:\s*$/.test(line)) inJobs = true;
    if (!inJobs) return;
    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (jobMatch) {
      flush(i);
      job = { name: jobMatch[1], line: i + 1, invokes: false, hasRuntime: false };
      return;
    }
    if (!job) return;
    if (/^\S/.test(line)) { flush(i); inJobs = false; return; }
    if (/scripts\/factory\//.test(line)) job.invokes = true;
    if (/factory-runtime@/.test(line)) job.hasRuntime = true;
  });
  flush(lines.length);

  return findings;
}

function main() {
  const consumer = process.argv.includes("--consumer");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort();
  const findings = files.flatMap((f) => checkWorkflow(f, readFileSync(path.join(dir, f), "utf8"), consumer));
  if (findings.length > 0) {
    for (const finding of findings) console.error(finding);
    console.error(`check-workflows: ${findings.length} finding(s) across ${files.length} workflow files`);
    process.exit(1);
  }
  console.log(`check-workflows: ${files.length} workflow files clean`);
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  main();
}
