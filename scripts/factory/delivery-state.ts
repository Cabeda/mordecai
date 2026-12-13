/**
 * Delivery state machine (#53/#67/#69): the admission → reserve → lease →
 * work → settlement lifecycle as one explicit, pure transition table.
 *
 * The lifecycle used to be implicit across workflow `if:`s, labels, lease and
 * attempt comments, and several scripts — which made illegal states
 * representable (leased with no work, work without a claim, a held lease after
 * a blocked run) and each fix a new special case. Here every state is a
 * discriminated union, every event either transitions with named effects or
 * is rejected with the guard that failed, and terminal settlement is
 * exhaustive: every outcome releases the lease, infra failures refund the
 * attempt, completed/blocked work consumes it.
 *
 * This module is pure and dependency-free: callers derive the current state
 * from GitHub evidence (`deriveState`), call `transition`, then execute the
 * returned effects through their own adapters (gh writes in workflows). The
 * ledger remains the projection of issue history; this machine is the
 * per-run lifecycle the workflows step through.
 */

export type DeferReason =
  | "daily-budget"
  | "issue-budget"
  | "capacity"
  | "queue-rank"
  | "risk-lane"
  | "blocked"
  | "unknown";

export type TerminalOutcome =
  | "completed"
  | "no-evidence"
  | "infra-failure"
  | "blocked-technical"
  | "blocked-decision"
  | "declined-claim";

export type DeliveryState =
  | { kind: "available" }
  | { kind: "deferred"; reason: DeferReason; detail: string | null }
  | { kind: "reserved"; runId: string; attempt: string }
  | { kind: "leased"; runId: string; attempt: string; leasedAt: string }
  | { kind: "working"; runId: string; attempt: string }
  | { kind: "settled"; outcome: TerminalOutcome };

export interface AdmissionFacts {
  /** Picker/decideAdmission eligibility (rank, cap, lane, labels) already decided. */
  queueEligible: boolean;
  deferKind?: DeferReason;
  deferDetail?: string | null;
  attemptsToday: number;
  issueAttemptsSinceResume: number;
  attemptsPerTask: number;
  issuesPerDay: number;
}

export type DeliveryEvent =
  | { type: "AdmissionRequested"; runId: string; attempt: string; facts: AdmissionFacts }
  | { type: "ClaimRequested"; runId: string; at: string }
  | { type: "ClaimVerified"; runId: string; attempt: string; reserved: boolean }
  | { type: "WorkStarted"; runId: string }
  | { type: "LeaseExpired" }
  | { type: "ReleaseRequested"; runId: string }
  | { type: "Terminal"; runId: string; outcome: TerminalOutcome };

export type DeliveryEffect =
  | { type: "ReserveAttempt"; runId: string; attempt: string }
  | { type: "WriteLease"; runId: string }
  | { type: "ReleaseLease"; runId: string }
  | { type: "RefundAttempt"; runId: string; attempt: string }
  | { type: "StartWork"; runId: string; attempt: string }
  | { type: "Decline"; reason: string };

export interface TransitionResult {
  state: DeliveryState;
  effects: DeliveryEffect[];
  rejection: string | null;
}

/** Settlement effects per terminal outcome — the exhaustive table #67 needs. */
export const SETTLEMENT_EFFECTS: Record<TerminalOutcome, Array<"release" | "refund" | "consume">> = {
  "completed": ["release", "consume"],
  "no-evidence": ["release", "consume"],
  "infra-failure": ["release", "refund"],
  "blocked-technical": ["release", "consume"],
  "blocked-decision": ["release", "consume"],
  "declined-claim": ["release", "refund"],
};

const reject = (state: DeliveryState, rejection: string): TransitionResult => ({
  state,
  effects: [],
  rejection,
});

export function transition(state: DeliveryState, event: DeliveryEvent): TransitionResult {
  switch (event.type) {
    case "AdmissionRequested": {
      if (state.kind === "reserved" || state.kind === "leased" || state.kind === "working") {
        return reject(state, `already leased by run ${state.runId}`);
      }
      if (state.kind === "settled") return reject(state, "run already settled");
      const f = event.facts;
      if (!f.queueEligible) {
        const kind = f.deferKind ?? "queue-rank";
        return {
          state: { kind: "deferred", reason: kind, detail: f.deferDetail ?? null },
          effects: [{ type: "Decline", reason: f.deferDetail ?? kind }],
          rejection: null,
        };
      }
      if (f.attemptsToday >= f.issuesPerDay) {
        return {
          state: { kind: "deferred", reason: "daily-budget", detail: "Daily issue budget exhausted" },
          effects: [{ type: "Decline", reason: "Daily issue budget exhausted" }],
          rejection: null,
        };
      }
      if (f.issueAttemptsSinceResume >= f.attemptsPerTask) {
        return {
          state: { kind: "deferred", reason: "issue-budget", detail: "Issue attempt budget exhausted" },
          effects: [{ type: "Decline", reason: "Issue attempt budget exhausted" }],
          rejection: null,
        };
      }
      return {
        state: { kind: "reserved", runId: event.runId, attempt: event.attempt },
        effects: [{ type: "ReserveAttempt", runId: event.runId, attempt: event.attempt }],
        rejection: null,
      };
    }
    case "ClaimRequested": {
      if (state.kind === "reserved") {
        if (state.runId !== event.runId) return reject(state, `already leased by run ${state.runId}`);
        return {
          state: { kind: "leased", runId: event.runId, attempt: state.attempt, leasedAt: event.at },
          effects: [{ type: "WriteLease", runId: event.runId }],
          rejection: null,
        };
      }
      if (state.kind === "leased") {
        if (state.runId !== event.runId) return reject(state, `already leased by run ${state.runId}`);
        // Own-lease refresh (re-run attempt of the same workflow run).
        return {
          state: { ...state, leasedAt: event.at },
          effects: [{ type: "WriteLease", runId: event.runId }],
          rejection: null,
        };
      }
      return reject(state, `attempt not reserved for run ${event.runId}`);
    }
    case "ClaimVerified": {
      if (state.kind !== "leased") return reject(state, "no live claim");
      if (state.runId !== event.runId) return reject(state, `claim belongs to run ${state.runId}`);
      if (!event.reserved || state.attempt !== event.attempt) {
        return reject(state, `no reservation for run ${event.runId} attempt ${event.attempt}`);
      }
      return {
        state: { kind: "working", runId: event.runId, attempt: event.attempt },
        effects: [{ type: "StartWork", runId: event.runId, attempt: event.attempt }],
        rejection: null,
      };
    }
    case "WorkStarted": {
      if (state.kind !== "working" || state.runId !== event.runId) {
        return reject(state, "work requires a verified claim");
      }
      return { state, effects: [], rejection: null };
    }
    case "LeaseExpired": {
      if (state.kind === "leased") return { state: { kind: "available" }, effects: [], rejection: null };
      return reject(state, "no expiring lease");
    }
    case "ReleaseRequested": {
      if (state.kind !== "leased" && state.kind !== "working") return reject(state, "no live lease");
      if (state.runId !== event.runId) return reject(state, `lease belongs to run ${state.runId}`);
      return {
        state: { kind: "available" },
        effects: [{ type: "ReleaseLease", runId: event.runId }],
        rejection: null,
      };
    }
    case "Terminal": {
      if (state.kind === "settled") return reject(state, "run already settled");
      if (state.kind === "available" || state.kind === "deferred") {
        return reject(state, "no live run to settle");
      }
      if (state.runId !== event.runId) return reject(state, `lease belongs to run ${state.runId}`);
      const effects: DeliveryEffect[] = [];
      for (const effect of SETTLEMENT_EFFECTS[event.outcome]) {
        if (effect === "release") effects.push({ type: "ReleaseLease", runId: event.runId });
        if (effect === "refund") effects.push({ type: "RefundAttempt", runId: event.runId, attempt: state.attempt });
      }
      return { state: { kind: "settled", outcome: event.outcome }, effects, rejection: null };
    }
  }
}

/** Event types that can transition (not reject) from this state. */
export function allowedEvents(state: DeliveryState): DeliveryEvent["type"][] {
  switch (state.kind) {
    case "available":
    case "deferred": return ["AdmissionRequested"];
    case "reserved": return ["ClaimRequested", "Terminal"];
    case "leased": return ["ClaimRequested", "ClaimVerified", "LeaseExpired", "ReleaseRequested", "Terminal"];
    case "working": return ["WorkStarted", "ReleaseRequested", "Terminal"];
    case "settled": return [];
  }
}

/**
 * Derive the current state from GitHub evidence: the live lease (if any) and
 * this run's reservation. A reserved-but-unleased run is `reserved`; a lease
 * by another run is `leased` under that run.
 */
export function deriveState(input: {
  liveLease?: { runId: string; at: string } | null;
  reservation?: { runId: string; attempt: string } | null;
}): DeliveryState {
  if (input.liveLease) {
    return {
      kind: "leased",
      runId: input.liveLease.runId,
      attempt: input.reservation?.runId === input.liveLease.runId ? input.reservation.attempt : "",
      leasedAt: input.liveLease.at,
    };
  }
  if (input.reservation) {
    return { kind: "reserved", runId: input.reservation.runId, attempt: input.reservation.attempt };
  }
  return { kind: "available" };
}
