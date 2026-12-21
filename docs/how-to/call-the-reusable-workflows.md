# Call the reusable workflows

This is the advanced interface. Most repositories should use `mordecai sync`, which generates `.github/workflows/mordecai.yml` and keeps it pinned. Call the reusable workflows yourself only when you already own your Actions orchestration and need different triggers, concurrency or job layout.

When you write the caller yourself:

- `mordecai sync --check` no longer applies to that file. Keep your own pin and review it like code.
- You own the `if:` conditions. The generated caller runs each job only for the events its workflow was built for. Copy them from a generated file (`mordecai sync --dry-run`) rather than writing them from memory.
- The reusable workflows are in `OWNER/mordecai/.github/workflows/`. They are one-way doors in Mordecai. Pin a full commit SHA, never a branch.

## Anatomy of a call

```yaml
jobs:
  pull-request-review:
    if: github.event_name == 'pull_request_target' && github.event.action == 'opened'
    permissions:
      contents: read
      issues: read
      pull-requests: read
    uses: OWNER/mordecai/.github/workflows/factory-reviewer.yml@<40-hex sha> # v1.6.0
    secrets: inherit
    with:
      runtime-repository: OWNER/mordecai
      runtime-ref: "<the same 40-hex sha>"
```

`runtime-repository` and `runtime-ref` go together. They make the called workflow fetch its trusted scripts from that repository at that commit, while the issue, the candidate and `factory.yaml` stay yours. Left empty, the workflow uses `FACTORY_RUNTIME_SHA` instead, as the copied workflows did. Set the caller job's `permissions` to what its table row below says. A called workflow can only lower the caller's grant.

Each called workflow also reads the same repository variables and environments that `mordecai init` creates (`FACTORY_PAUSED`, `FACTORY_APP_ID`, `FACTORY_MODEL`, `factory-publish`, `factory-model`). Run `mordecai doctor` to check them.

## The workflows

Files are in [`.github/workflows/`](../../.github/workflows). The job names are the ones the generated caller uses. The `Module` column says which `factory.yaml` module the generated caller ties the workflow to.

| Workflow | Module | Generated job | Caller job permissions | `workflow_call` inputs |
|---|---|---|---|---|
| [`factory-reviewer.yml`](../../.github/workflows/factory-reviewer.yml) | `review` | `pull-request-review` | contents read, issues read, pull-requests read | `pr` |
| [`factory-daily.yml`](../../.github/workflows/factory-daily.yml) | `scheduledReview` | `daily-review` | actions read, contents read, issues read, pull-requests read, security-events read | `publish`, `module-enabled` |
| [`factory-issue.yml`](../../.github/workflows/factory-issue.yml) | `delivery` | `delivery-issue` | contents read, issues write, pull-requests read | `issue` |
| [`factory-fix-loop.yml`](../../.github/workflows/factory-fix-loop.yml) | `delivery` | `delivery-fix-loop` | actions write, contents read, issues write, pull-requests write | `pr`, `kick`, `caller-workflow` |
| [`factory-janitor.yml`](../../.github/workflows/factory-janitor.yml) | `delivery` | `delivery-janitor` | actions write, contents read, issues read, pull-requests read | `caller-workflow` |
| [`factory-decisions.yml`](../../.github/workflows/factory-decisions.yml) | `delivery` | `delivery-decisions` | actions write, contents read, issues write, pull-requests read | `issue`, `caller-workflow` |
| [`factory-merge.yml`](../../.github/workflows/factory-merge.yml) | `delivery` | `delivery-merge` | none | `dry-run` |
| [`factory-automerge.yml`](../../.github/workflows/factory-automerge.yml) | `delivery` | `delivery-automerge` | issues read, pull-requests write | `dry-run` |
| [`factory-sweep.yml`](../../.github/workflows/factory-sweep.yml) | `delivery` | `delivery-sweep` | none | none |
| [`factory-operations.yml`](../../.github/workflows/factory-operations.yml) | `operations` | `operations` | contents read | none |

The permissions column is the table in [`scripts/factory/sync/generate.mjs`](../../scripts/factory/sync/generate.mjs) (`MODULE_WORKFLOWS`). The generator is the source of truth. Other packages may still change the workflow files, so read the file for the exact current inputs.

Every workflow above also accepts `runtime-repository` and `runtime-ref`.

### Inputs

| Input | Type | Default | Meaning |
|---|---|---|---|
| `pr` | string | empty | Pull request number. Empty lets the reviewer pick unreviewed pull requests, or the fix loop pick the oldest refused change. |
| `issue` | string | empty | Issue or pull request number. Optional for `factory-issue.yml` because the labelled event supplies it. Empty in `factory-decisions.yml` sweeps blocked work. |
| `kick` | boolean | `false` | Set by the event relay, not by hand. Runs a repair round only if the change still needs one. |
| `dry-run` | boolean | `true` | Report what would merge, without merging. The safe default means a caller that omits it merges nothing. |
| `publish` | string | `digest` | Daily review mode: `preview`, `digest` or `issue`. |
| `module-enabled` | boolean | `false` | Set by the generated caller when `modules.scheduledReview` is configured. It replaces the `FACTORY_DAILY_ENABLED` and `FACTORY_AUXILIARY` switches on the call path. |
| `caller-workflow` | string | empty | File name of your caller, for example `mordecai.yml`. When set, the workflow dispatches follow-up runs to that file with `job=<id>`. Empty: it dispatches the `factory-*.yml` files. |
| `runtime-repository` | string | empty | Repository the runtime is checked out from. |
| `runtime-ref` | string | empty | Full commit SHA of the runtime. Set together with `runtime-repository`. |

### Secrets

All secrets are optional on the called side. `secrets: inherit` passes what your repository defines. The workflows that sign or publish read `FACTORY_APP_KEY` and `FACTORY_REVIEW_KEY` from the `factory-publish` environment. The model key is read from `factory-model`.

| Workflow | Declared secrets |
|---|---|
| `factory-reviewer.yml` | `FACTORY_APP_KEY`, `FACTORY_REVIEW_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY` |
| `factory-daily.yml` | `FACTORY_APP_KEY`, `FACTORY_IDENTITIES`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY` |
| `factory-issue.yml` | `FACTORY_APP_KEY`, the three model keys |
| `factory-fix-loop.yml`, `factory-janitor.yml` | `FACTORY_APP_KEY`, `FACTORY_IDENTITIES`, `FACTORY_REVIEW_KEY`, the three model keys |
| `factory-decisions.yml`, `factory-merge.yml` | `FACTORY_APP_KEY`, `FACTORY_IDENTITIES`, `FACTORY_REVIEW_KEY` |
| `factory-automerge.yml` | `FACTORY_APP_KEY`, `FACTORY_IDENTITIES` |
| `factory-sweep.yml` | `FACTORY_APP_KEY`, `FACTORY_IDENTITIES`, the three model keys |
| `factory-operations.yml` | `FACTORY_APP_KEY`, `FACTORY_IDENTITIES`, `FLY_DEPLOY_TOKEN`, `FLY_SCHEDULER_TOKEN` |

`factory-setup.yml` and `factory-fix.yml` are not callable. `factory-setup.yml` runs only by dispatch under its own name. `factory-fix.yml` is a retired worker.

## Rules a called workflow follows

- It never uses `github.workflow`, which is the caller's name under `workflow_call`.
- It reads the caller's event, so the fork and Dependabot skips apply unchanged.
- It checks out the trusted scripts from `runtime-repository` at `runtime-ref`. Your pull request cannot replace them.
- Publish steps run commands from that trusted checkout. When adding a factory entry point, ship it in the runtime and call it from the pinned checkout. The consumer's default branch supplies policy, so a new entry point does not depend on a matching file or link already existing there.
- `factory-merge.yml` and `factory-automerge.yml` default to reporting only. Pass `dry-run: false` deliberately.
