#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Module-shaped commands. Each module exports `main(argv): Promise<number>`.
const COMMANDS = {
  init: "../scripts/factory/cli/init.mjs",
  try: "../scripts/factory/cli/try.mjs",
  sync: "../scripts/factory/sync/cli.mjs",
  explain: "../scripts/factory/cli/explain.mjs",
};

const args = process.argv.slice(2);
if (args[0] === "publish-bundle") {
  const { publishBundle } = await import("../scripts/factory/owner-publication.ts");
  publishBundle(args.slice(1));
} else if (Object.hasOwn(COMMANDS, args[0] ?? "")) {
  const { main } = await import(new URL(COMMANDS[args[0]], import.meta.url).href);
  try {
    process.exitCode = await main(args.slice(1));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else {
  // Lower-level onboarding commands (register, enroll, doctor, setup, activate).
  const onboard = fileURLToPath(new URL("../scripts/factory/onboard.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [onboard, ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
