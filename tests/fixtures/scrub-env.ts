// Import this first in a test file that reads the loader at module level: ES
// imports run in order, so FACTORY_*, GITHUB_*, GH_TOKEN and friends are gone
// from the process before the next import (or the file body) loads the config.
import { scrubProcessEnv } from "./clean-env.ts";

scrubProcessEnv();
