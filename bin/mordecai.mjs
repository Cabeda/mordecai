#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args[0] === "publish-bundle") {
  const { publishBundle } = await import("../scripts/factory/owner-publication.ts");
  publishBundle(args.slice(1));
} else {
  const onboard = fileURLToPath(new URL("../scripts/factory/onboard.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [onboard, ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
