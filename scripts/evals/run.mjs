#!/usr/bin/env node
/**
 * The eval runner (docs/factory/design/evals.md, evals/README.md).
 *
 *   node scripts/evals/run.mjs --tier contract|generation|journey|live|offline
 *                              [--forge github|gitlab|all] [--scenario ID] [--json] [--no-write]
 *
 * One result per (scenario, forge, tier): pass | fail(evidence) |
 * unsupported(reason). Exit 1 when anything fails; unsupported never fails and
 * is always printed. `--tier offline` runs contract, generation and journey.
 * Results are written to evals/results/<date>-<tier>[-<forge>].json
 * (git-ignored) unless --no-write.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runContract, runContractSuite } from "./tiers/contract.mjs";
import { runGeneration } from "./tiers/generation.mjs";
import { runJourney } from "./tiers/journey.mjs";
import { runLive } from "./tiers/live.mjs";
import { ALL_FORGES, EVALS_DIR, TIERS, formatResults, loadScenarios } from "./lib.mjs";

const OFFLINE = ["contract", "generation", "journey"];
const USAGE = `Usage: node scripts/evals/run.mjs --tier contract|generation|journey|live|offline
                                 [--forge github|gitlab|all] [--scenario ID] [--json] [--no-write]

  --tier       which eval tier to run; offline = contract + generation + journey
  --forge      limit to one forge (default all; the memory reference adapter only shows under all)
  --scenario   limit to one scenario id
  --json       print the results as JSON on stdout instead of text
  --no-write   do not write evals/results/*.json

live needs MORDECAI_EVAL_GITHUB_REPO + MORDECAI_EVAL_GITHUB_TOKEN (and/or the GITLAB pair);
without them every live scenario is reported as unsupported.
`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const options = { tier: undefined, forge: "all", scenario: undefined, json: false, write: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => {
      const next = inline ?? argv[++index];
      if (next === undefined || next.startsWith("--")) throw new UsageError(`${flag} needs a value`);
      return next;
    };
    if (flag === "--tier") options.tier = value();
    else if (flag === "--forge") options.forge = value();
    else if (flag === "--scenario") options.scenario = value();
    else if (flag === "--json") options.json = true;
    else if (flag === "--no-write") options.write = false;
    else if (flag === "--help" || flag === "-h") options.help = true;
    else throw new UsageError(`unknown option ${arg}`);
  }
  if (options.help) return options;
  if (![...TIERS, "offline"].includes(options.tier)) throw new UsageError(`--tier must be one of ${[...TIERS, "offline"].join(", ")}`);
  if (![...ALL_FORGES.filter((forge) => forge !== "memory"), "all"].includes(options.forge)) throw new UsageError("--forge must be github, gitlab or all");
  return options;
}

/**
 * Run one tier. `scenarios` defaults to every file under evals/scenarios.
 * @param {string} tier
 * @param {{ scenarios?: any[], forge?: string, scenario?: string, env?: Record<string, string | undefined>, deps?: any }} [options]
 * @returns {Promise<any[]>} results, ordered by scenario then forge
 */
export async function runTier(tier, { scenarios = loadScenarios(), forge = "all", scenario: only, env = {}, deps = {} } = {}) {
  const selected = scenarios.filter((scenario) => scenario.tiers.includes(tier) && (only === undefined || scenario.id === only));
  const forges = forge === "all" ? ALL_FORGES : [forge];
  if (tier === "contract") return runContract({ scenarios: selected, forges, suite: runContractSuite() });
  const results = [];
  for (const scenario of selected) {
    for (const name of scenario.forges.filter((candidate) => forges.includes(candidate) && candidate !== "memory")) {
      if (tier === "generation") results.push(await runGeneration({ scenario, forge: name }));
      else if (tier === "journey") results.push(await runJourney({ scenario, forge: name }));
      else results.push(await runLive({ scenario, forge: name, env, deps }));
    }
  }
  return results;
}

/** 1 when anything failed; unsupported never fails a run. */
export const exitCodeOf = (results) => (results.some((result) => result.status === "fail") ? 1 : 0);

const summarize = (results) => ({
  pass: results.filter((result) => result.status === "pass").length,
  fail: results.filter((result) => result.status === "fail").length,
  unsupported: results.filter((result) => result.status === "unsupported").length,
});

export async function main(argv, { env = process.env, out = (text) => process.stdout.write(text), err = (text) => process.stderr.write(text), resultsDir = join(EVALS_DIR, "results") } = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    err(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    out(USAGE);
    return 0;
  }
  let scenarios;
  try {
    scenarios = loadScenarios();
  } catch (error) {
    err(`${error.message}\n`);
    return 2;
  }
  if (options.scenario !== undefined && !scenarios.some((scenario) => scenario.id === options.scenario)) {
    err(`unknown scenario ${options.scenario} (known: ${scenarios.map((scenario) => scenario.id).join(", ")})\n`);
    return 2;
  }

  const startedAt = new Date();
  const tiers = options.tier === "offline" ? OFFLINE : [options.tier];
  const results = [];
  for (const tier of tiers) {
    results.push(...await runTier(tier, { scenarios, forge: options.forge, scenario: options.scenario, env }));
  }
  const payload = { tier: options.tier, forge: options.forge, startedAt: startedAt.toISOString(), node: process.version, summary: summarize(results), results };
  if (options.write) {
    mkdirSync(resultsDir, { recursive: true });
    const suffix = options.forge === "all" ? "" : `-${options.forge}`;
    writeFileSync(join(resultsDir, `${startedAt.toISOString().slice(0, 10)}-${options.tier}${suffix}.json`), `${JSON.stringify(payload, null, 2)}\n`);
  }
  out(options.json ? `${JSON.stringify(payload, null, 2)}\n` : formatResults(results));
  return exitCodeOf(results);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`evals: ${error instanceof Error ? error.stack : String(error)}`);
    process.exitCode = 2;
  });
}
