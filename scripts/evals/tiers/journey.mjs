/**
 * E2 journey: run what can run offline today. A journey maps a scenario's
 * `journey:` name to one implementation per forge. A forge without one must be
 * declared in the scenario's `unsupported.journey.<forge>` with the precise
 * reason, so the matrix says what is left to do; a missing implementation
 * without that declaration is a failure.
 */
import { dailyDigestDedupe, dailyPreview } from "../journeys/daily.mjs";
import { reviewForkSkipped, reviewHumanPr, reviewInjection } from "../journeys/review.mjs";
import { syncDrift, upgrade } from "../journeys/sync.mjs";
import { declaredUnsupported, failedResult, loadScenarioConfig, settle, unsupportedResult, withTempDir } from "../lib.mjs";

/** journey name -> forge -> implementation */
export const JOURNEYS = {
  "review-publication": { github: reviewHumanPr },
  "review-fork-guard": { github: reviewForkSkipped },
  "review-injection": { github: reviewInjection, gitlab: reviewInjection },
  "daily-preview": { github: dailyPreview },
  "daily-digest": { github: dailyDigestDedupe },
  "sync-drift": { github: syncDrift, gitlab: syncDrift },
  "sync-upgrade": { github: upgrade, gitlab: upgrade },
};

export async function runJourney({ scenario, forge }) {
  const startedAt = Date.now();
  const base = { scenario: scenario.id, forge, tier: "journey" };
  const declared = declaredUnsupported(scenario, "journey", forge);
  if (declared) return unsupportedResult({ ...base, reason: declared });
  const implementation = JOURNEYS[scenario.journey]?.[forge];
  if (!implementation) {
    return failedResult({ ...base, error: `no ${forge} implementation of journey "${scenario.journey}" and the scenario declares no unsupported.journey.${forge} reason` });
  }
  try {
    return await withTempDir("journey", async (dir) => {
      const { config, file } = await loadScenarioConfig(scenario, dir);
      const checks = await implementation({ scenario, forge, config, dir, configFile: file });
      return settle({ ...base, checks, startedAt });
    });
  } catch (error) {
    return failedResult({ ...base, error });
  }
}
