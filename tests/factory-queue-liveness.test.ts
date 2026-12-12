import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { queueLiveness, renderLiveness } from "../scripts/factory/queue-liveness.ts";

test("disabled wake paths name the precise reason and the owner action", () => {
  const paused = queueLiveness({ paused: "true", auxiliary: "true", appId: "1", model: "m" });
  assert.equal(paused.state, "paused");
  assert.match(paused.ownerAction ?? "", /FACTORY_PAUSED=false/);

  const aux = queueLiveness({ paused: "false", auxiliary: "", appId: "1", model: "m" });
  assert.equal(aux.state, "auxiliary-disabled");
  assert.match(aux.reason, /NOT reconsidered automatically/);
  assert.match(aux.ownerAction ?? "", /FACTORY_AUXILIARY=true/);

  const identity = queueLiveness({ paused: "false", auxiliary: "true", appId: "", model: "m" });
  assert.equal(identity.state, "identity-unconfigured");
  assert.match(identity.reason, /FACTORY_APP_ID missing/);

  const on = queueLiveness({ paused: "false", auxiliary: "true", appId: "1", model: "m" });
  assert.equal(on.state, "enabled");
  assert.equal(on.ownerAction, null);
  assert.match(renderLiveness(on, [56, 58], true), /#56, #58/);
  assert.match(renderLiveness(aux, []), /Owner action: set FACTORY_AUXILIARY=true/);

  // Unset/empty/other FACTORY_PAUSED mirrors the job gate (== 'false'),
  // so it can never read as enabled.
  for (const paused of [undefined, "", "0", "FALSE"]) {
    const unset = queueLiveness({ paused, auxiliary: "true", appId: "1", model: "m" });
    assert.equal(unset.state, "paused", String(paused));
    assert.match(unset.ownerAction ?? "", /FACTORY_PAUSED=false/);
  }
  assert.match(queueLiveness({ auxiliary: "true" }).reason, /is unset/);

  // Enabled but the pick never ran: no empty-queue claim.
  const noPick = renderLiveness(on, []);
  assert.doesNotMatch(noPick, /eligible right now/);
  assert.match(renderLiveness(on, [], true), /admission --pick is empty/);
});

test("the janitor workflow reports liveness read-only and enables nothing", () => {
  const workflow = readFileSync(new URL("../.github/workflows/factory-janitor.yml", import.meta.url), "utf8");
  const statusJob = workflow.slice(
    workflow.indexOf("\n  queue-status:"),
    workflow.indexOf("\n  janitor:"),
  );
  assert.ok(statusJob.length > 0);
  assert.match(statusJob, /queue-liveness\.ts --pick/);
  assert.doesNotMatch(statusJob, /actions:\s*write/);
  assert.doesNotMatch(statusJob, /gh workflow run/);
  // The wake job keeps its existing gates and cadence; nothing here flips a var.
  assert.match(workflow, /cron:\s*"\*\/15 \* \* \* \*"/);
  assert.match(workflow.slice(workflow.indexOf("\n  wake:"), workflow.indexOf("\n  queue-status:")), /FACTORY_AUXILIARY == 'true'/);
  assert.doesNotMatch(workflow, /FACTORY_AUXILIARY:\s*["']?true/);
});

test("CLI names the disabled reason from env without touching GitHub", () => {
  const script = new URL("../scripts/factory/queue-liveness.ts", import.meta.url).pathname;
  const run = (env: Record<string, string>) => spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  const disabled = run({ FACTORY_PAUSED: "false", FACTORY_AUXILIARY: "", FACTORY_APP_ID: "1", FACTORY_MODEL: "m" });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stdout, /auxiliary-disabled/);
  assert.match(disabled.stdout, /set FACTORY_AUXILIARY=true/);

  const paused = run({ FACTORY_PAUSED: "true", FACTORY_AUXILIARY: "true", FACTORY_APP_ID: "1", FACTORY_MODEL: "m" });
  assert.match(paused.stdout, /State: paused/);

  const envUnset = { ...process.env, FACTORY_PAUSED: "", FACTORY_AUXILIARY: "true", FACTORY_APP_ID: "1", FACTORY_MODEL: "m" };
  const unset = spawnSync(process.execPath, [script], { encoding: "utf8", env: envUnset });
  assert.match(unset.stdout, /State: paused/);
  assert.match(unset.stdout, /is unset/);

  const enabledNoPick = run({ FACTORY_PAUSED: "false", FACTORY_AUXILIARY: "true", FACTORY_APP_ID: "1", FACTORY_MODEL: "m" });
  assert.match(enabledNoPick.stdout, /State: enabled/);
  assert.doesNotMatch(enabledNoPick.stdout, /eligible right now/);
});
