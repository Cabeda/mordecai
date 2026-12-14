import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

/**
 * #2406: the fix loop parked a Change on a blocker Issue it had filed itself,
 * but only the owner can apply the label the picker reads, so nothing ever
 * picked the blocker up. The per-run delivery machine (delivery-state.ts)
 * cannot see this: the blocker lives in another workflow, label and run.
 *
 * The first test models the cross-object lifecycle issue ⇄ Change as a small
 * state machine and pins the rule that keeps every reachable state drainable.
 * The other two tie that model to the workflow and to the decisions sweep.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(new URL("../.github/workflows/factory-fix-loop.yml", import.meta.url), "utf8");

type Hold = "factory:blocked" | "needs-human" | "none";

interface State {
  /** The blocker Issue carries the label the picker reads. */
  labelled: boolean;
  /** The blocker Issue was resolved. */
  closed: boolean;
  /** The Change's hold. `needs-human` means the owner was told. */
  hold: Hold;
}

const pickable = (s: State) => !s.closed && s.labelled;
const ownerTold = (s: State) => s.hold === "needs-human" || s.labelled;

/** One environment step: the factory picks the blocker, or the owner closes it. */
function next(s: State): State[] {
  const out: State[] = [];
  if (pickable(s)) out.push({ ...s, closed: true });
  if (!s.closed && ownerTold(s)) out.push({ ...s, closed: true });
  if (s.hold !== "none" && s.closed) out.push({ ...s, hold: "none" });
  return out;
}

/** Can the Change reach "blocker closed and hold released" from here? */
function drains(start: State): boolean {
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const s = queue.shift() as State;
    if (s.closed && s.hold === "none") return true;
    const key = JSON.stringify(s);
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push(...next(s));
  }
  return false;
}

test("an unlabelled blocker only drains if the owner was told (#2406)", () => {
  // The bug: the Change waits on a blocker nobody can pick, and nobody was told.
  assert.equal(drains({ labelled: false, closed: false, hold: "factory:blocked" }), false);
  // Self-pickup: the factory may label the blocker it filed.
  assert.equal(drains({ labelled: true, closed: false, hold: "factory:blocked" }), true);
  // Escalation: the owner is told, so they can close it.
  assert.equal(drains({ labelled: false, closed: false, hold: "needs-human" }), true);
  // A closed blocker always releases the hold.
  assert.equal(drains({ labelled: false, closed: true, hold: "factory:blocked" }), true);
});

test("the parking branch escalates only when its blocker is not pickable", () => {
  const start = workflow.indexOf("**Parked on an unrelated blocker.**");
  assert.notEqual(start, -1, "the parking branch must exist");
  const branch = workflow.slice(workflow.lastIndexOf("HANDOFF_DIR/blocker.md", start), workflow.indexOf("exit 0", start));
  assert.match(branch, /FACTORY_READY_LABEL:-ready-for-agent/, "the picker's own label name, not a hard-coded one");
  assert.match(branch, /blocker_labels=/, "the blocker's labels are read before escalating");
  assert.match(branch, /grep -Fxq -- "\$ready_label"/, "labels match by exact name, not substring");
  assert.match(branch, /\|\| blocker_labels=""/, "an unreadable label list still parks (and escalates)");
  assert.match(branch, /@\$owner/, "an unpickable blocker names the configured owner");
  assert.match(branch, /--add-label needs-human/, "and enters the owner's needs-human lane");
  assert.doesNotMatch(branch, /no owner action needed/, "the parked state may not claim it needs no owner");
});

/** Run the real decisions sweep against a fake `gh`, as the recovery tests do. */
function sweep(blockerClosed: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "factory-blocker-"));
  const log = join(dir, "calls");
  const publisher = "github-actions[bot]";
  const blockedAt = "2026-01-03T10:00:00Z";
  const fixture = {
    issue: [{
      number: 59, state: "open", pull_request: {},
      labels: [{ name: "factory:blocked" }, { name: "needs-human" }],
    }],
    events: [
      { id: 77, event: "labeled", label: { name: "factory:blocked" }, created_at: blockedAt },
      { id: 78, event: "labeled", label: { name: "needs-human" }, created_at: "2026-01-03T10:00:30Z" },
    ],
    comments: [{
      id: 1, body: "<!-- factory:blocked-by:#174 -->\nParked on an unrelated blocker.",
      created_at: blockedAt, user: { login: publisher },
    }],
  };
  writeFileSync(join(dir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const fixture = ${JSON.stringify(fixture)};
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TEST_GH_CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args[1] !== "--method") {
  const endpoint = args[1];
  if (endpoint.includes("/comments?")) console.log(JSON.stringify([fixture.comments]));
  else if (endpoint.includes("/events?")) console.log(JSON.stringify([fixture.events]));
  else if (/pulls\\/\\d+$/.test(endpoint)) console.log(JSON.stringify([{ head: { sha: "b".repeat(40) } }]));
  else {
    const blocker = endpoint.match(/issues\\/(\\d+)$/);
    if (blocker && blocker[1] !== "59") {
      console.log(JSON.stringify([{ number: Number(blocker[1]), state: ${JSON.stringify(blockerClosed ? "closed" : "open")}, labels: [] }]));
    } else {
      console.log(JSON.stringify([fixture.issue]));
    }
  }
}
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, ["scripts/factory/decisions.ts"], {
    cwd: root, encoding: "utf8",
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_GH_CALLS: log, GITHUB_OUTPUT: "",
      GITHUB_REPOSITORY: "owner/repo", FACTORY_DECISION_TARGET: "59",
      FACTORY_RUNTIME_SHA: "a".repeat(40), FACTORY_READY_LABEL: "",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return { dir, output: result.stdout.trim(), calls: readFileSync(log, "utf8") };
}

test("a parked Change carrying both holds resumes and loses both when its blocker closes", (t) => {
  const closed = sweep(true);
  t.after(() => rmSync(closed.dir, { recursive: true, force: true }));
  assert.equal(closed.output, "resumed=true");
  assert.match(closed.calls, /labels\/factory%3Ablocked/, "the park label is removed");
  assert.match(closed.calls, /labels\/needs-human/, "and the escalation label too");
  assert.match(closed.calls, /factory:unblocked:174/, "the resume is acknowledged");

  const open = sweep(false);
  t.after(() => rmSync(open.dir, { recursive: true, force: true }));
  assert.notEqual(open.output, "resumed=true", "an open blocker never resumes the Change");
});
