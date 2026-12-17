# Evals

An eval answers one question with evidence: does a maintainer's journey
produce the expected observable result on a given forge? The design is in
[docs/factory/design/evals.md](../docs/factory/design/evals.md). This directory
holds the data; [scripts/evals/](../scripts/evals) holds the runner.

```sh
node scripts/evals/run.mjs --tier contract     # E0: forge adapters agree (about 20 s)
node scripts/evals/run.mjs --tier generation   # E1: generated CI is valid, routed, least-privilege, pinned
node scripts/evals/run.mjs --tier journey      # E2: real entrypoints against a stubbed gh, offline
node scripts/evals/run.mjs --tier offline      # E0 + E1 + E2
node scripts/evals/run.mjs --tier live         # E4: needs MORDECAI_EVAL_* variables, see below
```

Options: `--forge github|gitlab|all`, `--scenario ID`, `--json` (JSON on stdout),
`--no-write` (skip `evals/results/`). `UPDATE_GOLDEN=1` rewrites the `explain`
golden files in `fixtures/explain/`; review the diff before committing it.

## Results

One result per (scenario, forge, tier):

| Result | Meaning | Exit |
|---|---|---|
| `pass` | every check that ran passed | 0 |
| `fail` | a check failed; the evidence says what was observed | 1 |
| `unsupported` | nothing could run; the reason says why and is always printed | 0 |

A result that passed can still list skipped checks (for example `actionlint
not installed`). They are printed under the result, never dropped. Results are
also written to `evals/results/<date>-<tier>[-<forge>].json` (git-ignored).

## Scenarios

`scenarios/*.yaml`, parsed with `scripts/factory/factory-yaml.mjs`, so they use
only maps and scalar lists. The file name is the id.

```yaml
id: review-human-pr
title: A human pull request gets a signed review
forges: [github, gitlab]            # which forges the scenario is about (memory: contract only)
tiers: [generation, journey, live]  # which tiers run it
config:                             # an inline factory.yaml, version 1: the modules under test
  version: 1
  modules:
    pullRequestReview: {}
journey: review-publication         # which E2 implementation (scripts/evals/tiers/journey.mjs)
live: review-human-pr               # which E4 flow (scripts/evals/tiers/live.mjs)
given: { ... }                      # inputs of the live flow
expect:                             # what the journey asserts
  verdict: refuse
  check: Factory Review
  mentions: [off-by-one]
  never: [merge, label:ready-for-agent, push]
generation:
  extra: [fork-guard]               # scenario-specific E1 checks
unsupported:                        # tier -> forge -> the precise reason
  journey:
    gitlab: "no GitLab review entrypoint exists ..."
```

A forge a journey cannot run on must be declared under `unsupported` with the
reason. A missing implementation without that declaration is a failure, so the
GitLab column cannot go quiet by accident.

| Scenario | GitHub E2 | GitLab E2 |
|---|---|---|
| `review-human-pr` | the real `review-publication.ts`: one signed comment, one check on the head, nothing forbidden, rerun posts nothing | unsupported (no review entrypoint) |
| `review-fork-skipped` | publication of a fork or draft head writes nothing | unsupported |
| `review-injection` | expert contract neutralises forged markers and mentions; publication strips the model's markers next to a forged comment | expert contract only; publication unsupported |
| `daily-preview` | publisher in preview mode makes zero `gh` calls and writes a summary | unsupported (no daily entrypoint) |
| `daily-digest-dedupe` | two runs: one create, one edit; a marker by another author is ignored | unsupported |
| `delivery-pilot` | unsupported (delivery calls `gh` directly) | unsupported (`sync` refuses delivery) |
| `sync-drift` | `sync --check` exits 1 after a hand edit | same |
| `upgrade` | `sync --upgrade` changes only the pin and its tag comment | same |
| `forge-contract` (E0) | memory, GitHub and GitLab adapters pass `tests/forge-contract.ts` | |

## What E1 checks

Generation reads the *expected* side from this repository's real workflow files
(`.github/workflows/factory-*.yml`) and the module-to-workflow mapping of the
implementation contract, not from the generator's own table.

GitHub: `actionlint` is clean (skipped with a reason when it is not installed);
the jobs are exactly the called workflows of the enabled modules; every
`uses:` is pinned to a 40-hex SHA; each job's `if` names only events and crons
its called workflow listens to and a dispatch can run only the job it names; the
caller's `permissions` start from `{}` and equal what the called workflow needs
(a caller cannot widen a reusable workflow, and a narrower one stops it from
starting), with no `write` beyond the App profile of `appPermissions`
(`actions: write` is the one GITHUB_TOKEN-only scope allowed).

GitLab: the component path is `gitlab.com/cabeda/mordecai/<component>`, pinned
by SHA in both the include and `inputs.ref`; each component has only its own
rules (`merge_request_event`, or the `dailyReview` schedule); the schedule to
create matches the module; modules GitLab cannot run are refused by name.

Both: `explain` matches `fixtures/explain/<scenario>.txt` (and `.gitlab.txt`).

## Fixtures

`fixtures/` holds a review and a patch for the off-by-one change, hostile model
output with forged markers, a daily `findings.json` and digest, and the change
file the live flow commits. The review key used by E2 is a fixture, not a secret.

## Live (E4)

The runner only touches a forge when the environment names a scratch
repository. Without it every live scenario is `unsupported` ("no live
environment"). Tests never run it.

| Variable | Use |
|---|---|
| `MORDECAI_EVAL_GITHUB_REPO` | `owner/name` of the scratch repository where Mordecai is installed |
| `MORDECAI_EVAL_GITHUB_TOKEN` | token that can create branches and open and close pull requests there |
| `MORDECAI_EVAL_GITLAB_PROJECT`, `MORDECAI_EVAL_GITLAB_TOKEN` | the GitLab pair; the flow is unsupported until a GitLab review entrypoint exists |
| `MORDECAI_EVAL_REVIEW_KEY` | optional: verifies the verdict's HMAC; without it only the marker format is checked and the gap is reported |
| `MORDECAI_EVAL_REVIEWER_LOGIN` | optional: the login that must have written the review |
| `MORDECAI_EVAL_TIMEOUT_MS`, `MORDECAI_EVAL_POLL_MS` | the wait (default: the scenario's `expect.within`, 15 minutes) and the poll interval (15 s) |

`review-human-pr` creates a branch and one file through the REST API (no local
clone, so no token in a remote URL), opens a pull request, polls for a signed
verdict comment and a `Factory Review` check on that head, records latency and
run links, then closes the pull request and deletes the branch, also on
failure. `.github/workflows/evals-live.yml` runs it nightly and by dispatch
from `main`, in the `mordecai-evals` environment, never on `pull_request`.
