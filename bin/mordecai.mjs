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

const PUBLISH_BUNDLE_USAGE = `Usage: mordecai publish-bundle OWNER/REPO RUN ATTEMPT ISSUE BASE HEAD [--apply]

Review a protected candidate the factory could not publish itself, and open it as a draft pull request.
Run it locally with your own GitHub CLI login (no GITHUB_TOKEN or GH_TOKEN set).

  OWNER/REPO   the repository the factory run was for
  RUN ATTEMPT  the factory run and attempt that produced the candidate
  ISSUE        the issue number
  BASE HEAD    the full commit SHAs of the default branch the candidate was built on, and of the candidate
  --apply      push the candidate and open the draft pull request; without it the diff is shown and nothing is published
`;

const args = process.argv.slice(2);
if (args[0] === "publish-bundle") {
  if (args.slice(1).some((arg) => arg === "--help" || arg === "-h")) {
    process.stdout.write(PUBLISH_BUNDLE_USAGE);
  } else {
    const { publishBundle } = await import("../scripts/factory/owner-publication.ts");
    try {
      publishBundle(args.slice(1));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Wrong arguments get the usage block and exit 2 (a wrong value says which one, first); anything else is the message alone: no stack trace for a person.
      if (error instanceof Error && error.name === "PublishUsageError") {
        process.stderr.write(error.reason ? `mordecai publish-bundle: ${error.reason}\n\n${PUBLISH_BUNDLE_USAGE}` : PUBLISH_BUNDLE_USAGE);
        process.exitCode = 2;
      } else {
        process.stderr.write(`mordecai publish-bundle: ${message}\n`);
        process.exitCode = 1;
      }
    }
  }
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
