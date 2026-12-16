/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "command",
  commandRunner: { command: "node --test tests/factory-decision-plan.test.ts tests/factory-forge.test.ts" },
  mutate: ["scripts/factory/decision-plan.ts", "scripts/factory/forge/github.ts", "scripts/factory/forge/memory.ts"],
  reporters: ["clear-text"],
  thresholds: { high: 90, low: 80, break: 70 },
  concurrency: 1,
  timeoutMS: 30000,
  tempDirName: ".stryker-tmp",
  cleanTempDir: true,
};
