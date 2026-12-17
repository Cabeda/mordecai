# Operate and recover

Day-to-day controls for an installed Mordecai. This page is a short list. The long explanations are in [the operating manual](../factory/README.md) and the [master bot guide](../factory/master-bot.md).

## Pause everything

`FACTORY_PAUSED` is a repository variable and the global emergency stop. When it is `true`, every entry point stops.

```sh
gh variable set FACTORY_PAUSED --body true --repo OWNER/REPO
```

Only these commands and scripts write `FACTORY_PAUSED`:

| Writer | Sets |
|---|---|
| `mordecai init` | `true`, when it sets up the repository |
| `mordecai enroll --apply` | `true`, when the variable is unset |
| `mordecai try` (`pullRequestReview` and `dailyReview`) | `false`, after you agree |
| `mordecai activate`, and `mordecai try --module delivery` with `--setup-run` | `false`, for the pilot issue |
| `scripts/bootstrap.sh` (legacy install) | `true` |
| `scripts/factory/setup-wizard.sh` (legacy wizard) | `true` |

No workflow sets it. Operations monitoring continues while paused, and a genuine outage still opens an incident.

## Resume

```sh
gh variable set FACTORY_PAUSED --body false --repo OWNER/REPO
```

Before you resume, run:

```sh
mordecai doctor --repo OWNER/REPO
```

`doctor` checks the App installation permissions, the `factory-publish` and `factory-model` environments, secrets by name, variables, the generated workflow (it runs `sync --check` against `factory.yaml`) and, for delivery, labels, Gate 1 and the default branch rules. It prints each problem as an instruction. It does not start any run.

When the generated workflow is out of date, `doctor` gives the reason, for example: ``.github/workflows/mordecai.yml still runs <module>, which factory.yaml no longer enables; re-enable it in factory.yaml, or remove it from the workflow with `mordecai sync --yes` ``.

A repository set up with `scripts/bootstrap.sh` fails `doctor` with the steps to move to `mordecai init`.

## Check what is configured

```sh
mordecai explain
mordecai sync --check
```

`explain` shows what runs, when, with which identity, and who merges. `sync --check` exits 1 when `.github/workflows/mordecai.yml` was edited by hand or no longer matches `factory.yaml`. It also exits 1 while copies of an enabled module's workflow exist, even when `mordecai.yml` is current. It exits 2 when the drift removes a module and you did not pass `--yes`.

## When work is blocked

Delivery stops at a limit and says so on the issue or pull request.

| Label | Meaning | What you do |
|---|---|---|
| `factory:review` | A change is waiting for you. | Review and merge, or comment. |
| `factory:blocked` | A budget is spent or the target is unreachable. The evidence is attached. | Read it, make the decision, then comment `/factory resume` from the `owner` account. |
| `needs-human` | A one-way door or a decision only you can make. | Decide. See [One-way paths](../reference/one-way-paths.md). |

`/factory resume` must come from the account in `owner` (or `FACTORY_OWNER`) and be later than the latest block. It clears the hold and renews the bounded repair budget. Other commenters cannot renew it. Details: [master bot guide](../factory/master-bot.md#operations-and-owner-decisions).

## Roll back

- **A bad Mordecai release:** `mordecai sync --upgrade OLD_TAG --allow-downgrade`, then merge. The pin returns to the earlier release. If `OLD_TAG` predates `workflow_call`, pin its commit with `--sha <commit> --runtime PATH` instead. See [Upgrade Mordecai](upgrade-mordecai.md).
- **A bad change Mordecai opened:** close the pull request, or revert the merge commit. A two-way door is by definition one revert.
- **A bad configuration change:** revert the `factory.yaml` or `mordecai.yml` pull request.
- **A leaked credential:** pause, rotate the App key or model key in the environment, run `mordecai doctor`, then resume. For the App key, generate a new key in the App settings and update the `FACTORY_APP_KEY` environment secret.

## Look at a run

`mordecai try` prints a run link. Otherwise open the Actions tab and the workflow named `mordecai`. Each job is named for its module job: `pull-request-review`, `daily-review`, `delivery-*`, `operations`. To start one by hand, use **Run workflow** and choose the job.
