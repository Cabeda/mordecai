#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const onboard = fileURLToPath(new URL("../scripts/factory/onboard.mjs", import.meta.url));
let args = process.argv.slice(2);
if (args[0] === "register") {
  // Default to the official URL-parameter template (opens the pre-filled
  // GitHub form); --manifest keeps the loopback flow that captures the PEM.
  const manifest = args.includes("--manifest");
  args = args.filter((arg) => arg !== "--manifest");
  args[0] = manifest ? "register" : "register-url";
  if (!manifest && !args.some((arg) => arg === "--name" || arg.startsWith("--name="))) {
    args.push("--name", "Mordecai Factory");
  }
}
const result = spawnSync(process.execPath, [onboard, ...args], { stdio: "inherit" });
process.exitCode = result.status ?? 1;
