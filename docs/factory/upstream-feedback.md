# Upstream factory feedback

A consumer can report a defect in the factory runtime itself — not in its own
source — as a Discussion in its own repository. Off by default. The signal is
produced deterministically, carries no model-authored prose, and can never fail
the run that produces it.

`scripts/factory/upstream-report.ts` implements the detector, payload,
aggregation and publication; `deliver.ts` calls it on the runtime-owned
failure paths.

## Boundary

A report is **only** for a failure the runtime itself owns:
**`delivery-failed`** — delivery could not push, open or label the Change.

An agent that failed, timed out, was cancelled or chose not to deliver is the
model's outcome, not a Mordecai defect. A Gate 1 failure inside consumer source
is the consumer's. A blocked owner decision is the owner's. None of them
report, so a normal escalation never consumes the channel. `point.path` comes
from a hardcoded map, never from user data, so the boundary is a property of
the code rather than a judgement call.

## Flag

```yaml
# factory.yaml
feedback:
  reportFactoryDefects: false
```

Committed policy, read through `loadConfig()`. Absent — or any value other
than the boolean `true` — means off. There is no `FACTORY_*` override, so
enabling it shows up in the reviewed diff like every other autonomy knob.
`factory-kit/config.schema.json` needs no change: no runtime script imports it
and `additionalProperties` does not cover `factory.yaml`.

The shared loader never throws on this key. A quoted `"true"` stays off, so a
typo cannot break the token mint or a delivery run.

Enabling requires three owner actions, none of which the runtime performs:

1. Discussions enabled on the repository, with a `Factory feedback` category.
2. `discussions: write` granted to the App **registration**, then to its
   installation. An App enrolled by the tooling requests only
   `APP_PERMISSIONS`, which does not include Discussions, so the owner edits the
   App first. `factory-token` requests every role permission and GitHub rejects
   the mint when the App lacks it.
3. `discussions: write` on the role that runs the detector (`implementer`).
   `factory-token` also rejects a permission outside the role profile.

`doctor` fails setup when the role profile lacks the grant or the App
installation does not report it; it warns when Discussions or the category is
missing. The installation is read through `GET /installation`, which accepts
the job's installation token — the per-repository endpoint needs an App JWT
this job does not hold.

## Detectors (v1)

`deliver.ts`, on every delivery path. The issue workflow mints the role
profile, which carries `discussions: write` once the owner grants it. The fix
workflow (`factory-fix.yml`) mints a narrower subset by design, so a report
from a repair round is denied and becomes one step-summary warning instead of
a Discussion.

| `kind` | Observed when |
|---|---|
| `delivery-failed` | the delivery mechanism raises: push, fetch, PR create or label |

Deferred: `rounds-exhausted` and `stray-round-pr` (behind `FACTORY_AUXILIARY`),
and `config-error` — the job that would report it is the one the error kills.

## Payload

Fixed schema. No free text, no model output, no error message.

```json
{
  "kind": "delivery-failed",
  "fingerprint": "delivery-failed:scripts/factory/deliver.ts",
  "observed": { "run": "<run url>", "workflow": "factory: issue", "step": "deliver" },
  "point": { "path": "scripts/factory/deliver.ts", "symbol": "main" },
  "count": 1
}
```

**Allowlist**, and nothing else: `kind`, `fingerprint`, `observed.run`,
`observed.workflow`, `observed.step`, `point.path`, `point.symbol`, `count`.

Never: environment values, secrets, model transcript, issue or PR body text,
source file contents, error messages.

`fingerprint` is `<kind>:<point.path>` — no revision and no repository. A
revision identifier would be the consumer's own checkout in the layout
enrollment produces, so it would split one defect into a thread per consumer
commit. A defect that recurs across versions is one thread whose `count` is
the evidence. `count` is kept per consumer.

## Destination

A Discussion in the **consumer's** repository, category `Factory feedback`:

- title: `[factory] <kind>: <point.path>`
- body: one human sentence, then the JSON in a fenced block
- one open Discussion per consumer for a given defect; a repeat edits `count`
- a one-line pointer appended to the comment `deliver.ts` already posts, so a
  human sees it without hunting

Matching reads the **body fingerprint**, never the title. A human Discussion
with the same title is never matched or overwritten. A closed Discussion is a
human's "no" for that defect until someone reopens it.

No label, no admission, no queue entry, never reopened or commented on once
closed. The tracking queue stays `ready-for-agent` / `factory:blocked` /
`factory:review` as it is today.

Cross-repo posting is explicitly out of scope. `factory-token/action.yml:60`
mints every role token with `repositories: [context.repo.repo]`, and
`docs/factory/master-bot.md:33` makes repository-scoped tokens the policy.

## Failure behaviour

**Skip and warn, never fail the run.** If the flag is true but Discussions are
disabled, the category is missing, or the token lacks `discussions: write`, the
detector writes one line to the step summary and returns. Same rule already
stated at `opencode.mjs:49-50`: telemetry that gates is telemetry nobody keeps.

A closed Discussion is a human's "no" for that defect, and the detector stays
silent until it is reopened. One open thread per defect is the whole volume
control: repeats edit `count` instead of creating another thread.

## Verifiability

`doctor.mjs` checks the three owner actions: it fails setup when the role
profile or the App installation lacks `discussions: write`, or when either
read fails, and warns when the repository API reports Discussions disabled or
the category missing. The installation is read in the `implementer` setup job,
because that is the identity the delivery mint uses — the `reviewer` job checks
the signing key instead.

## Tests

- the payload carries exactly the allowlisted fields.
- fingerprint is stable across consumers, runs and steps.
- matching reads the body fingerprint: a human thread is not matched, a closed
  thread suppresses the defect.
- the flag is off when absent or non-boolean, on only for boolean `true`.
- `doctor` fails when the role or the installation cannot write Discussions
  and when a read fails; it warns when Discussions or the category is missing.
  Its main path is exercised against a fake `gh` for both failure and pass.
- `deliver.ts` with the flag on: an owner-decision block and a cancelled agent
  post the notice and file nothing; a failed label files one report.
- reporting is inert when off, and a `gh` failure becomes one warning.
- a first report creates the Discussion; a repeat edits `count`.

## Out of scope

A cross-consumer collector, aux-gated detectors, model-authored narrative,
Issue creation, Mordecai's own `factory.yaml` enabling the flag, and any
automatic promotion of a report into `ready-for-agent`.
