# Deliver your first issue

You will let Mordecai implement one small issue as a pull request, with Gate 1 evidence and a signed review. You merge it. It takes about an hour, most of it waiting for runs.

Delivery is the largest module. It writes code, so it asks for more permissions and more setup than review. Do [Review your first pull request](review-your-first-pull-request.md) first. Its [Pin a commit](review-your-first-pull-request.md#pin-a-commit) section explains the `--sha` and `--runtime` values used below.

## Current limitation

Delivery activation is not yet one command. `mordecai try --module delivery` stops until you pass `--setup-run RUN_ID`, the ID of a successful `factory: setup check` run. That run comes from `.github/workflows/factory-setup.yml`, which `mordecai init` and `mordecai sync` do not generate. They write only `factory.yaml` and `.github/workflows/mordecai.yml`. Until `init` also installs the setup workflow, you need a copy of `factory-setup.yml` from the Mordecai release you pin in the repository's default branch. This page was written from the code of the CLI; it has not been run end to end on a scratch repository.

## Before you start

- A repository with CI that publishes check runs, or a `scripts/factory/gate.sh` that runs your validation commands (Gate 1). `doctor` fails without one of them.
- A Mordecai install for another module, or a new one. `init` adds delivery to a new install. If `factory.yaml` exists and does not enable delivery, `init` exits 2 and prints one of two messages. When `mordecai.yml` does not exist yet, it prints `factory.yaml exists and does not enable delivery. Add this under modules, then run mordecai init again:`. When it does exist, it prints `factory.yaml exists and does not enable delivery. Add this under modules, then run mordecai sync again:`. Add the YAML it prints under `modules`, then run the command it names.
- One small, well-specified issue with acceptance criteria. Delivery is for work you could review in one sitting.
- The GitHub App has `contents: write`, `pull_requests: write`, `issues: write`, `actions: read` and `checks: write`. See [Permissions](../reference/permissions.md).

## 1. Choose how much Mordecai decides

Delivery defaults are conservative: `intake: off`, `merge: manual`, `conflicts: manual`, one change at a time, three attempts per task, two issues per day.

```yaml
version: 1
modules:
  delivery:
    checks:
      required: ["CI"]   # must match a check your CI reports; added to the built-in checks
```

We recommend `version: 1` as the first line of `factory.yaml`. The loader accepts it anywhere. If `factory.yaml` has `modules:` and no `version: 1` line, `sync` refuses with `modules: requires a version: 1 line`. Add the line, then run the command again. An empty `version:` or `version: "0"` is read as the legacy shape.

Leave `merge: manual`. Mordecai then merges nothing. Set `merge: twoWayDoors` only after you have read [One-way paths](../reference/one-way-paths.md) and agree with that list. Changing a merge setting is an owner decision. `doctor`'s setup check does not block either setting; see [factory.yaml](../reference/factory-yaml.md#legacy-shape).

## 2. Add delivery

```sh
mordecai init --module delivery --repo OWNER/REPO \
  --app-id 123456 --key-file ~/my-app.pem \
  --model-key-file ~/mordecai-model.key --rulesets \
  --sha <commit> --runtime PATH
```

`--rulesets` also creates the delivery rulesets. Without it, you create the `Factory Review` required-check ruleset yourself. `init` also creates the labels `ready-for-agent`, `factory:review`, `factory:blocked` and `needs-human`.

The adoption pull request lists the CI checks found on your default branch, or says `no CI checks found — configure them before enabling delivery`. Fix that before you continue. Merge the pull request.

## 3. Run the setup check

```sh
mordecai doctor --repo OWNER/REPO
mordecai setup --repo OWNER/REPO
```

`doctor` verifies the App, environments, secrets, variables, labels, Gate 1 and rulesets. `setup` runs `doctor` and then dispatches `factory-setup.yml` on `main`. Wait for the run to pass, and note its run ID from the URL.

## 4. Activate one pilot issue

Pick an open issue that does not yet carry `ready-for-agent`.

```sh
mordecai try --repo OWNER/REPO --module delivery --issue 12 --setup-run 123456789
```

Activation requires a successful, fresh setup run on the current `main`. If you change credentials or the runtime pin afterwards, run setup again. Activation sets `FACTORY_PILOT_ISSUE` and `FACTORY_PAUSED=false`. `try` asks before it does. Pass `--yes` to skip the question.

## 5. Offer the issue

Add the `ready-for-agent` label to the pilot issue. Mordecai now:

1. Reproduces and implements the issue in an isolated workspace and runs Gate 1.
2. Opens a pull request on a `factory/*` branch with a token minted after the run.
3. Runs your CI and an independent review that is signed to the exact head.
4. Repairs review findings or red required checks on the same branch, up to `limits.attemptsPerTask` times.
5. Hands the change to you with the label `factory:review`.

If it reaches a limit or needs a decision, it labels the issue `factory:blocked` or `needs-human` and attaches the evidence.

You merge the pull request. With `merge: manual`, nothing else ever merges it.

## Stop at any time

```sh
gh variable set FACTORY_PAUSED --body true
```

See [Operate and recover](../how-to/operate-and-recover.md).
