import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * #2406: the fix loop parked a Change on a blocker Issue it had filed itself,
 * but only the owner can apply the label the picker reads, so nothing ever
 * picked the blocker up. The per-run delivery machine (delivery-state.ts)
 * cannot see this: the blocker lives in another workflow, label and run.
 *
 * This file models the cross-object lifecycle issue ⇄ Change as a small state
 * machine and pins the parking rule that keeps every reachable state drainable.
 * The model is not the implementation; the second test ties it to the workflow.
 */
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

test("the parking branch escalates to the owner instead of promising self-resume", () => {
  const start = workflow.indexOf("**Parked on an unrelated blocker.**");
  assert.notEqual(start, -1, "the parking branch must exist");
  const branch = workflow.slice(workflow.lastIndexOf("HANDOFF_DIR/blocker.md", start), workflow.indexOf("exit 0", start));
  assert.match(branch, /loadConfig\(\)\.owner/, "the comment names the configured owner");
  assert.match(branch, /@\$owner/, "and mentions them");
  assert.match(branch, /--add-label needs-human/, "the Change enters the owner's needs-human lane");
  assert.doesNotMatch(branch, /no owner action needed/, "the parked state may not claim it needs no owner");
});
