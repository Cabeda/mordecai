#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseErrorMessage } from "./cli/flags.mjs";
import { buildManifest, installUrl, registerApp, registrationUrl, verifySharedApp } from "./onboarding/github-app.mjs";
import { GhAuthError, activate, doctor, enroll, enrollmentApp, enrollmentPlan, startSetupCheck } from "./onboarding/enrollment.mjs";

const usage = `Mordecai

Start here:
  init     connect a GitHub App, choose a module, open the adoption pull request (pass --sha SHA --runtime PATH until a release accepts workflow_call)
  try      run the enabled module once on real work (a pull request, a daily preview, one issue)
  explain  what runs, when, with which identity and tools, what it publishes, who merges
  sync     regenerate .github/workflows/mordecai.yml from factory.yaml (--check, --upgrade, --migrate)

Lower-level commands (the init/try journeys do not need these):
  register-url    open GitHub's pre-filled App registration form (--name NAME, --no-open, --dry-run)
  register        register a GitHub App: the URL template, or --manifest to capture its key (--name NAME, --key-file PATH)
  existing        print the installation URL of an App you already registered (--app-slug SLUG)
  enroll          plan, or with --apply enroll, repositories paused (--repo OWNER/REPO (repeatable), --model PROVIDER/MODEL)
  doctor          check a repository's enrollment and change nothing (--repo OWNER/REPO; default: the current repository)
  setup           run doctor, then dispatch the factory setup check (--repo OWNER/REPO)
  activate        activate delivery for one pilot issue (--repo OWNER/REPO, --pilot ISSUE, --setup-run RUN_ID)
  publish-bundle  review a protected delivery candidate and, with --apply, open its draft pull request

Run \`mordecai <command> --help\` for options.

Enrollment uses the signed-in GitHub CLI account. Select each repository
in GitHub's installation screen. Enrollment starts paused and uses manual merges.`;

/** Per-command usage for the lower-level commands: `mordecai <command> --help`. */
const COMMAND_USAGE = {
  "register-url": `Usage: mordecai register-url [--name NAME] [--no-open] [--dry-run]

Open GitHub's pre-filled App registration form (URL-parameter template). No key is captured.
  --name NAME   App name (default: Mordecai Factory)
  --no-open     print the URL, do not open a browser
  --dry-run     print the URL, do not open a browser`,
  register: `Usage: mordecai register [--dry-run]
       mordecai register --manifest --name NAME --key-file PATH [--organization ORG] [--dry-run]

Without --manifest this is register-url. With --manifest, registers the App through GitHub's
manifest flow and saves its private key to --key-file (a new file; it is never overwritten).
  --dry-run     print the manifest, register nothing`,
  existing: `Usage: mordecai existing --app-slug SLUG

Print the installation URL of an App you already registered.`,
  enroll: `Usage: mordecai enroll --repo OWNER/REPO [--repo OWNER/REPO] --model PROVIDER/MODEL
       mordecai enroll --apply --repo OWNER/REPO --model PROVIDER/MODEL --app-id ID --key-file PATH [--model-key-file PATH]

Without --apply, prints the enrollment plan and changes nothing. With --apply, creates the
environments, secrets and variables, and enrolls each repository paused.
  --share-app-key   allow one App key to serve several repositories`,
  doctor: `Usage: mordecai doctor [--repo OWNER/REPO]

Check a repository's enrollment: environments, secrets, variables, App installation and rules.
Changes nothing. Exits non-zero and lists the problems when something is missing.
Without --repo it checks the repository \`gh repo view\` reports (else the github.com origin remote), as init and try do.`,
  setup: `Usage: mordecai setup --repo OWNER/REPO

Run \`doctor\`, then dispatch the factory setup check on the default branch.`,
  activate: `Usage: mordecai activate --repo OWNER/REPO --pilot ISSUE --setup-run RUN_ID

Activate delivery for one pilot issue after a successful setup run (sets FACTORY_PAUSED=false).`,
};

/** A mistake in the command line itself (unknown flag, missing value or argument, a bad combination): exit 2. */
class UsageError extends Error {}

/** `mordecai <command> --help`'s text for the command named first on the line (else the whole command list). */
const usageFor = (args) => {
  const command = args.find((arg) => !arg.startsWith("-"));
  return Object.hasOwn(COMMAND_USAGE, command ?? "") ? COMMAND_USAGE[command] : usage;
};

function parseCommandLine(args) {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: "boolean" }, repo: { type: "string", multiple: true },
        name: { type: "string" }, organization: { type: "string" },
        "app-slug": { type: "string" }, "app-id": { type: "string" },
        "key-file": { type: "string" }, "model-key-file": { type: "string" },
        model: { type: "string" }, "dry-run": { type: "boolean" }, "no-open": { type: "boolean" },
        apply: { type: "boolean" }, "share-app-key": { type: "boolean" }, pilot: { type: "string" }, "setup-run": { type: "string" },
        manifest: { type: "boolean" },
      },
    });
  } catch (error) {
    if (error?.code?.startsWith("ERR_PARSE_ARGS_")) {
      // The flags the command being run documents, else every flag any command takes.
      const usage = usageFor(args);
      throw new UsageError(`${parseErrorMessage(error, [...new Set([...(usage.match(/--[a-z][a-z-]*/g) ?? []), "--help"])])}\n\n${usage}`);
    }
    throw error;
  }
}

function openBrowser(url) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", `"${url}"`]]
    : ["xdg-open", [url]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => console.log(`Could not open a browser; visit: ${url}`));
  child.unref();
}

let values = {};
let positionals = [];

function requireValue(option) {
  const value = values[option];
  if (!value?.trim()) throw new UsageError(`Provide --${option}`);
  return value;
}

async function main() {
  ({ values, positionals } = parseCommandLine(process.argv.slice(2)));
  const [command] = positionals;
  const print = (value) => console.log(JSON.stringify(value, null, 2));
  if (values.help || !command) {
    console.log(positionals.length === 1 && Object.hasOwn(COMMAND_USAGE, command) ? COMMAND_USAGE[command] : usage);
    return;
  }
  if (positionals.length !== 1 || (values.apply && values["dry-run"])) throw new UsageError(usageFor(positionals));
  if (command === "register-url" || (command === "register" && !values.manifest)) {
    if (values["key-file"] || values.organization) {
      throw new UsageError("register-url takes no --key-file/--organization (no PEM is captured); use register --manifest --name NAME --key-file PATH [--organization ORG]");
    }
    const url = registrationUrl(values.name ?? "Mordecai Factory");
    console.log(url);
    console.log([
      "Open the URL above (opening your browser unless --no-open). Create the GitHub App,",
      "then on its settings page: note the numeric App ID, generate a private key (.pem),",
      "install the App on the target repository only, and continue with `enroll --apply`.",
    ].join("\n"));
    if (!values["dry-run"] && !values["no-open"]) openBrowser(url);
    return;
  }
  if (command === "register") {
    const name = requireValue("name");
    if (values["dry-run"]) { print(buildManifest(name, "http://127.0.0.1:43100/callback")); return; }
    const keyFile = requireValue("key-file");
    if (existsSync(keyFile)) throw new Error("Choose a new private key file");
    print(await registerApp({ name, keyFile, organization: values.organization }));
    return;
  }
  if (command === "existing") { console.log(installUrl(requireValue("app-slug"))); return; }
  const repos = [...new Set((values.repo ?? []).map((repo) => repo.toLowerCase()))];
  // doctor only reads, so it may name the repository itself, the way init and try do.
  if (!repos.length && command === "doctor") repos.push((await import("./cli/init.mjs")).detectRepository());
  if (!repos.length) throw new UsageError("Provide at least one --repo OWNER/REPO");
  if (command === "enroll") {
    const model = requireValue("model");
    if (!values.apply) { print(repos.map((repo) => enrollmentPlan(repo, model))); return; }
    verifySharedApp(repos, values["share-app-key"]);
    const appId = requireValue("app-id");
    const appKey = readFileSync(requireValue("key-file"), "utf8");
    const modelKey = values["model-key-file"] ? readFileSync(values["model-key-file"], "utf8").trim() : undefined;
    // Confirm authorization for the whole selection before making the first change.
    for (const repo of repos) enrollmentPlan(repo, model);
    const apps = await Promise.all(repos.map((repo) => enrollmentApp(repo, appId, appKey)));
    const results = [];
    for (const [index, repo] of repos.entries()) {
      results.push(await enroll(repo, { app: apps[index], appKey, model, modelKey }));
    }
    print(results);
    return;
  }
  if (command === "doctor") {
    for (const repo of repos) { doctor(repo); console.log(`${repo} enrollment verified`); }
    return;
  }
  if (repos.length !== 1 || values["dry-run"]) throw new UsageError("Setup and activation require one explicit repository");
  const [repo] = repos;
  if (command === "setup") {
    doctor(repo);
    console.log(startSetupCheck(repo) || "Setup was dispatched. Check the latest main run in GitHub Actions.");
  } else if (command === "activate") {
    print(activate(repo, requireValue("pilot"), requireValue("setup-run")));
  } else {
    throw new UsageError(usage);
  }
}

// A usage error and a gh that is not signed in are exit 2, as for init, try, sync and explain; anything else (the network, a refused enrollment) is 1.
main().catch((error) => { console.error(error.message); process.exitCode = error instanceof UsageError || error instanceof GhAuthError ? 2 : 1; });
