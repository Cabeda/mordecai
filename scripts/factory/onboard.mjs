#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildManifest, installUrl, registerApp, verifySharedApp } from "./onboarding/github-app.mjs";
import { activate, doctor, enroll, enrollmentApp, enrollmentPlan, startSetupCheck } from "./onboarding/enrollment.mjs";

const usage = `Mordecai GitHub App onboarding
  register --name NAME --key-file PATH [--organization ORG] [--dry-run]
  existing --app-slug SLUG
  enroll --repo OWNER/REPO [--repo OWNER/REPO] --model PROVIDER/MODEL [--dry-run]
  enroll --apply --repo OWNER/REPO --model PROVIDER/MODEL --app-id ID --key-file PATH [--model-key-file PATH]
  doctor --repo OWNER/REPO
  setup --repo OWNER/REPO
  activate --repo OWNER/REPO --pilot ISSUE --setup-run RUN_ID

Enrollment uses the signed-in GitHub CLI account. Select each repository
in GitHub's installation screen. Enrollment starts paused and uses manual merges.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean" }, repo: { type: "string", multiple: true },
    name: { type: "string" }, organization: { type: "string" },
    "app-slug": { type: "string" }, "app-id": { type: "string" },
    "key-file": { type: "string" }, "model-key-file": { type: "string" },
    model: { type: "string" }, "dry-run": { type: "boolean" },
    apply: { type: "boolean" }, "share-app-key": { type: "boolean" }, pilot: { type: "string" }, "setup-run": { type: "string" },
  },
});

function requireValue(option) {
  const value = values[option];
  if (!value?.trim()) throw new Error(`Provide --${option}`);
  return value;
}

async function main() {
  const [command] = positionals;
  const print = (value) => console.log(JSON.stringify(value, null, 2));
  if (values.help || !command) { console.log(usage); return; }
  if (positionals.length !== 1 || (values.apply && values["dry-run"])) throw new Error(usage);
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
  if (!repos.length) throw new Error("Provide at least one --repo OWNER/REPO");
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
  if (repos.length !== 1 || values["dry-run"]) throw new Error("Setup and activation require one explicit repository");
  const [repo] = repos;
  if (command === "setup") {
    doctor(repo);
    console.log(startSetupCheck(repo) || "Setup was dispatched. Check the latest main run in GitHub Actions.");
  } else if (command === "activate") {
    print(activate(repo, requireValue("pilot"), requireValue("setup-run")));
  } else {
    throw new Error(usage);
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
