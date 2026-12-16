# Lessons from the adversarial tester loop, 16 December 2026

> This is a dated record of one consumer's loop. The generic method it led to, for any
> repository, is [`docs/factory/tester-loop.md`](../tester-loop.md).

Snapshot from the repeated Tester/Reviewer loop hardening the Convocados consumer
integration (PR [#2422](https://github.com/Cabeda/Convocados/pull/2422)) against the
Mordecai **v1.22.0** runtime pin (`cc43ddd3824ac23393cd87a6624848fead448921`). The loop
mostly attacked the consumer workflows and the runtime contracts they depend on; the
runtime implementation was usually right, while tests often let real mutants survive.

## What the loop found

Most findings were **surviving mutants**, not broken implementation: a guard, boolean
condition, CLI argument, permission, env binding, or step order could change without a test
failing. A green suite that only checks `toContain` on a shell fragment proves the text was
written, not that the workflow behaves.

Recurring patterns worth turning into review checks:

- **Boolean truth tables.** `A && B` and `A || B` both contain both operands. Pin the exact
  squeezed expression or execute the full truth table. Same for job-level vs step-level
  pause guards.
- **Exact argv and targets.** Assert `gh api --paginate --slurp`, `gh issue comment <n>
  --repo <repo> --body ...`, and the exact body, not a substring anywhere in the call log.
- **Workflow wiring plus execution.** Pin `if:`, `env`, `permissions`, `needs`, and job
  outputs; then execute the script with fake `gh`/`node`/`git` and assert which failure branch
  fired. A fixture that always falls into the "marker not found" guard never exercises DELETE
  failure.
- **GitHub precedence traps.** An omitted `if:` is `success()`. `always()` can outrun a
  prerequisite that was meant to fence it: refund-after-DELETE-failure needs `always()`, while
  the pin-verify failure must still suppress both refund and lease release
  (`if: always() && steps.verify.outcome == 'success'`). Test composed failure sequences.
- **Trust boundaries are not just paths.** Extract `scripts/factory/gate.sh` and trusted
  runtime paths from the base before checking out candidate code. Delete agent-plantable
  control files (`validated`, `round.bundle`) before packaging and run the protected-path,
  symlink and submodule guard before both bundling and pushing.
- **Failure symmetry.** A paused-out issue reservation must refund the attempt ledger AND
  release the claimed lease, independently; a verified failure must do neither. A skipped
  `yes/no` branch should not leave either half behind.
- **Case and repository boundaries.** Same-repo closing references normalise
  case-insensitively (`Cabeda/Convocados#7` → `#7`); cross-repo references stay verbatim.
  Test mixed-case `GITHUB_REPOSITORY` values.
- **Pause guards on every write mint.** Enumerate all `factory-token` steps across every
  workflow; a job-level paused guard does not cover a pause flipped mid-job. Mint steps and
  publication steps need step-time guards.
- **Runtime seam contracts.** Consumer fixtures must test runtime behaviour the consumer
  relies on: `round-publication.ts` reference normalisation, `trusted-handoff.ts guard`,
  `admission.ts --release` run fencing, `attempt.ts` exit 2 on empty/unparseable ledger
  reads, `decision-plan.ts` owner-resume window reset, `decisions.ts --complete` held labels,
  `housekeep.ts` `BEHIND` + `needs-human` skip, and `next-fix.ts --reason` output.

## Mordecai-side implications and follow-ups

- **Runtime implementation vs consumer tests.** The v1.22.0 implementations checked above
  were correct; the consumer needed stronger pins. Keep runtime behaviour covered in
  Mordecai tests and keep consumer contract tests pinned to the runtime version they use.
- **Known runtime follow-ups still open:**
  - Exported `activeAttempts` still substring-matches malformed acknowledgement markers.
  - Mordecai #122 (`fix(factory): pass FACTORY_MODEL_CHAIN to model workflows`) merged after
    v1.22.0 (`cc43ddd`); consumers pinned to v1.22.0 do not receive it until the next pin bump.
  - Open review-work PRs #106 (`review-convergence` seam matrix/prior ledger) and #124
    (`forge-neutral` decisions planner) still need continuation of their own adversarial
    tester loop on fresh heads.
- **Upstream template drift.** Consumer workflows had drifted from the v1.22.0 templates
  (integrator-only merge, trusted-runtime body check/clean/sync, credential-free gate,
  protected-path guard before push). The template already had those fixes; consumer parity
  tests should keep catching drift when pins or consumer overrides change.
- **Consumer loop status.** Convocados follow-up PR #2422 holds the hardened workflows and
  tests; its Tester loop continues on branch `followup/tester-loop` until three consecutive
  clean passes on the same head, and the one-way workflow change still needs the owner's
  explicit approval in the PR thread.

## Loop mechanics that worked

1. Run each Tester pass in a fresh read-only subagent against the exact current head.
2. Fix each finding in a small commit on the same branch; one pin or behaviour fix per
   finding where practical.
3. Run the repo gate (`bash scripts/factory/gate.sh`, plus `actionlint` and
   `npx tsc -p tsconfig.json` in Mordecai) before pushing. For consumer worktrees, run the
   consumer pre-push hook with `GIT_WORK_TREE=<worktree>` set.
4. A clean round is a statement about one head; any new commit resets the
   three-consecutive-clean-pass streak.
5. Treat the Factory Review as fallible too: check whether its head is current, fix valid
   defects, and record the fix in the PR body.
6. Workflow, permission and token-mint changes are one-way doors: a reviewer approval is not
   owner approval.

## Out-of-scope follow-ups from the consumer loop

- Label-trigger GitHub expressions compare raw `vars.*` values.
- The implementer doctor workflow leg needs split tokens upstream.
- PAT capability-aware preflight beyond non-empty.
- Mordecai commits newer than v1.22.0 are not in the consumer pin.
