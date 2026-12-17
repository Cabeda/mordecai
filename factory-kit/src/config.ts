import { readFileSync } from "node:fs";
import { parseSimpleYaml } from "../../scripts/factory/factory-yaml.mjs";
import { isV1, validateConfigV1 } from "../../scripts/factory/modules.mjs";
import { MODULE_NAMES, type ConfigIssue, type FactoryConfigV1, type ModuleName } from "./types.ts";

/** Every problem found while loading a config, so one run reports them all. */
export class ConfigError extends Error {
  readonly issues: ConfigIssue[];
  constructor(issues: ConfigIssue[]) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"));
    this.name = "ConfigError";
    this.issues = issues;
  }
}

/**
 * Check a parsed factory.yaml against the version 1 contract. The rules live
 * in scripts/factory/modules.mjs, the same code the runtime loads, so this
 * command can never accept a file the runtime rejects.
 */
export function validateConfig(raw: unknown): FactoryConfigV1 {
  if (!isV1(raw)) {
    throw new ConfigError([{
      path: "version",
      message: "expected `version: 1`; a file without it is the legacy shape, which this command does not validate",
    }]);
  }
  const issues: ConfigIssue[] = validateConfigV1(raw);
  if (issues.length) throw new ConfigError(issues);
  return raw as FactoryConfigV1;
}

/** Parse with the runtime's own dependency-free parser, so a file that validates here parses there. */
export function readConfig(path: string): FactoryConfigV1 {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError([{ path, message: `cannot read file: ${error instanceof Error ? error.message : String(error)}` }]);
  }
  let raw: unknown;
  try {
    raw = parseSimpleYaml(text);
  } catch (error) {
    throw new ConfigError([{ path, message: error instanceof Error ? error.message : String(error) }]);
  }
  return validateConfig(raw);
}

export function enabledModules(config: FactoryConfigV1): ModuleName[] {
  return MODULE_NAMES.filter((name) => config.modules !== undefined && Object.hasOwn(config.modules, name));
}
