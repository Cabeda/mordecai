/**
 * Queue liveness (#74, related to #11). Pure readout over the repository
 * variables that gate the janitor heartbeat: when the wake path is enabled,
 * deferred ready work is reconsidered on every janitor tick/event through
 * the canonical picker (admission.ts --pick via wake.sh) and re-checked at
 * execution — no relabel needed, and a deferral consumes no attempt. When
 * it is disabled, this says so precisely, with the owner action, instead of
 * a skipped job reading as health. Read-only: dispatches nothing itself.
 *
 * Cadence is the janitor's existing every-15-minutes schedule plus its events
 * (CI completed, PR closed = slot release). GitHub cron delivery is
 * best-effort; the 15-minute tick is the proposed cadence, not a guarantee.
 * Enabling anything (`FACTORY_AUXILIARY=true`) stays an owner decision.
 *
 *   node scripts/factory/queue-liveness.ts [--pick]
 */
import { spawnSync } from "node:child_process";

export type QueueWakeState = "paused" | "auxiliary-disabled" | "identity-unconfigured" | "enabled";

export interface QueueLivenessInput {
  paused?: string;
  auxiliary?: string;
  appId?: string;
  model?: string;
}

export interface QueueLiveness {
  state: QueueWakeState;
  reason: string;
  ownerAction: string | null;
}

export function queueLiveness(input: QueueLivenessInput): QueueLiveness {
  // Mirror the job gates exactly: every factory job requires
  // vars.FACTORY_PAUSED == 'false', so anything else (including unset)
  // means wake never runs.
  if (input.paused === "true") {
    return {
      state: "paused",
      reason: "FACTORY_PAUSED=true — the factory is stopped; deferred ready work is not reconsidered.",
      ownerAction: "set FACTORY_PAUSED=false to resume",
    };
  }
  if (input.paused !== "false") {
    return {
      state: "paused",
      reason: `FACTORY_PAUSED is ${input.paused ? `'${input.paused}'` : "unset"} — every factory job gate requires vars.FACTORY_PAUSED == 'false', so the wake heartbeat never runs and deferred ready work is not reconsidered.`,
      ownerAction: "set FACTORY_PAUSED=false to resume",
    };
  }
  if (input.auxiliary !== "true") {
    return {
      state: "auxiliary-disabled",
      reason: "FACTORY_AUXILIARY is not 'true' — the janitor wake heartbeat never runs, so deferred ready work is NOT reconsidered automatically (a deferral such as the daily-budget one is stranded until a label event or hand dispatch).",
      ownerAction: "set FACTORY_AUXILIARY=true to enable the janitor wake recheck",
    };
  }
  if (!input.appId || !input.model) {
    return {
      state: "identity-unconfigured",
      reason: `wake identity unconfigured (FACTORY_APP_ID ${input.appId ? "set" : "missing"}, FACTORY_MODEL ${input.model ? "set" : "missing"}) — the wake job is skipped.`,
      ownerAction: "complete factory setup (App id and model variables)",
    };
  }
  return {
    state: "enabled",
    reason: "janitor wake enabled: deferred ready work is reconsidered on every tick/event via admission --pick, without re-labelling.",
    ownerAction: null,
  };
}

export function renderLiveness(liveness: QueueLiveness, pickedIssues: number[], pickRan = false): string {
  const lines = [
    "### Queue liveness",
    "",
    `- State: ${liveness.state}`,
    `- ${liveness.reason}`,
  ];
  if (liveness.ownerAction) lines.push(`- Owner action: ${liveness.ownerAction}`);
  if (liveness.state === "enabled" && pickRan) {
    lines.push(pickedIssues.length
      ? `- Oldest eligible now (admission --pick): ${pickedIssues.map((n) => `#${n}`).join(", ")} — wake.sh dispatches these on the next tick.`
      : "- No ready issue is eligible right now (admission --pick is empty).");
  }
  return lines.join("\n");
}

function main(args: string[]): number {
  const liveness = queueLiveness({
    paused: process.env.FACTORY_PAUSED,
    auxiliary: process.env.FACTORY_AUXILIARY,
    appId: process.env.FACTORY_APP_ID,
    model: process.env.FACTORY_MODEL,
  });
  let picked: number[] = [];
  const pickRan = liveness.state === "enabled" && args.includes("--pick");
  if (pickRan) {
    const run = spawnSync(process.execPath, ["scripts/factory/admission.ts", "--pick"], { encoding: "utf8" });
    if (run.status !== 0) {
      console.error(`queue-liveness: admission --pick failed (${run.status})\n${run.stderr ?? ""}`);
      return 1;
    }
    picked = (run.stdout ?? "").split("\n").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  }
  console.log(renderLiveness(liveness, picked, pickRan));
  return 0;
}

if (process.argv[1]?.endsWith("queue-liveness.ts")) process.exitCode = main(process.argv.slice(2));
