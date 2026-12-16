/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "command",
  // The in-process suites only. The spawn suites that also drive `main()`
  // (factory-blocker-pickup, factory-decisions-park, factory-technical-recovery)
  // take ~20 s per run, which makes a full mutation run take hours; they still
  // run in the gate, so the score here can only be lower than the real kill rate.
  commandRunner: {
    command: "node --test tests/factory-decision-plan.test.ts tests/factory-decision-budget.test.ts tests/factory-forge.test.ts",
  },
  // decisions.ts: only the sweep (`main`); its ledger helpers are covered by
  // suites outside this runner. Update the range if `main` moves.
  mutate: [
    "scripts/factory/decision-plan.ts",
    "scripts/factory/forge/github.ts",
    "scripts/factory/forge/memory.ts",
    "scripts/factory/decisions.ts:100-199",
  ],
  reporters: ["clear-text"],
  thresholds: { high: 90, low: 80, break: 70 },
  concurrency: 1,
  timeoutMS: 30000,
  tempDirName: ".stryker-tmp",
  cleanTempDir: true,
};
