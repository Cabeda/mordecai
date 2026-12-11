/**
 * Publish ownership guard for reviewer publish jobs (consumer templates).
 *
 * One local outcome file (.factory-review/publish-outcome) is the single
 * source of truth the check step branches on — never a remote comment
 * re-scan (which would match this run's own just-posted marker):
 *
 *   node publish-guard.mjs          → prior-verdict check (see prior-verdict.mjs)
 *                                     exit 0: proceed; exit 10: stood down.
 *                                     Signed-exists writes superseded +
 *                                     outcome=superseded + covered-verdict, so
 *                                     the check step can ADOPT the existing
 *                                     verdict (repairing a check lost to a
 *                                     crash between post and publish);
 *                                     indeterminate writes outcome=indeterminate
 *                                     ONLY (record step goes red, never a
 *                                     silent green stand-down).
 *   node publish-guard.mjs posted   → record outcome=posted after the sign
 *                                     step's comment lands
 *
 * Env: PR, EXPECTED_HEAD (optional), GITHUB_REPOSITORY,
 * FACTORY_REVIEW_KEY (or APP_KEY), REVIEW_DIR (default .factory-review).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { priorVerdictResult } from "./prior-verdict.mjs";

const dir = process.env.REVIEW_DIR || ".factory-review";
mkdirSync(dir, { recursive: true });

if (process.argv.includes("posted")) {
  writeFileSync(join(dir, "publish-outcome"), "posted\n");
  process.exit(0);
}

const result = priorVerdictResult(process.env);
if (result.code === 1) process.exit(0);
if (result.code === 0) {
  writeFileSync(join(dir, "superseded"), "superseded\n");
  writeFileSync(join(dir, "publish-outcome"), "superseded\n");
  // The verdict the head already owns: the check step publishes this word
  // instead of nothing, so a crash between post and check self-heals.
  if (result.verdict) writeFileSync(join(dir, "covered-verdict"), `${result.verdict}\n`);
} else {
  writeFileSync(join(dir, "publish-outcome"), "indeterminate\n");
}
process.exit(10);
