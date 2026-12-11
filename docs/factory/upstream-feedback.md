# Upstream factory feedback

A consumer can report a defect in the factory runtime itself — not in its own
source — as a Discussion in its own repository. Off by default. The signal is
produced deterministically, carries no model-authored prose, and can never fail
the run that produces it.

Decisions below are the settled design from the grilling session.
`scripts/factory/upstream-report.ts` implements the detector, payload,
aggregation and publication; `deliver.ts` calls it on the two blocked paths.

## Boundary

A report is **only** for a failure whose failing point is owned by the runtime.
A Gate 1 failure inside consumer source, a red consumer CI check, or a review
finding about consumer code is never reportable. The detector reads its
`point.path` from a hardcoded runtime map, never from user data, so the
boundary is a property of the code rather than a judgement call.

## Flag

```yaml
# factory.yaml
feedback:
  reportFactoryDefects: false
```

Committed policy, read through `loadConfig()`. Absent means false; there is no
`FACTORY_*` override, so enabling it shows up in the reviewed diff like every
other autonomy knob. `factory-kit/config.schema.json` needs no change: no
runtime script imports it and `additionalProperties` does not cover
`factory.yaml`.

Enabling requires three owner actions, none of which the runtime performs:

1. Discussions enabled on the repository, with a `Factory feedback` category.
2. `discussions: write` granted to the App installation. `factory-token`
   requests every role permission, and GitHub rejects the mint when the App
   lacks it — the deliver job would fail before the detector runs.
3. `discussions: write` on the role that runs the detector (`implementer`).
   `factory-token` also rejects a permission outside the role profile.

`doctor` fails setup when the flag is on and the role profile lacks the grant;
it warns when the installation permission, Discussions or the category is
missing.

## Detectors (v1)

`deliver.ts` only. It runs on every consumer; the `next-fix.ts` and
`housekeep.ts` callers sit behind `FACTORY_AUXILIARY == 'true'` and would ship
dark, so they are a second pass.

| `kind` | Observed when |
|---|---|
| `no-deliverable` | the run ends without a deliverable Change, or the handoff has no Change body |
| `delivery-failed` | delivery raises: the runtime could not push, open or label the Change |

Deferred: `rounds-exhausted` (fix loop) and `stray-round-pr` (housekeep), both
behind `FACTORY_AUXILIARY`, and `config-error` — the job that would report it is
the one the error kills, so that signal belongs in CI rather than here.

## Payload

Fixed schema. No free text, no model output, no error message.

```json
{
  "kind": "no-deliverable",
  "fingerprint": "no-deliverable:9f2c1a7:scripts/factory/deliver.ts",
  "runtime": { "ref": "v1.3.1", "sha": "9f2c1a7..." },
  "observed": { "run": "<run url>", "workflow": "factory-issue", "step": "deliver" },
  "point": { "path": "scripts/factory/deliver.ts", "symbol": "main" },
  "count": 1
}
```

**allowlist**, and nothing else: `kind`, `fingerprint`, `runtime.ref`,
`runtime.sha`, `observed.run`, `observed.workflow`, `observed.step`,
`point.path`, `point.symbol`, `count`.

Never: environment values, secrets, model transcript, issue or PR body text,
source file contents, error messages (class or code only — a message is where
paths, tokens and customer data leak).

`fingerprint` is `<kind>:<runtime sha>:<point.path>` — it deliberately omits the
repo and the consumer SHA so the same defect reads as the same defect. `count`
is not part of it and is kept per consumer.

## Destination

A Discussion in the **consumer's** repository, category `Factory feedback`:

- title: `[factory] <kind>: <point.path>`
- body: one human sentence, then the JSON in a fenced block
- one open Discussion per fingerprint per consumer, forever; a repeat
  occurrence edits `count` instead of commenting
- a one-line pointer appended to the comment `deliver.ts:151-159` already posts,
  so a human sees it without hunting

No label, no admission, no queue entry, never reopened or commented on once
closed. A Discussion is not a ledger: the tracking queue stays
`ready-for-agent` / `factory:blocked` / `factory:review` as it is today.

Cross-repo posting is explicitly out of scope. `factory-token/action.yml:60`
mints every role token with `repositories: [context.repo.repo]`, and
`docs/factory/master-bot.md:33` makes repository-scoped tokens the policy. A
consumer writing to `Cabeda/mordecai` would need the App installed there and a
second-repo token — a permanent widening of the trust boundary for a possible
improvement.

## Failure behaviour

**Skip and warn, never fail the run.** If the flag is true but Discussions are
disabled, the category is missing, or the token lacks `discussions: write`, the
detector writes one line to the step summary and returns. Same rule already
stated at `opencode.mjs:49-50`: telemetry that gates is telemetry nobody keeps.

Capped at 3 reports per consumer per day, matching the spirit of
`limits.issuesPerDay`. A closed Discussion is a human's "no": the fingerprint is
suppressed for that consumer.

## Verifiability

`doctor.mjs` gains the check: when `reportFactoryDefects` is true it fails
setup when the role profile lacks `discussions: write`, and warns when the
installation permission, Discussions or the category is missing. Without it, a
consumer cannot tell "off" from "on and broken" until the first real defect —
the one moment they cannot debug it.

## Tests

- `loadConfig()`: absent block yields false; `true` yields true; a non-boolean
  rejects.
- each shipped kind emits exactly one report with the allowlisted fields.
- `no-deliverable` is suppressed for a `decision` or `unknown` block and
  emitted only for a `technical` one; `delivery-failed` is always reportable.
- fingerprint is stable across consumers and changes with the runtime SHA, and
  matching reads the body fingerprint rather than the title.
- a discussion closed for one revision does not suppress another revision.
- `runtimeRevision()` reads `.factory-runtime` in a consumer layout, not the
  consumer checkout.
- flag true + missing permission → zero writes, one warning, exit 0.
- repeat occurrence on an open Discussion updates `count`, creates nothing.

## Out of scope

A cross-consumer collector, aux-gated detectors, model-authored narrative,
Issue creation, Mordecai's own `factory.yaml` enabling the flag, and any
automatic promotion of a report into `ready-for-agent`.
