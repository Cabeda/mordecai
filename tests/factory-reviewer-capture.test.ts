import assert from "node:assert/strict";
import { test } from "node:test";
import { boundPrJson } from "../scripts/factory/bound-pr-json.mjs";

const comment = (i: number, pad = 4500) => ({ id: i, body: "x".repeat(pad) });

test("a small payload is unchanged (details preserved verbatim)", () => {
  const payload = { number: 1, headRefOid: "a".repeat(40), comments: [comment(1, 10)] };
  const { text, keep } = boundPrJson(payload);
  assert.equal(keep, 25);
  assert.deepEqual(JSON.parse(text), payload);
});

test("a 61-comment payload over the cap shrinks to the most recent comments that fit", () => {
  const comments = Array.from({ length: 61 }, (_, i) => comment(i));
  const payload = { number: 2260, headRefOid: "b".repeat(40), body: "post", comments };
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) > 262144);
  const { text, keep } = boundPrJson(payload);
  assert.ok(Buffer.byteLength(text) <= 262144);
  assert.ok(keep < 61);
  const bounded = JSON.parse(text);
  assert.equal(bounded.headRefOid, payload.headRefOid);
  assert.deepEqual(bounded.comments.map((c: { id: number }) => c.id),
    comments.slice(-keep).map((c) => c.id));
});

test("a payload too large even with no comments fails loudly, with sizes", () => {
  const payload = { number: 1, body: "x".repeat(300000), comments: [comment(1)] };
  assert.throws(() => boundPrJson(payload), /exceeds 262144 bytes even with no comments/);
});
