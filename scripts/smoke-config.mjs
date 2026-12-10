/**
 * Consumer smoke check: load a repo's factory.yaml (or legacy factory.json)
 * through this runtime's loader and validate the chain + compaction policy.
 * Usage: FACTORY_CONFIG=./factory.yaml node scripts/smoke-config.mjs [file]
 * Prints the resolved owner/identity/modelChain/limits as JSON. No network,
 * no credentials — this proves the configuration seam, not GitHub wiring.
 */
import { loadConfig } from "./factory/config.mjs";
import { parseModelChain } from "./factory/model-chain.mjs";
import { opencodeConfig } from "./factory/opencode.mjs";

const file = process.argv[2] ?? process.env.FACTORY_CONFIG;
const config = loadConfig(file);
opencodeConfig(config);
const chain = parseModelChain(config.runtime?.modelChain);
console.log(JSON.stringify({
  owner: config.owner ?? null,
  identity: config.identity ?? null,
  modelChain: chain.map((entry) => `${entry.providerID}/${entry.id}`),
  limits: config.limits ?? null,
}, null, 2));
