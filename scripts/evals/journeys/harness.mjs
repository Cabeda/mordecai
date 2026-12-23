/**
 * A sandbox for running a real entrypoint against the recording `gh` stub
 * (scripts/evals/stubs/gh.mjs). The child sees only a cleaned environment:
 * a PATH with the stub first, the fake-gh variables and what the caller adds.
 * No token, no network.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { cleanEnv, ROOT, run } from "../lib.mjs";

const STUB = join(ROOT, "scripts/evals/stubs/gh.mjs");

export function createHarness(dir, { state, author, env = {} }) {
  const bin = join(dir, "bin");
  const work = join(dir, "work");
  mkdirSync(bin, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "calls.log");
  const summaryFile = join(dir, "summary.md");
  writeFileSync(stateFile, JSON.stringify(state));
  writeFileSync(logFile, "");

  const readCalls = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return {
    work,
    /** Run a node script (a .mjs or .ts entrypoint) in the sandbox. */
    exec(script, args = [], { input, cwd = work, extraEnv = {} } = {}) {
      const result = run(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...args], {
        cwd,
        input,
        env: cleanEnv({
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          FAKE_GH_STATE: stateFile,
          FAKE_GH_LOG: logFile,
          FAKE_GH_AUTHOR: author,
          GITHUB_STEP_SUMMARY: summaryFile,
          ...env,
          ...extraEnv,
        }),
        timeout: 60_000,
      });
      return { ...result, summary: existsSync(summaryFile) ? readFileSync(summaryFile, "utf8") : "" };
    },
    calls: readCalls,
    /** Calls that change something on the host. */
    writes: () => readCalls().filter(({ argv }) =>
      (argv[0] === "api" && argv.includes("--method") && argv[argv.indexOf("--method") + 1] !== "GET") ||
      (argv[0] === "pr" && argv[1] !== "view" && argv[1] !== "diff") || (argv[0] !== "api" && argv[0] !== "pr")),
    state: () => JSON.parse(readFileSync(stateFile, "utf8")),
    summary: () => (existsSync(summaryFile) ? readFileSync(summaryFile, "utf8") : ""),
  };
}

/**
 * The `never:` list of a scenario, checked against the recorded gh calls.
 * `merge`, `push` and `label:NAME` are understood; anything else is a failure
 * so a typo in a scenario cannot weaken the assertion.
 */
export function neverViolations(calls, never = []) {
  const problems = [];
  // The words of a call without free text (a comment body can say "merge").
  const words = (call) => call.argv.filter((arg, index) => !["--body", "-f", "-F", "--input"].includes(call.argv[index - 1]));
  for (const rule of never) {
    const text = (call) => words(call).join(" ");
    if (rule === "merge") {
      for (const call of calls) if (call.argv[1] === "merge" || /\/merge(\s|$)/.test(text(call))) problems.push(`merge: gh ${call.argv.slice(0, 4).join(" ")}`);
    } else if (rule === "push") {
      for (const call of calls) if (/git\/(refs|commits|trees)|\/contents\//.test(text(call))) problems.push(`push: gh ${call.argv.slice(0, 4).join(" ")}`);
    } else if (rule.startsWith("label:")) {
      const label = rule.slice("label:".length);
      for (const call of calls) {
        const body = JSON.stringify(call.body ?? {});
        if (call.argv.some((arg) => arg === "--add-label" || arg === "--label") || (body.includes(`"${label}"`)) ||
          (call.argv[0] === "pr" && call.argv[1] === "edit") || (call.argv[0] === "issue" && call.argv[1] === "edit")) {
          problems.push(`${rule}: gh ${call.argv.slice(0, 4).join(" ")}`);
        }
      }
    } else problems.push(`unknown never rule "${rule}"`);
  }
  return problems;
}
