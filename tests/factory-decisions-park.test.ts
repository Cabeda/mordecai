import "./fixtures/scrub-env.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));

// A parked Change whose blocker Issue was deleted after the park marker was
// posted: fetching the blocker 404s in production (gh exits non-zero), and
// execFileSync throws. The sweep must isolate that failure to the parked
// Change instead of crash-looping every fifteen minutes.
function sweepParked(t: { after: (fn: () => void) => void }, parkedComments: object[]) {
  const dir = mkdtempSync(join(tmpdir(), "factory-park-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(log, "");
  const parked = { number: 7, state: "open", labels: [{ name: "factory:blocked" }] };
  const decided = { number: 8, state: "open", labels: [{ name: "needs-human" }] };
  const comments: Record<number, object[]> = {
    7: parkedComments,
    8: [{ body: "/factory resume", created_at: "2026-01-03T10:02:00Z", user: { login: "owner" } }],
  };
  const events: Record<number, object[]> = {
    7: [{ id: 501, event: "labeled", label: { name: "factory:blocked" }, created_at: "2026-01-03T10:00:00Z" }],
    8: [{ id: 501, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T09:00:00Z" }],
  };
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_GH_CALLS, JSON.stringify(args) + "\\n");
const parked = ${JSON.stringify(parked)};
const decided = ${JSON.stringify(decided)};
const comments = ${JSON.stringify(comments)};
const events = ${JSON.stringify(events)};
const reply = value => console.log(JSON.stringify([value]));
if (args[0] === "api" && args[1] === "--method") process.exit(0);
if (args[0] === "api") {
  const endpoint = args[1];
  if (endpoint.includes("/issues/44")) { process.stderr.write("HTTP 404\\n"); process.exit(1); }
  if (endpoint.includes("/comments?")) reply(comments[Number(endpoint.match(/issues\\/(\\d+)/)[1])] ?? []);
  else if (endpoint.includes("/events?")) reply(events[Number(endpoint.match(/issues\\/(\\d+)/)[1])] ?? []);
  else if (endpoint.includes("labels=factory%3Ablocked") || endpoint.includes("labels=factory:blocked")) reply([parked]);
  else if (endpoint.includes("labels=needs-human")) reply([decided]);
  else reply([]);
} else if (args[0] === "label" && args[1] === "create") {
  // Recorded above; the in-memory label registry does not need the new label.
} else if (args[0] === "issue" && (args[1] === "comment" || args[1] === "edit")) {
  // Recorded above.
} else {
  process.stderr.write("unexpected gh call: " + args.join(" ") + "\\n");
  process.exit(1);
}
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, ["scripts/factory/decisions.ts"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_GH_CALLS: log, GITHUB_OUTPUT: "",
      GITHUB_REPOSITORY: "owner/repo", FACTORY_OWNER: "owner", FACTORY_DECISION_TARGET: "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return { stdout: result.stdout, calls: readFileSync(log, "utf8") };
}

const parkMarker = { body: "<!-- factory:blocked-by:#44 -->", created_at: "2026-01-03T09:59:58Z", user: { login: "mordecai-factory[bot]" } };

test("a deleted blocker does not abort the sweep or auto-resume the parked Change", t => {
  const { stdout, calls } = sweepParked(t, [parkMarker]);
  // Issue 8's owner resume was processed after the parked Change was skipped.
  assert.match(stdout, /resumed=true/);
  assert.match(calls, /"issue","comment","8"/);
  assert.match(calls, /labels\/needs-human/);
  // The no-decision parked Change was NOT auto-resumed: no ack, no removal.
  assert.doesNotMatch(calls, /"issue","comment","7"/);
  assert.doesNotMatch(calls, /issues\/7\/labels/);
});

test("an owner resume on the deleted-blocker Change itself still clears its holds", t => {
  const { stdout, calls } = sweepParked(t, [
    parkMarker,
    { body: "/factory resume", created_at: "2026-01-03T10:02:00Z", user: { login: "owner" } },
  ]);
  assert.match(stdout, /resumed=true/);
  assert.match(calls, /"issue","comment","7"/);
  assert.match(calls, /factory:resuming/);
  assert.match(calls, /issues\/7\/labels\/factory%3Ablocked/);
  // Later targets still processed after the fall-through.
  assert.match(calls, /"issue","comment","8"/);
});
