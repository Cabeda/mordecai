import assert from "node:assert/strict";
import { test } from "node:test";
import { collectBacklog, renderBacklog } from "../scripts/factory/backlog-report.ts";

test("the backlog includes every issue page and reports the next route without promoting", () => {
  const issue = (number: number, labels: string[], extra = {}) => ({ number, labels: labels.map(name => ({ name })), ...extra });
  const commands: string[][] = [];
  const report = collectBacklog("Cabeda/example", "ready-for-agent", "factory:blocked", args => {
    commands.push(args);
    return JSON.stringify(args.some(arg => arg.includes("/issues?")) ? [
      [issue(90, ["ready-for-agent", "factory:blocked"]), issue(91, ["ready-for-agent"]), issue(12, [], { pull_request: {} })],
      [issue(4, ["wayfinder:grilling"]), issue(5, ["factory:explored"]), issue(6, []), issue(7, ["wayfinder:map"]), issue(8, ["ready-for-agent"])],
    ] : [[{ number: 12, head: { ref: "factory/91-work", repo: { full_name: "Cabeda/example" } } }]]);
  });
  assert.equal(commands.length, 2);
  assert.ok(commands.every(args => args[0] === "api" && args.includes("--paginate") && args.includes("--slurp")));
  assert.deepEqual(report.map(row => [row.number, row.route, row.change]), [
    [4, "Human-routed", undefined],
    [5, "Expert finding", undefined],
    [6, "Needs triage", undefined],
    [7, "Planning map", undefined],
    [8, "Offered to factory", undefined],
    [90, "Hold to diagnose", undefined],
    [91, "Open factory PR", 12],
  ]);
  assert.match(renderBacklog("Cabeda/example", report), /7 open issues scanned/);
  assert.match(renderBacklog("Cabeda/example", report), /pull\/12/);
});

test("incomplete or invalid pages fail instead of reporting an empty backlog", () => {
  assert.throws(() => collectBacklog("Cabeda/example", "ready-for-agent", "factory:blocked", () => "{}"), /issue inventory/);
});
