import assert from "node:assert/strict";
import { test } from "node:test";
import { isSchedulerApp } from "../scripts/factory/operations.ts";

test("an app named *-scheduler restarts with the scheduler token, any other with the deploy token", () => {
  for (const app of ["app-scheduler", "web-scheduler", "a.b-scheduler"]) assert.equal(isSchedulerApp(app), true, app);
  for (const app of ["app", "scheduler", "scheduler-app", "app-scheduler-2", "app_scheduler"]) assert.equal(isSchedulerApp(app), false, app);
});
