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

// Lower-level onboarding commands, run by onboard.mjs.
const ONBOARDING = ["register-url", "register", "existing", "enroll", "doctor", "setup", "activate"];

/** Edit distance, to name the command a mistyped one most likely meant. */
function distance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = row;
  }
  return previous[b.length];
}

/** The known command closest to `name`, when one is near enough to be a typo. */
function closestCommand(name) {
  const known = [...Object.keys(COMMANDS), "publish-bundle", ...ONBOARDING];
  const near = known.map((command) => ({ command, d: distance(name.toLowerCase(), command) })).filter(({ d }) => d <= Math.max(2, Math.floor(name.length / 3)));
  return near.sort((a, b) => a.d - b.d)[0]?.command;
}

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
} else if (args[0] !== undefined && !args[0].startsWith("-") && !ONBOARDING.includes(args[0])) {
  // Not a command: say so here. onboard.mjs would read it as a repository argument or print its whole usage.
  const closest = closestCommand(args[0]);
  process.stderr.write(`Unknown command '${args[0]}'.${closest ? ` Did you mean '${closest}'?` : ""} Run mordecai --help.\n`);
  process.exitCode = 2;
} else {
  // Lower-level onboarding commands (register, enroll, doctor, setup, activate), and --help.
  const onboard = fileURLToPath(new URL("../scripts/factory/onboard.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [onboard, ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
