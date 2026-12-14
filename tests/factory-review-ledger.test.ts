import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReviewPlan, extractFindingsLedger } from "../scripts/factory/review-plan.ts";

const small = "diff --git a/src/lib/a.ts b/src/lib/a.ts\n--- a/src/lib/a.ts\n+++ b/src/lib/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
const head = "1".repeat(40);
const oldHead = "3".repeat(40);
const patch = "f".repeat(40);
const now = "2026-01-03T12:00:00Z";

test("ledger parses legacy numbered headings, Blocker headings and Follow-up lines", () => {
  const body = [
    "## Prior status",
    "### 1. [security] [qa] Sole-candidate admission",
    "body text",
    "## Blocker 2 — [qa] Banner payment roll",
    "Follow-up: [security] The legacy no-Game snapshot bridge",
    "Follow-up: PATCH ELO replay pairing",
  ].join("\n");
  assert.deepEqual(extractFindingsLedger(body), [
    { id: "B1", kind: "blocker", title: "[security] [qa] Sole-candidate admission" },
    { id: "B2", kind: "blocker", title: "[qa] Banner payment roll" },
    { id: "F1", kind: "follow-up", title: "[security] The legacy no-Game snapshot bridge" },
    { id: "F2", kind: "follow-up", title: "PATCH ELO replay pairing" },
  ]);
});

test("ledger parses explicit stable ids and assigns bare entries the next free id", () => {
  const body = [
    "### B2. Second blocker",
    "### B1. First blocker",
    "- F1: First follow-up",
    "- F2: Second follow-up",
    "### 9. Legacy blocker",
    "Follow-up: Bare follow-up",
  ].join("\n");
  assert.deepEqual(extractFindingsLedger(body), [
    { id: "B2", kind: "blocker", title: "Second blocker" },
    { id: "B1", kind: "blocker", title: "First blocker" },
    { id: "F1", kind: "follow-up", title: "First follow-up" },
    { id: "F2", kind: "follow-up", title: "Second follow-up" },
    { id: "B9", kind: "blocker", title: "Legacy blocker" },
    { id: "F3", kind: "follow-up", title: "Bare follow-up" },
  ]);
});

test("ledger ignores non-finding headings and bounds long or numerous entries", () => {
  const body = [
    "## Summary",
    "### Notes",
    "### B1. " + "x".repeat(400),
    ...Array.from({ length: 30 }, (_, i) => `- F${i + 10}: extra ${i}`),
  ].join("\n");
  const entries = extractFindingsLedger(body);
  assert.equal(entries[0].id, "B1");
  assert.equal(entries[0].title.length, 160);
  assert.equal(entries.length, 20);
});

test("review plan carries the prior ledger and turns a new head into verification mode", () => {
  const body = [
    "### 1. First blocker",
    "## Blocker 2 — Second blocker",
    "Follow-up: Later work",
    "<!-- factory:verdict:refuse -->",
    `<!-- factory:reviewed:${oldHead}:${patch}:${"a".repeat(64)} -->`,
  ].join("\n");
  const prior = {
    number: 9, headRefOid: head, baseRefOid: "0".repeat(40),
    comments: [{ body, createdAt: now, author: { login: "mordecai-factory[bot]" } }],
    reviews: [],
  };
  const plan = buildReviewPlan(prior, small, "e".repeat(40));
  assert.deepEqual(plan.priorLedger, [
    { id: "B1", kind: "blocker", title: "First blocker" },
    { id: "B2", kind: "blocker", title: "Second blocker" },
    { id: "F1", kind: "follow-up", title: "Later work" },
  ]);
  assert.equal(plan.verificationMode, true);
  // Same head as the signed verdict: not a later verification pass.
  const sameHead = buildReviewPlan({ ...prior, headRefOid: oldHead }, small, "f".repeat(40));
  assert.equal(sameHead.verificationMode, false);
  assert.equal(sameHead.carryOver, false);
  // Merge-only push carrying the same patch-id: the agent is skipped.
  const carried = buildReviewPlan(prior, small, patch);
  assert.equal(carried.carryOver, true);
  assert.equal(carried.verificationMode, false);
});

test("first review has an empty ledger and no verification mode", () => {
  const plan = buildReviewPlan(
    { number: 9, headRefOid: head, baseRefOid: "0".repeat(40), comments: [], reviews: [] },
    small,
    patch,
  );
  assert.deepEqual(plan.priorLedger, []);
  assert.equal(plan.verificationMode, false);
});
