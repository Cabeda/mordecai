#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Pure passthrough: dispatch (register vs register --manifest) lives in
// onboard.mjs so both entry points behave identically.
const onboard = fileURLToPath(new URL("../scripts/factory/onboard.mjs", import.meta.url));
const result = spawnSync(process.execPath, [onboard, ...process.argv.slice(2)], { stdio: "inherit" });
process.exitCode = result.status ?? 1;
