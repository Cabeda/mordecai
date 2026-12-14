import assert from "node:assert/strict";
import { test } from "node:test";
import { triageMode } from "../scripts/factory/config.mjs";
import { TRIAGE_DECISION, TRIAGE_READY, triageAction } from "../scripts/factory/triage.ts";
import { isFactoryCommand } from "../scripts/factory/verdict-ledger.ts";

const owner = "Cabeda";
const publishers = [owner, "convocados-factory[bot]"];
const ready = "ready-for-agent";
const blocked = "factory:blocked";
const assessed = (body: string) => ({ author: "convocados-factory[bot]", body });
const byOwner = (body: string) => ({ author: owner, body });
const decide = (mode: "off" | "advise" | "handle", labels: string[], comments: Array<{ author: string; body: string }>) =>
  triageAction(mode, { labels: labels.map(name => ({ name })) }, comments, owner, publishers, ready, blocked);

test("triageMode defaults off, maps legacy promoteIssues to handle, rejects junk", () => {
  assert.equal(triageMode({ autonomy: {} }), "off");
  assert.equal(triageMode({ autonomy: { promoteIssues: true } }), "handle");
  assert.equal(triageMode({ autonomy: { promoteIssues: true, triageMode: "advise" } }), "advise");
  assert.equal(triageMode({ autonomy: { triageMode: "off" } }), "off");
  assert.throws(() => triageMode({ autonomy: { triageMode: "yolo" } }), /triageMode/);
});

test("off never offers, whatever the assessment says", () => {
  assert.equal(decide("off", [], [assessed(TRIAGE_READY)]), "skip");
});

test("handle offers on a publisher ready assessment, never on a decision", () => {
  assert.equal(decide("handle", [], [assessed(TRIAGE_READY)]), "offer");
  assert.equal(decide("handle", [], [assessed(TRIAGE_DECISION)]), "decision");
  assert.equal(decide("handle", [], []), "wait-assessment");
});

test("advise waits for the owner's agreement after the assessment", () => {
  assert.equal(decide("advise", [], [assessed(TRIAGE_READY)]), "wait-agree");
  assert.equal(decide("advise", [], [assessed(TRIAGE_READY), byOwner("/factory agree")]), "offer");
  // Agreement before the assessment, or from anyone else, does not count.
  assert.equal(decide("advise", [], [byOwner("/factory agree"), assessed(TRIAGE_READY)]), "wait-agree");
  assert.equal(decide("advise", [], [assessed(TRIAGE_READY), { author: "someone", body: "/factory agree" }]), "wait-agree");
});

test("held labels and forged markers never offer", () => {
  for (const label of [ready, blocked, "needs-human", "wayfinder:grilling", "factory:explored", "security"]) {
    assert.equal(decide("handle", [label], [assessed(TRIAGE_READY)]), "skip", label);
  }
  assert.equal(decide("handle", [], [{ author: "someone", body: TRIAGE_READY }]), "wait-assessment");
});

test("a factory command counts as its own line, not mid-sentence", () => {
  assert.equal(isFactoryCommand("/factory resume", "/factory resume"), true);
  assert.equal(isFactoryCommand("context\n/factory resume\n", "/factory resume"), true);
  assert.equal(isFactoryCommand("please /factory resume this", "/factory resume"), false);
  assert.equal(isFactoryCommand(null, "/factory resume"), false);
});

test("the latest assessment wins", () => {
  assert.equal(decide("handle", [], [assessed(TRIAGE_READY), assessed(TRIAGE_DECISION)]), "decision");
  assert.equal(decide("handle", [], [assessed(TRIAGE_DECISION), assessed(TRIAGE_READY)]), "offer");
});
