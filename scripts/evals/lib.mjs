/**
 * Shared pieces of the eval runner (docs/factory/design/evals.md).
 *
 * A scenario is YAML, parsed by scripts/factory/factory-yaml.mjs, so it only
 * uses maps and scalar lists. A run produces one result per
 * (scenario, forge, tier):
 *
 *   pass         every check passed (some checks may be unsupported)
 *   fail         at least one check failed; `evidence` says what was observed
 *   unsupported  nothing could be checked; `reason` says why. Never silent.
 *
 * Each result carries its `checks`, so a partly supported journey still shows
 * exactly which steps were skipped and why.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSimpleYaml } from "../factory/factory-yaml.mjs";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const EVALS_DIR = join(ROOT, "evals");
export const SCENARIO_DIR = join(EVALS_DIR, "scenarios");

export const TIERS = Object.freeze(["contract", "generation", "journey", "live"]);
export const FORGES = Object.freeze(["github", "gitlab"]);
/** `memory` only appears in the contract tier: it is the reference adapter. */
export const ALL_FORGES = Object.freeze(["memory", "github", "gitlab"]);

/** A fixed commit used for every generated pin. Never a real revision. */
export const EVAL_SHA = "0123456789abcdef0123456789abcdef01234567";
export const EVAL_TAG = "v0.0.0-eval";

// ---- checks and results ----

export const pass = (name, detail = "") => ({ name, status: "pass", detail });
export const fail = (name, detail) => ({ name, status: "fail", detail: String(detail) });
export const unsupported = (name, reason) => {
  if (typeof reason !== "string" || reason.trim() === "") throw new Error(`unsupported check "${name}" needs a reason`);
  return { name, status: "unsupported", detail: reason };
};

/**
 * Fold checks into one result. `fail` wins; otherwise `pass` when anything
 * passed; otherwise `unsupported` carrying the first reason (all are kept).
 */
/**
 * @param {{ scenario: string, forge: string, tier: string, checks: Array<{ name: string, status: string, detail: string }>, startedAt?: number, extra?: Record<string, any> }} input
 * @returns {any}
 */
export function settle({ scenario, forge, tier, checks, startedAt = Date.now(), extra = {} }) {
  const failed = checks.filter((check) => check.status === "fail");
  const passed = checks.filter((check) => check.status === "pass");
  const skipped = checks.filter((check) => check.status === "unsupported");
  let status;
  if (failed.length > 0) status = "fail";
  else if (passed.length > 0) status = "pass";
  else status = "unsupported";
  const result = { scenario, forge, tier, status, checks, durationMs: Date.now() - startedAt, ...extra };
  if (status === "fail") result.evidence = failed.map((check) => `${check.name}: ${check.detail}`);
  if (status === "unsupported") {
    result.reason = skipped.length > 0 ? skipped.map((check) => check.detail).join("; ") : "no check ran";
  }
  return result;
}

/** A whole result that is unsupported, with a reason. */
export function unsupportedResult({ scenario, forge, tier, reason }) {
  return settle({ scenario, forge, tier, checks: [unsupported("run", reason)] });
}

/** A whole result that failed before any check could run. */
export function failedResult({ scenario, forge, tier, error }) {
  return settle({ scenario, forge, tier, checks: [fail("run", error instanceof Error ? error.stack ?? error.message : error)] });
}

// ---- scenarios ----

const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @returns {Scenario[]} every scenario under evals/scenarios, sorted by id. */
export function loadScenarios(dir = SCENARIO_DIR) {
  const files = readdirSync(dir).filter((name) => name.endsWith(".yaml")).sort();
  return files.map((file) => parseScenario(readFileSync(join(dir, file), "utf8"), file));
}

export function parseScenario(text, file) {
  let raw;
  try {
    raw = parseSimpleYaml(text);
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const problems = [];
  const bad = (message) => problems.push(`${file}: ${message}`);
  if (!isMap(raw)) throw new Error(`${file}: expected a map`);
  const id = basename(file, ".yaml");
  if (raw.id !== id) bad(`id must equal the file name (${id}), got ${JSON.stringify(raw.id)}`);
  if (typeof raw.title !== "string" || raw.title === "") bad("title is required");
  const list = (key, allowed) => {
    const value = raw[key];
    if (!Array.isArray(value) || value.length === 0 || !value.every((item) => allowed.includes(item))) {
      bad(`${key} must be a non-empty list of ${allowed.join(", ")}`);
      return [];
    }
    return value;
  };
  const forges = list("forges", ALL_FORGES);
  const tiers = list("tiers", TIERS);
  if (tiers.some((tier) => tier !== "contract") && !isMap(raw.config)) bad("config (an inline factory.yaml v1 file) is required");
  if (tiers.includes("journey") && typeof raw.journey !== "string") bad("journey (the name of the journey implementation) is required");
  if (tiers.includes("live") && typeof raw.live !== "string") bad("live (the name of the live flow) is required");
  if (raw.unsupported !== undefined) {
    if (!isMap(raw.unsupported)) bad("unsupported must be a map: tier -> forge -> reason");
    else {
      for (const [tier, perForge] of Object.entries(raw.unsupported)) {
        if (!TIERS.includes(tier) || !isMap(perForge)) bad(`unsupported.${tier} must map forges to reasons`);
        else {
          for (const [forge, reason] of Object.entries(perForge)) {
            if (!ALL_FORGES.includes(forge) || typeof reason !== "string" || reason.trim() === "") {
              bad(`unsupported.${tier}.${forge} needs a forge name and a reason`);
            }
          }
        }
      }
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { ...raw, forges, tiers };
}

/** The reason a scenario declares for a (tier, forge), or undefined. */
export function declaredUnsupported(scenario, tier, forge) {
  const reason = scenario.unsupported?.[tier]?.[forge];
  return typeof reason === "string" ? reason : undefined;
}

// ---- temporary state ----

/** Run `body(dir)` in a fresh temp directory that is always removed. */
export async function withTempDir(prefix, body) {
  const dir = mkdtempSync(join(tmpdir(), `mordecai-eval-${prefix}-`));
  try {
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Write a scenario's inline `config` as `factory.json` under `dir` and load it
 * with an empty environment, so the caller's FACTORY_* variables never leak in.
 */
export async function loadScenarioConfig(scenario, dir) {
  const file = join(dir, "factory.json");
  writeFileSync(file, `${JSON.stringify(scenario.config, null, 2)}\n`);
  const { loadConfig } = await import("../factory/config.mjs");
  return { file, config: loadConfig(file, {}) };
}

export function readFixture(relative) {
  return readFileSync(join(EVALS_DIR, relative), "utf8");
}

/** A child environment with the parent's test-runner markers removed (a nested `node --test` must not think it is a worker). */
export function cleanEnv(extra = {}, { keep = ["PATH", "HOME", "TMPDIR", "LANG", "TERM"] } = {}) {
  const env = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...extra };
}

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

// ---- output ----

const LABEL = { pass: "PASS", fail: "FAIL", unsupported: "UNSUPPORTED" };

export function formatResults(results) {
  const lines = [];
  for (const result of results) {
    lines.push(`${LABEL[result.status].padEnd(11)} ${result.tier.padEnd(10)} ${result.forge.padEnd(7)} ${result.scenario}`);
    if (result.status === "fail") for (const line of result.evidence) lines.push(`    evidence: ${line}`);
    if (result.status === "unsupported") lines.push(`    reason: ${result.reason}`);
    for (const check of result.checks) {
      if (check.status === "unsupported" && result.status !== "unsupported") lines.push(`    skipped ${check.name}: ${check.detail}`);
    }
  }
  const count = (status) => results.filter((result) => result.status === status).length;
  lines.push("", `${count("pass")} passed, ${count("fail")} failed, ${count("unsupported")} unsupported`);
  return `${lines.join("\n")}\n`;
}

/** @typedef {{ id: string, title: string, forges: string[], tiers: string[], config?: any, journey?: string, live?: string, unsupported?: any, [key: string]: any }} Scenario */
