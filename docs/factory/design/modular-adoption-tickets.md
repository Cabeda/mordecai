# Modular adoption: tickets

> **Superseded in part.** This is the first design draft. Its module names (`pullRequestReview`, `dailyReview`), its `delivery.intake` and `delivery.merge` keys, its `skills`, `tools` and custom-expert map, and its legacy-shape conversion no longer exist. The schema that ships is in [the `factory.yaml` reference](../../reference/factory-yaml.md); the direction is in [the adoption roadmap](../../explanation/roadmap.md).

Design: [modular-adoption.md](modular-adoption.md). The tickets were
implemented together in one pull request (`feat/modular-adoption`), at the
owner's request. What that PR verified and what it leaves open is listed in
[Implementation status](#implementation-status).

## Implementation status

Built, with offline tests: T0, T2–T5, T7–T11, T13, T15, T18, T19, T24, T25,
plus the evals in [evals.md](evals.md) and a GitLab forge adapter.
Partly built:

- T6, T12, T17: the existing `factory-*.yml` files are callable through
  `workflow_call` instead of being copied into new files. Nothing has been run
  on GitHub yet, so the T1 questions are still open.
- T14, T16: documented. Required checks are added to the built-in list, never
  replace it.
- T17: delivery activation still needs `factory-setup.yml`, which the
  generated caller does not include.
- T20–T23: configuration is accepted, validated and shown by `explain`, but
  not executed. The reviewer does not yet emit `ExpertResult`; custom experts,
  skills and MCP tools do not run.

Not started: T1 (live spike) and the E4 live environment. Both need scratch
repositories and credentials.

The rest of this file is the original plan.

Each ticket is one pull request. The columns mean:

- **Tier**: the cheapest model expected to do the work well.
  - `small` (Haiku class): documentation and mechanical edits.
  - `standard` (Sonnet class): ordinary implementation with tests.
  - `strong` (Opus or GPT Sol class): workflows, credentials, signing, or a
    design with security consequences.
- **Door**: `one-way` means the diff touches `ONE_WAY_PATHS`
  (`scripts/factory/automerge-eligibility.ts`). Those PRs need the owner's own
  approval in the PR thread.
- **Blocked by**: tickets that must merge first.

Every PR runs `bash scripts/factory/gate.sh` on Node 24. Workflow changes also
run `actionlint`.

## Order at a glance

```text
M0  T0 docs truth ─┐        T1 spike ─┐
M1  T2 schema → T3 normalize → T4 explain ─┬→ T7 sync → T8 init(review) → T9 try(review) → T10 tutorial
                         T5 permissions ───┘   ↑
                         T6 pr-review workflow ┘ (needs T1)
M2  T11 publisher → T12 daily workflow → T13 sync schedule + try(daily) → T14 tutorial
M3  T15 delivery mapping → T16 required checks → T17 init/try delivery → T18 retire bootstrap
M4  T19 ExpertResult → T20 reviewer emits it → T21 skills → T22 markdown experts → T23 MCP tools
    T24 upgrade flow (after T7)    T25 docs tree (after T10, grows per milestone)
```

Tickets that can run at the same time: T0 and T1. T5 and T6 alongside T3 and T4.
T11 alongside M1. T19 alongside M2.

## M0 — Truth

### T0. Make the docs describe what installs today
Tier small · Door two-way · Blocked by none
- README quick start says merges stay manual until the owner enables
  two-way-door merging, and requires Node 24.
- `examples/dotfiles.factory.yaml` uses a placeholder bot login.
- Consumer issue numbers in `docs/factory/` are qualified with their
  repository.
- `docs/factory/README.md` role table no longer says the Reviewer pushes
  fixes. One Fixer round limit is used in README.md and CONTEXT.md.
- CONTEXT.md defines one-way door and two-way door.

### T1. Spike: reusable workflow semantics
Tier strong · Door two-way (scratch repository only; nothing merges here) · Blocked by none
- On a scratch repository, prove or disprove each open question in design §2:
  `vars.*` in a called workflow, environment secrets in called jobs, the
  actions ruleset policy's event restriction for caller and called files, the
  fork skip under `pull_request_target` plus `workflow_call`, and `actionlint`
  accepting the schedule `timezone:` key.
- Record the results, with run links, in `docs/factory/design/reusable-workflow-spike.md`.

## M1 — Review-only adoption

### T2. v1 JSON Schema in factory-kit
Tier standard · Door one-way (`factory-kit`) · Blocked by none (D1)
- `factory-kit/config.schema.json` describes v1 (`version`, `owner`,
  `modules.*`, `experts`, `tools`, `overrides`). The old `goal`, `agents` and
  `pipeline` contract is removed.
- `factory validate` accepts the two examples in the design and rejects
  unknown keys, a `null` module (the message says to use `{}`) and a
  `tokenFrom` holding a literal value.
- Tests in `tests/`.

### T3. `normalizeConfig` in the runtime loader
Tier standard · Door one-way (`scripts/factory`) · Blocked by T2
- `scripts/factory/release-defaults.mjs` holds the identity, nine roles,
  limits, runtime pins and model chain.
- `loadConfig` normalizes v1 files before env overrides. Legacy files are
  byte-for-byte unaffected; `smoke-config.mjs` still passes on both examples.
- A v1 file containing a legacy key fails with the key's name.
- Tests: review-only, daily, delivery and override files resolve to the
  expected internal shape.

### T4. `mordecai explain`
Tier standard · Door one-way (`scripts/factory`) · Blocked by T3
- Offline and credential-free. Prints, for each module: enabled or disabled,
  triggers, identity, model, tools, what it publishes, and who merges.
- `--module X` adds resolved experts, schedule and the source of each value
  (release default, `factory.yaml`, `FACTORY_*`). `--json` emits the same data.
- Snapshot tests for the review-only and full examples.

### T5. Module-derived permissions
Tier strong · Door one-way · Blocked by T3
- Disabled modules give their roles `permissions: {}`. `permissionExceeds`
  and the token action handle an empty map without granting anything.
- `installationProblems` accepts an App with at least the enabled modules'
  permissions instead of exactly `APP_PERMISSIONS`.
- `doctor` checks only what the enabled modules need. A review-only repository
  passes without labels, Gate 1 or the delivery ruleset.

### T6. `mordecai-pr-review.yml` reusable workflow
Tier strong · Door one-way (`.github/`) · Blocked by T1
- Same jobs, environments, container isolation, input bounds and signing as
  `factory-reviewer.yml`, exposed via `workflow_call`. Uses
  `OWNER/mordecai/...factory-token@<ref>` instead of the local action.
- `factory-reviewer.yml` is unchanged and still in force.
- Policy entry for the new file in `factory-actions-policy.json` if T1 shows
  it is needed.
- Verified on the scratch repository: a human-authored pull request gets a
  signed comment and a `Factory Review` check. A fork pull request is skipped.

### T7. `mordecai sync`
Tier standard · Door one-way (`scripts/factory`) · Blocked by T4, T6
- Generates `.github/workflows/mordecai.yml` from the enabled modules, with
  the generated header, trigger union, per-job permissions, and `uses:`
  pinned to a full SHA with the tag as a comment.
- Prints a unified diff. `--check` exits non-zero on drift. Output passes
  `actionlint` and `check-workflows.mjs --consumer`.
- Golden-file tests per module combination.

### T8. `mordecai init` for pull request review
Tier strong · Door one-way (`scripts/factory`) · Blocked by T5, T7
- Asks for the first capability. Connects an existing App or runs the
  manifest flow with only that capability's permissions.
- Creates `factory-publish` and `factory-model`, sets the secrets, generates
  `FACTORY_REVIEW_KEY`, and never writes secrets to disk or logs.
- Opens one adoption pull request with `factory.yaml`, the generated workflow,
  and the `explain` output in the body. It never pushes to the default branch.
- Idempotent: a re-run resumes.

### T9. `mordecai try` for pull request review
Tier standard · Door one-way (`scripts/factory`) · Blocked by T8
- After the adoption pull request merges: lists open pull requests, asks
  before setting `FACTORY_PAUSED=false`, dispatches a review for the chosen
  one, and prints the link to the result. With no open pull request it says
  the next one will be reviewed.

### T10. Tutorial: review your first pull request
Tier small · Door two-way · Blocked by T9
- `docs/tutorials/review-your-first-pull-request.md` follows init → adoption
  pull request → try, using real output from the scratch repository run.
- README's quick start becomes the three journeys and links to it.
- **Milestone 1 acceptance:** the design's acceptance test is run on a scratch
  repository with its own CI and an open pull request, and the run links are
  recorded in the PR.

## M2 — Daily review

### T11. Daily publisher
Tier standard · Door one-way · Blocked by T19 (or a temporary schema matching the daily skill)
- Adds `scripts/daily-review/file-issue.mjs` and `digest.mjs`, or the
  equivalent under `scripts/factory/`.
- Validates findings and strips `<!-- factory:… -->` markers. `preview`
  writes the job summary and an artifact only. `digest` opens one issue.
  `issue` opens one issue per finding, labelled `factory:explored` and
  deduplicated by fingerprint.
- Never adds `ready-for-agent`; promotion runs only when delivery is enabled.

### T12. `mordecai-daily-review.yml` reusable workflow
Tier strong · Door one-way · Blocked by T1, T11
- `workflow_call` version of `factory-daily.yml` without the
  `FACTORY_DAILY_ENABLED` and `FACTORY_AUXILIARY` gates (the module being
  enabled replaces them). Takes a `publish` input. Publish token has
  `issues: write` only when `publish` is not `preview`.
- `pick-lenses.mjs` uses `appliesTo` globs per built-in expert instead of the
  repository-specific path rules.

### T13. Daily schedule through `sync`; `try` for daily
Tier standard · Door one-way · Blocked by T7, T12
- `schedule` and `timezone` become a cron entry in the generated workflow.
- `mordecai try --module dailyReview` dispatches a preview run and links the
  report. Enabling daily review is one YAML edit plus the `sync` diff.

### T14. Tutorial: add a daily review
Tier small · Door two-way · Blocked by T13

## M3 — Delivery as a module

### T15. Delivery module mapping
Tier standard · Door one-way · Blocked by T3
- `modules.delivery` sets delivery role permissions and
  `autonomy.mergeTwoWayDoors` from `merge`. `explain` says who merges.

### T16. Additive required checks
Tier strong · Door one-way (`automerge-eligibility.ts`) · Blocked by T15
- `delivery.checks.required` is unioned with `REQUIRED_CHECKS`; it can never
  remove one. `init` lists the repository's existing CI checks for an
  existing codebase, or the checks still to configure for a new one.

### T17. `init` and `try` for delivery; `mordecai-delivery.yml`
Tier strong · Door one-way · Blocked by T1, T15, T16
- Reusable delivery workflow (or a staged set) beside the existing ones.
- `try --module delivery` lets the maintainer pick one approved issue and runs
  the existing pilot activation.

### T18. One enrollment path
Tier standard · Door one-way · Blocked by T17 (D5)
- `bootstrap.sh` prints a deprecation notice pointing to `mordecai init`.
  `doctor` explains how to migrate a bootstrap-style install (repository
  secrets and the `Factory` ruleset) instead of only rejecting it.

## M4 — Extensions

### T19. `ExpertResult` contract
Tier strong · Door one-way · Blocked by none
- JSON Schema plus a validator in `scripts/factory/`. It replaces the daily
  skill's example and `PilotFinding`. Documented in
  `docs/reference/expert-contract.md`.

### T20. Reviewer emits `ExpertResult`
Tier strong · Door one-way · Blocked by T19
- The reviewer writes `ExpertResult` JSON. A renderer produces today's
  Markdown, so the signed verdict format is unchanged. A new signed marker
  records which experts ran and their hashes.

### T21. Skills on the built-in reviewer
Tier standard · Door one-way · Blocked by T20
- `modules.pullRequestReview.skills` paths are read from the default branch at
  the runtime pin, never from the pull request head. They are copied into the
  reviewer's read-only config directory.

### T22. Custom Markdown experts
Tier strong · Door one-way · Blocked by T20
- `experts.<name>.instructions` from the default branch. One job per expert
  that emits only an `ExpertResult` artifact. Usable in `dailyReview.experts`
  and in pull request review. Custom expert names are added to the reviewer's
  denied set in `opencode-permissions.mjs` automatically.

### T23. MCP tools with scoped credentials
Tier strong · Door one-way · Blocked by T22 (D7)
- `tools.<name>` with `type: mcp` runs behind a trusted shim that holds the
  token, allows read-only methods and restricts hosts.
- `tokenFrom` resolves only through the owner's allow-list in the
  `factory-tools` environment. Only the expert that lists the tool gets it.
- Tests show another expert's job cannot see the secret.

### T24. Release upgrade flow
Tier standard · Door one-way · Blocked by T7
- `mordecai sync --upgrade [vX.Y.Z]` bumps the pinned SHA and opens a pull
  request with the release notes and the `explain` diff.

### T25. Documentation tree
Tier small · Door two-way · Blocked by T10; extended in each milestone
- Moves existing docs into tutorials, how-to, reference and explanation as in
  design §6. Repository-specific material is moved under a labelled example.
  Every old path keeps a stub link for one release.
