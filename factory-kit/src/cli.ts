#!/usr/bin/env node
/**
 * `factory validate --config factory.yaml`
 *
 * Exit codes: 0 valid · 3 invalid config · 64 bad usage.
 */
import { ConfigError, enabledModules, readConfig } from "./config.ts";

const USAGE = `factory-kit

  factory validate [--config <path>]   check a version 1 factory.yaml

exit codes: 0 valid · 3 invalid config · 64 bad usage`;

function main(args: string[]): number {
  const [command, flag, value] = args;
  const defaultFile = args.length === 1;
  const namedFile = args.length === 3 && flag === "--config" && value.trim() !== "" && !value.startsWith("-");
  if (command !== "validate" || (!defaultFile && !namedFile)) {
    console.error(USAGE);
    return 64;
  }
  const path = namedFile ? value : "factory.yaml";
  try {
    const modules = enabledModules(readConfig(path));
    console.log(`valid: ${modules.length ? modules.join(", ") : "no modules enabled"}`);
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      for (const issue of error.issues) console.error(`${issue.path}: ${issue.message}`);
      return 3;
    }
    throw error;
  }
}

process.exitCode = main(process.argv.slice(2));
