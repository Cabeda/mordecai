import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedEvents, deriveState, transition,
  type AdmissionFacts, type DeliveryState,
} from "../scripts/factory/delivery-state.ts";

const facts = (over: Partial<AdmissionFacts> = {}): AdmissionFacts => ({
  queueEligible: true,
  attemptsToday: 0,
  issueAttemptsSinceResume: 0,
  attemptsPerTask: 2,
  issuesPerDay: 3,
  ...over,
});
const admit = (state: DeliveryState, over: Partial<AdmissionFacts> = {}, runId = "r1", attempt = "1") =>
  transition(state, { type: "AdmissionRequested", runId, attempt, facts: facts(over) });

test("admission guards: queue, daily budget, and per-issue budget defer with named reasons", () => {
  const unqueued = admit({ kind: "available" }, { queueEligible: false, deferKind: "capacity", deferDetail: "cap 2" });
  assert.equal(unqueued.state.kind, "deferred");
  if (unqueued.state.kind === "deferred") assert.equal(unqueued.state.reason, "capacity");

  const daily = admit({ kind: "available" }, { attemptsToday: 3 });
  assert.equal(daily.state.kind, "deferred");
  if (daily.state.kind === "deferred") assert.equal(daily.state.reason, "daily-budget");

  const issue = admit({ kind: "available" }, { issueAttemptsSinceResume: 2 });
  if (issue.state.kind === "deferred") assert.equal(issue.state.reason, "issue-budget");

  const granted = admit({ kind: "deferred", reason: "daily-budget", detail: null });
  assert.deepEqual(granted.state, { kind: "reserved", runId: "r1", attempt: "1" });
  assert.deepEqual(granted.effects, [{ type: "ReserveAttempt", runId: "r1", attempt: "1" }]);
});

test("claim lifecycle: reserve → lease → verify → work, with holder fencing", () => {
  const reserved = admit({ kind: "available" }).state;
  const leased = transition(reserved, { type: "ClaimRequested", runId: "r1", at: "2026-12-13T10:00:00Z" });
  assert.equal(leased.state.kind, "leased");
  assert.deepEqual(leased.effects, [{ type: "WriteLease", runId: "r1" }]);

  // Foreign claim is rejected, state unchanged.
  const foreign = transition(leased.state, { type: "ClaimRequested", runId: "r2", at: "2026-12-13T10:01:00Z" });
  assert.match(foreign.rejection ?? "", /already leased by run r1/);
  assert.equal(foreign.state.kind, "leased");

  // Own re-claim refreshes the lease timestamp.
  const refresh = transition(leased.state, { type: "ClaimRequested", runId: "r1", at: "2026-12-13T10:05:00Z" });
  assert.equal(refresh.rejection, null);
  if (refresh.state.kind === "leased") assert.equal(refresh.state.leasedAt, "2026-12-13T10:05:00Z");

  // Verify: wrong attempt and unreserved both refuse with the fence reasons.
  const wrongAttempt = transition(refresh.state, { type: "ClaimVerified", runId: "r1", attempt: "2", reserved: false });
  assert.match(wrongAttempt.rejection ?? "", /no reservation for run r1 attempt 2/);
  const verified = transition(refresh.state, { type: "ClaimVerified", runId: "r1", attempt: "1", reserved: true });
  assert.equal(verified.state.kind, "working");
  assert.deepEqual(verified.effects, [{ type: "StartWork", runId: "r1", attempt: "1" }]);

  // Expiry frees a held lease but never mid-work.
  assert.equal(transition(leased.state, { type: "LeaseExpired" }).state.kind, "available");
  assert.match(transition(verified.state, { type: "LeaseExpired" }).rejection ?? "", /no expiring/);
});

test("release and settlement: holder-only release; every terminal outcome settles", () => {
  const leased: DeliveryState = { kind: "leased", runId: "r1", attempt: "1", leasedAt: "2026-12-13T10:00:00Z" };
  const working: DeliveryState = { kind: "working", runId: "r1", attempt: "1" };
  assert.match(transition(leased, { type: "ReleaseRequested", runId: "r2" }).rejection ?? "", /belongs to run r1/);
  const released = transition(working, { type: "ReleaseRequested", runId: "r1" });
  assert.equal(released.state.kind, "available");
  assert.deepEqual(released.effects, [{ type: "ReleaseLease", runId: "r1" }]);

  for (const outcome of ["completed", "no-evidence", "blocked-technical", "blocked-decision"] as const) {
    const done = transition(working, { type: "Terminal", runId: "r1", outcome });
    assert.equal(done.state.kind, "settled", outcome);
    assert.deepEqual(done.effects, [{ type: "ReleaseLease", runId: "r1" }], outcome);
  }
  for (const outcome of ["infra-failure", "declined-claim"] as const) {
    const done = transition(working, { type: "Terminal", runId: "r1", outcome });
    assert.deepEqual(done.effects, [
      { type: "ReleaseLease", runId: "r1" },
      { type: "RefundAttempt", runId: "r1", attempt: "1" },
    ], outcome);
  }
  // Foreign terminal and double-settle are rejected, never silently applied.
  assert.match(transition(working, { type: "Terminal", runId: "r2", outcome: "completed" }).rejection ?? "", /belongs to run r1/);
  const settled = transition(working, { type: "Terminal", runId: "r1", outcome: "completed" }).state;
  assert.match(transition(settled, { type: "Terminal", runId: "r1", outcome: "completed" }).rejection ?? "", /already settled/);
});

test("deriveState precedence and allowedEvents visibility", () => {
  assert.deepEqual(deriveState({}), { kind: "available" });
  assert.deepEqual(
    deriveState({ reservation: { runId: "r1", attempt: "2" } }),
    { kind: "reserved", runId: "r1", attempt: "2" },
  );
  // Lease wins over a bare reservation; the lease holder's own reservation
  // supplies the attempt.
  assert.deepEqual(
    deriveState({
      liveLease: { runId: "r1", at: "2026-12-13T10:00:00Z" },
      reservation: { runId: "r1", attempt: "2" },
    }),
    { kind: "leased", runId: "r1", attempt: "2", leasedAt: "2026-12-13T10:00:00Z" },
  );
  assert.deepEqual(allowedEvents({ kind: "available" }), ["AdmissionRequested"]);
  assert.deepEqual(allowedEvents({ kind: "settled", outcome: "completed" }), []);
  assert.ok(allowedEvents({ kind: "leased", runId: "r1", attempt: "1", leasedAt: "2026-12-13T10:00:00Z" }).includes("ClaimVerified"));
});
