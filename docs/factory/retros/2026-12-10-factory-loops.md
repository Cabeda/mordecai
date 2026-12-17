# Factory loops: why Changes take six rounds, and the fixes that landed

Snapshot: 2026-12-10, GitHub `Cabeda/Convocados`. Sample: the 37 most recent
factory-authored Changes (App author or `factory/*` head) read through
`gh pr view --json commits,comments`. Counts below are from that sample;
per-PR detail is reproducible with the same queries.

## The numbers

| Signal | Value |
|---|---|
| Signed verdicts (`factory:verdict:`) | **141 across 37 Changes — 3.8 per Change** |
| Findings markers (`factory:findings`) | 68 |
| Recorded review Attempts | 74 (raw; resumes reset the ledger) |
| Mechanical-retry comments (`factory:retry`) | 11 |
| Merge commits merged into factory branches | **63** |
| Changes with ≥4 Attempts | 5 (Cabeda/convocados#2233: 14, Cabeda/convocados#2206: 13, Cabeda/convocados#2256: 7, Cabeda/convocados#2212 and Cabeda/convocados#2197: 4) |
| Changes with ≥3 merge commits | 9 |

The median Change is fine (1 Attempt). The loop problem is the tail: the
worst Changes spend 6–14 rounds, and every round is a full agent session, a
full Gate 1, and a full re-review. Four root causes account for nearly all of
it, and all four are in the runtime, not in the model.

## Root cause 1 — every round merged `main`, and every merge invalidated the review

`factory-fix-loop.yml` ran `git merge origin/main` unconditionally before
every repair round, even though the ledger had already computed the role
(`integrator` only when the Change conflicts). A merge commit changes the
head SHA; the signed verdict names the exact head SHA (`next-review.ts`
`needsReview`, publish signing); so each merge forced a fresh review of a
semantically unchanged diff.

Evidence: Cabeda/convocados#2231 carries nine merge commits and seven consecutive review
comments on successive merge-only heads (2026-12-10 14:55–15:52), identical in
substance. Cabeda/convocados#2256 and Cabeda/convocados#2206 each carry seven merge commits interleaved with
real fixes.

**Fix landed:** the integration step now runs only for `integrator` rounds
(CONFLICTING). Gate 1 already measures against the merge base
(`gate.sh --base main`), and GitHub merges a clean branch without our help.
The durable fix — verdicts keyed to the diff's patch-id instead of the head
SHA, so a merge-only head inherits its verdict — is P1 below; conditional
integration removes most of the churn without touching the signature format.

## Root cause 2 — one finding per round (whack-a-mole)

The Reviewer was instructed to read only the delta since the last signed
head, and the Fixer to make "the smallest change that answers the findings"
and re-run only the moved gate. Neither was asked to enumerate the paths
through the changed seam. The predictable result:

- Cabeda/convocados#2256 (payments): six rounds, each surfacing the next money path —
  `DELETE /cost` drops the roll, redeemed unit returned twice, `sent`
  self-report credits nothing, cancelled Game credited… each fix "stopped
  half a route short" (the Reviewer's words, round 2).
- Cabeda/convocados#2206 (digest settings): eight rounds — screenshot pair missing, digest
  fires 13×/hour, auto-confirm overwrites an explicit decline, push mute
  ignored, summary hardcoded English — one per round, several of them
  non-blocking polish that still cost a Fixer session, a Gate 1, and a
  re-review each.
- Cabeda/convocados#2297 (human-authored): ten signed reviews before approval.

**Fixes landed:**

- **Severity split (Reviewer).** Findings are now *blockers* (must change;
  carry `factory:findings`, verdict `refuse`) or *follow-ups* (listed, ride
  an `approve`, no marker, no round). Polish no longer spends a round.
- **Exhaustive first pass (Reviewer).** With no signed earlier head, the
  Reviewer must enumerate every blocker reachable from the diff in one
  comment — all callers and reverse paths of the changed seam. Later passes
  stay delta-bounded plus a sibling check on the seams the fix touched. A
  blocker saved for round two is now defined as a review defect.
- **Seam enumeration (Fixer, Factory agent, skill).** Before fixing — in
  issue mode and in repair mode — the implementer greps every caller and
  lists each path (entry points, reverse ops, error/empty states, platforms,
  locales) in the PR body under "Paths through the seam", fixes the shared
  answer once, and covers each path with a test or a why-not. The
  high-quality-pr skill now sends a Change back for a missing or incomplete
  Paths list, so the Reviewer checks a list instead of inventing one.

## Root cause 3 — mechanical deaths spent judgement budget and lost verdicts

- Cabeda/convocados#2233 burned Attempts 1–10 on a single head: nine rounds died mechanically
  (missing `google-services.json` on a fresh runner) before a technical
  block. The Attempt was recorded at round start and never refunded.
- Cabeda/convocados#2307's Reviewer reached "leaning approve" in its log four times and died
  before writing the verdict file — step limit spent verifying lens claims
  (28 steps on a migration-scale diff), once on a cancelled web-search
  request. The publisher synthesized an empty refusal; the Fixer had nothing
  to answer and the round repeated.

Credit where due: Cabeda/convocados#2294 already landed the placeholder `google-services.json`
in Gate 1 (`gate.sh:106–115`) and advisory-cap/park-unrelated-blocker handling.
This change closes the remaining mechanics:

**Fixes landed:**

- **Attempt refunds.** A mechanically dead round now posts
  `factory:attempt-refund`; `netAttempts` (`decisions.ts`) subtracts refunds
  from the spent count in both budget readers (`attempt.ts`, `next-fix.ts`).
  Capped at three refunds per Change in the push job — past that, the Change
  falls through to the needs-human block, so a permanent infrastructure fault
  cannot loop forever for free.
- **Provisional verdict.** The Reviewer workflow pre-writes `refuse` before
  the agent starts; the agent appends each blocker to the body as it confirms
  it and flips to `approve` only on a completed pass. A step-limit death now
  posts partial findings under a refusal instead of an empty one.
- **`websearch: deny`** on Reviewer and Fixer frontmatter (both already deny
  `webfetch`; nothing in either role needs the web).

## Root cause 4 — the Fixer was told to read a review that does not exist

The repair prompt read the findings from
`gh pr view --json reviews --jq '.reviews[-1].body'`. But factory reviews are
posted as issue *comments* — GitHub refuses a formal review by the App on its
own PR (Cabeda/convocados#2256's publish job notes exactly this) — so `reviews` is empty on
factory Changes (0 formal reviews on 36 of the 37 sampled PRs). The Fixer was
answering a null and reconstructing the findings from the thread each round.

**Fix landed:** the repair prompt and `fixer.md` now read the latest signed
verdict *comment* (`factory:verdict:` marker) explicitly.

## Not yet shipped (P1 designs, in order)

### P1a — Patch-id verdict carry-over

Sign the diff, not the head. Publish computes the stable patch-id of
`gh pr diff <n>` (`git patch-id --stable`), signs `patchId|verdict`, and
carries it in the marker: `factory:reviewed:<head>:<patchId>:<sig>`.
`next-review.ts` compares the signed patch-id with the current head's;
merge-only heads and main-merges that don't change the diff skip review
entirely. Legacy two-part markers keep verifying head-bound only.
Acceptance: a merge-only push inherits approve/refuse with no Reviewer run;
any tree change still requires a fresh review; forged or replayed-refusal
signatures still fail the existing `automerge-eligibility` tests (extended
for the new format). This retires root cause 1 structurally; conditional
integration (landed) is the mitigation until it ships.

### P1b — Deterministic checks must not consume agent rounds

`next-fix.ts` treats any current failure as a repair reason, so `PR Links
Issue` (missing closing keyword — a one-line body fix the trusted publisher
can make deterministically; the helper exists:
`scripts/check-pr-closing-keyword.mjs`) and CLA failures burn Fixer rounds
(Cabeda/convocados#2256 round 1, Cabeda/convocados#2260 round 1, Cabeda/convocados#2231 round 2). Acceptance: hygiene/CLA-only
red is healed by the trusted publisher (closing keyword appended at deliver
time, CLA exemption for bot authors) with zero Attempt comments; only CI and
Factory Review failures start agent rounds.

### P1c — Stable lens set per Change

`pick-lenses.mjs` re-picks from the current diff each run, so a delta that
touches a new path class can introduce a *new* lens in round three — a new
finding surface mid-loop. Persist the round-one lens list (e.g. in the first
signed marker comment) and reuse it for the Change's lifetime. Acceptance:
round N's lens set equals round one's; a widened diff gets the widened lens
set only via a new Change.

### P1d — Measure rounds-to-approve

The ledger already records everything (`factory: attempt` comments are the
budget). Report, per week: median and p90 signed verdicts per factory
Change, merge commits per Change, mechanical refunds. Target: median ≤2
verdicts, p90 ≤4, merge commits ≈0 outside conflicts. Without the number,
"1–2 loops" is a hope; with it, regressions like Cabeda/convocados#2233's ten mechanical
rounds are visible the week they happen.

## What this change touched

- `.github/workflows/factory-fix-loop.yml` — conditional base integration;
  signed-comment review source; seam-enumeration repair instruction;
  mechanical refund (marker + 3-cap) in the push job.
- `.github/workflows/factory-reviewer.yml` — provisional fail-closed verdict;
  severity/exhaustive-pass prompt.
- `.opencode/agents/reviewer.md` — Severity section; exhaustive first pass;
  provisional/incremental verdict writing; `websearch: deny`.
- `.opencode/agents/fixer.md` — seam enumeration (issue + repair modes);
  signed-comment evidence source; no-merge-main rule; `websearch: deny`.
- `.opencode/agents/factory.md` — seam enumeration; advisory cap (was stale:
  said Gate 1 fails over-cap).
- `.opencode/skills/high-quality-pr/SKILL.md` — "Paths through the seam"
  body section; sent-back rule for sibling-path misses.
- `scripts/factory/decisions.ts` — `netAttempts` (attempts − refunds).
- `scripts/factory/attempt.ts`, `scripts/factory/next-fix.ts` — use
  `netAttempts`.

Consumer note: Convocados pins this runtime as a submodule (migration
Cabeda/convocados#2307). Bump the pin there and re-run its `workflows.test.ts` /
`automerge-eligibility.test.ts` suites, which pin workflow predicates and
attempt counting against the vendored copies.
