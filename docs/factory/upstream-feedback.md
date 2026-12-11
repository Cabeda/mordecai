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
2. `discussions: write` granted to the App installation. `factory-token`
   requests every role permission, and GitHub rejects the mint when the App
   lacks it.
3. `discussions: write` on the role that runs the detector (`implementer`).
   `factory-token` also rejects a permission outside the role profile.

`doctor` fails setup when the role profile lacks the grant or the App
installation does not report it; it warns when Discussions or the category is
missing. The installation is read through `GET /installation`, which accepts
the job's installation token — the per-repository endpoint needs an App JWT
this job does not hold.

## Detectors (v1)

`deliver.ts` on the issue-delivery path only. Deliveries on the fix path
(`factory-fix.yml`) mint a narrower permission subset by design and are
skipped with a warning, not widened.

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
  "fingerprint": "delivery-failed:9f2c1a7b3d4e5f60718293a4b5c6d7e8f9012345:scripts/factory/deliver.ts",
  "runtime": { "ref": "v1.6.0", "sha": "9f2c1a7b3d4e5f60718293a4b5c6d7e8f9012345" },
  "observed": { "run": "<run url>", "workflow": "factory: issue", "step": "deliver" },
  "point": { "path": "scripts/factory/deliver.ts", "symbol": "main" },
  "count": 1
}
```

**Allowlist**, and nothing else: `kind`, `fingerprint`, `runtime.ref`,
`runtime.sha`, `observed.run`, `observed.workflow`, `observed.step`,
`point.path`, `point.symbol`, `count`.

Never: environment values, secrets, model transcript, issue or PR body text,
source file contents, error messages.

`fingerprint` is `<kind>:<runtime sha>:<point.path>`. The runtime SHA comes
from the module's own checkout — the consumer's `scripts/factory` symlink
resolves into `.factory-runtime` — so neither the consumer’s HEAD nor its
branch ever enters the fingerprint. `count` is not part of it and is kept per
consumer.

## Destination

A Discussion in the **consumer's** repository, category `Factory feedback`:

- title: `[factory] <kind>: <point.path>`
- body: one human sentence, then the JSON in a fenced block
- one open Discussion per fingerprint per consumer; a repeat edits `count`
- a one-line pointer appended to the comment `deliver.ts` already posts, so a
  human sees it without hunting

Matching reads the **body fingerprint**, never the title. A human Discussion
with the same title is never matched or overwritten; a Discussion closed for
one runtime revision does not suppress the next revision.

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

Capped at 3 reports per consumer per day, counting only discussions that carry
a fingerprint — human threads in the category never consume the cap. A closed
Discussion is a human's "no" for that revision.

## Verifiability

`doctor.mjs` checks the three owner actions: it fails setup when the role
profile or the App installation lacks `discussions: write`, and warns when the
repository API reports Discussions disabled or the category missing. Without
it, a consumer cannot tell "off" from "on and broken" until the first real
defect.

## Tests

- the payload carries exactly the allowlisted fields.
- a missing runtime revision reports nothing.
- fingerprint is stable across consumers and moves with the runtime SHA.
- matching reads the body fingerprint: a human thread is not matched, a closed
  revision does not suppress another revision.
- the daily cap counts fingerprint-bearing reports only.
- the runtime revision comes from `.factory-runtime` through a consumer’s
  symlinked `scripts/factory`, and survives a consumer commit.
- the flag is off when absent or non-boolean, on only for boolean `true`.
- `doctor` fails when the role or the installation cannot write Discussions,
  and warns when Discussions or the category is missing.
- `deliver.ts` with the flag on: an owner-decision block and a cancelled agent
  post the notice and file nothing; a failed label files one report.
- reporting is inert when off, and a `gh` failure becomes one warning.
- a first report creates the Discussion; a repeat edits `count`.

## Out of scope

A cross-consumer collector, aux-gated detectors, model-authored narrative,
Issue creation, Mordecai's own `factory.yaml` enabling the flag, and any
automatic promotion of a report into `ready-for-agent`.
