<p align="center">
  <img src="assets/mordecai.svg" width="180" alt="Mordecai logo">
</p>

# Mordecai

Mordecai reviews pull requests, scans your codebase on a schedule, and delivers approved issues as reviewed pull requests. You turn on one capability at a time with a few lines in `factory.yaml`.

Mordecai merges nothing on its own unless you set `delivery.merge: twoWayDoors`. Maintainers keep every merge by default.

Named for Dungeon Crawler Carl's guildmaster: the trainer who knows the System's rules and keeps the party pointed at the next floor.

## Requirements

- Node.js 24 or later.
- [`gh`](https://cli.github.com/), signed in as an administrator of the repository (`gh auth login`).
- A GitHub App. `mordecai init` can create one for you or use one you already have. See [Connect a GitHub App](docs/how-to/connect-a-github-app.md).
- A model provider key. The default model chain uses OpenCode (`OPENCODE_API_KEY`). OpenAI and Anthropic keys also work.

## Three journeys

`init`, `try`, `doctor` and `setup` ask `gh` for the repository, or take `--repo OWNER/REPO`. Run them from any directory. `sync`, `explain` and `sync --migrate` read `factory.yaml` from the current directory. Run them from the repository root, or set `FACTORY_CONFIG` to the file's path for `explain`. Each journey ends with `mordecai try`, which shows Mordecai working on your repository.

No released tag up to v1.22.0 has callable workflows, so every journey pins a commit. Replace `<commit>` with a full 40-character SHA of `OWNER/mordecai` that has them, and `PATH` with a local clone of `OWNER/mordecai` at that commit. See [Pin a commit](docs/tutorials/review-your-first-pull-request.md#pin-a-commit).

### Review pull requests

1. `mordecai init --module pullRequestReview --sha <commit> --runtime PATH` connects the App, sets up the repository, and opens one adoption pull request with two files.
2. Review and merge that pull request.
3. `mordecai try` asks before it un-pauses Mordecai (sets `FACTORY_PAUSED=false`), then reviews one open pull request and prints the link to the run. With no pull request open, it un-pauses Mordecai and says the next pull request will be reviewed.

Tutorial: [Review your first pull request](docs/tutorials/review-your-first-pull-request.md).

### Review the codebase daily

1. Add `dailyReview: {}` under `modules` in `factory.yaml`. The file needs a top-level `version: 1` line. It may appear anywhere in the file; the first line is recommended. Without it, `sync` refuses with `modules: requires a version: 1 line`. A file with only a `modules:` key gets it from `mordecai sync --migrate --from TAG --sha <commit> --runtime PATH --apply`. A legacy file converts first with `mordecai sync --migrate --sha <commit> --runtime PATH`; see [Existing installs](#existing-installs).
2. `mordecai sync --sha <commit> --runtime PATH` regenerates the workflow. Run `mordecai sync --dry-run` first to see the diff. Commit both files in a pull request.
3. `mordecai try --module dailyReview` runs the review once in preview mode. Nothing is written to GitHub.

Tutorial: [Add a daily review](docs/tutorials/add-a-daily-review.md).

### Deliver issues

1. On an existing install, add `delivery: {}` under `modules` in `factory.yaml`, then run `mordecai sync --sha <commit> --runtime PATH`. On a new install, `mordecai init --module delivery --sha <commit> --runtime PATH` adds the delivery module, its labels, and the adoption pull request. On an existing install, `init --module delivery` exits 2 and prints the YAML to add.
2. Run `mordecai setup` and wait for it to pass. Then activate one pilot issue with `mordecai try --repo OWNER/REPO --module delivery --issue N --setup-run RUN_ID`.
3. Add the `ready-for-agent` label to the pilot issue. Mordecai opens a pull request on a `factory/*` branch.

Tutorial: [Deliver your first issue](docs/tutorials/deliver-your-first-issue.md). Delivery activation has a current limitation; the tutorial describes it.

## What each installation does and does not do

| Module | It does | It does not |
|---|---|---|
| `pullRequestReview` | Posts one signed review comment and a `Factory Review` check on each pull request from a branch in your repository. | Merge, push, label, or review fork pull requests. |
| `dailyReview` | Runs experts over the default branch on a schedule and publishes a preview, a digest issue, or one issue per finding. | Queue anything for delivery. It never adds `ready-for-agent`. |
| `delivery` | Implements issues you offer, repairs red checks, and asks for your decision when it reaches a limit. | Merge. With `merge: manual` (the default) a maintainer merges every pull request. With `merge: twoWayDoors`, Mordecai merges only changes that are green, reviewed on the exact head, and touch no one-way door. |
| `operations` | Probes one health URL and reports, or restarts the named apps once. | Roll back, scale, or migrate. |

Run `mordecai explain` at any time. It prints what will run, when, with which identity, what it can publish, and who merges. It needs no credentials. Plain `mordecai explain` lists each fixed background pass, one per line, as `<cron>  <job id> (<purpose>)`: the 30-minute pull request review pass and the delivery jobs. `mordecai explain --module NAME` also adds a table of every resolved value of that module, with its source.

## Existing installs

A `factory.yaml` without `version: 1` is the legacy shape. It keeps working and loads exactly as before. Your copied `factory-*.yml` workflows keep working too.

To move to the module shape, run `mordecai sync --migrate` from your repository. It prints a plan, and `--apply` writes the generated workflow and deletes the copies that are identical to the release they came from. Locally modified copies are kept for you to decide. See [Migrate from copied workflows](docs/how-to/migrate-from-copied-workflows.md).

A `factory.yaml` with a `modules:` key and no `version: 1` is handled by `mordecai sync --migrate`:

- If `modules:` is the only key, `mordecai sync --migrate --from TAG --sha <commit> --runtime PATH --apply` adds `version: 1`. `--from TAG` is optional. It names the release the copies came from.
- If the file also has legacy keys and a stray `modules:` block, the block is converted when it agrees with the legacy settings. It is refused when it conflicts, and `--apply` exits 2. See the [factory.yaml reference](docs/reference/factory-yaml.md).

A legacy `factory.yaml` converts to version 1 in the same plan. Run `mordecai sync --migrate --sha <commit> --runtime PATH`. The plan prints `convert   factory.yaml (legacy → version 1)` and the converted file, and `--apply` writes it. The plan checks that the converted file behaves the same as the legacy one. If it does not, the plan prints the difference and `--apply` refuses. The v1 file has no identity. The login comes from the `FACTORY_APP_SLUG` repository variable, and the plan warns about it.

See [Migrate from copied workflows](docs/how-to/migrate-from-copied-workflows.md#convert-factoryyaml-to-version-1).

`mordecai init` never overwrites an existing `factory.yaml`. If `factory.yaml` exists and does not enable the requested module, `init` exits 2 and prints `factory.yaml exists and does not enable <m>. Add this under modules, then run mordecai sync again:` (or `mordecai init again:` when mordecai.yml does not exist yet). Add the YAML it prints under `modules`, then run the command it names. The legacy install path, `scripts/bootstrap.sh`, still works. New installs should use `mordecai init`.

## GitLab status

GitLab support is partial.

- Configuration, `mordecai explain --forge gitlab`, and `mordecai sync --forge gitlab` work. Sync writes `.gitlab/mordecai.yml` for `pullRequestReview` and `dailyReview`. It refuses `delivery` and `operations`.
- A forge adapter for GitLab exists in `scripts/factory/forge/`, and it passes the same contract tests as the GitHub adapter.
- Running reviews on GitLab is not supported yet. The review path still calls `gh` directly, and there is no GitLab review entry point. `mordecai init` and `mordecai try` work on GitHub only.

The [evals design](docs/factory/design/evals.md) lists exactly what each journey supports on each forge.

## Documentation

- Tutorials: [review a pull request](docs/tutorials/review-your-first-pull-request.md), [add a daily review](docs/tutorials/add-a-daily-review.md), [deliver an issue](docs/tutorials/deliver-your-first-issue.md).
- How-to guides:
  [connect a GitHub App](docs/how-to/connect-a-github-app.md),
  [upgrade Mordecai](docs/how-to/upgrade-mordecai.md),
  [migrate from copied workflows](docs/how-to/migrate-from-copied-workflows.md),
  [operate and recover](docs/how-to/operate-and-recover.md),
  [add a skill](docs/how-to/add-a-skill.md),
  [add an expert](docs/how-to/add-an-expert.md),
  [add an MCP tool](docs/how-to/add-an-mcp-tool.md),
  [call the reusable workflows](docs/how-to/call-the-reusable-workflows.md).
- Reference: [`factory.yaml`](docs/reference/factory-yaml.md), [CLI](docs/reference/cli.md), [permissions](docs/reference/permissions.md), [one-way paths](docs/reference/one-way-paths.md), [expert contract](docs/reference/expert-contract.md).
- Explanation: [how it works](docs/explanation/how-it-works.md), [adoption roadmap](docs/explanation/roadmap.md), [vision](VISION.md).
- Operating manual for contributors and owners: [docs/factory/README.md](docs/factory/README.md), [glossary](docs/factory/CONTEXT.md), [design notes](docs/factory/design/modular-adoption.md), [evals](docs/factory/design/evals.md).
- Examples: [`examples/v1/`](examples/v1) holds module-shape files. [`examples/web-app.factory.yaml`](examples/web-app.factory.yaml) and [`examples/dotfiles.factory.yaml`](examples/dotfiles.factory.yaml) use the legacy shape. `examples/web-app.factory.yaml` is the current legacy example on `main`, not a release policy. Compare it with your own `factory.yaml` rather than copying it.

## Reference notes

- **Configuration precedence**, highest first: `FACTORY_*` environment variables (repository variables that workflows bind in), then `factory.yaml`, then the release defaults. A legacy install falls back to `factory.json` when it has no YAML. `FACTORY_PAUSED` is read only from the environment. Check the seam without credentials: `FACTORY_CONFIG=./factory.yaml node scripts/smoke-config.mjs`. Full table: [factory.yaml reference](docs/reference/factory-yaml.md).
- **Versions** are semver tags on `main`. Pushing `vX.Y.Z` makes the release workflow float `vX`. The generated workflow pins a full commit SHA with the tag as a comment, so an upgrade is a one-line diff (`mordecai sync --upgrade vX.Y.Z`). The generated caller calls Mordecai's workflows with `workflow_call`, so the pin must be a release or commit whose workflows accept that trigger. No tag up to v1.22.0 does.
  - `init` and `sync` pick the newest `vX.Y.Z` release whose workflows accept `workflow_call`, and print `pinning vX.Y.Z (newest release)` when they pick a tag. If none qualifies, they stop with `Pin a commit: mordecai <init|sync> --sha <commit> --runtime PATH (<reason>)`, naming the command you ran.
  - With neither `--sha` nor `--runtime`, `init` and `sync` run `git ls-remote --tags https://github.com/OWNER/mordecai` to find the newest release. `--runtime PATH` avoids that network call.
  - `--runtime PATH` is a local clone of `OWNER/mordecai` at the pinned commit. With it, `init` and `sync` check the pin locally and refuse one that predates callable workflows. Uppercase SHAs are accepted. A pin that is not in that checkout fails with `commit <sha> is not in --runtime PATH; fetch it there or pass a commit it has`, and the command never uses the network.
  - Without `--runtime`, `init` and `sync` fetch the workflow files from `raw.githubusercontent.com` to check the pin. On success they print `verified <label> accepts workflow_call (raw.githubusercontent.com)`. If that fails they exit 2: `could not verify ...; pass --runtime PATH, or --no-verify-pin to skip`. Only `--no-verify-pin` skips the check.
  - `mordecai explain` prints `Pinned: <sha> (<tag>|untagged)` from `mordecai.yml`. Its header's `CLI` line shows the checkout the command runs from.
- **Gate 1 stays consumer-owned.** `scripts/factory/gate.sh` runs your validation commands. Delivery needs Gate 1, or `modules.delivery.checks.required`, before it starts.
- **Unknown commands.** `mordecai <x>` with an unknown command prints `Unknown command '<x>'. Did you mean '<closest>'? Run mordecai --help.` and exits 2.
- **Usage errors.** Every usage error exits 2, including an unknown flag.
- **Status**: [`examples/web-app.factory.yaml`](examples/web-app.factory.yaml) is a legacy-shape policy; [`examples/v1/web-app.factory.yaml`](examples/v1/web-app.factory.yaml) expresses the same policy in the module shape.

## Mordecai as a consumer

The root `factory.yaml` describes Mordecai's own delivery policy. Validate the checkout with Node.js 24 and `bash scripts/factory/gate.sh`. CI also runs `actionlint` and publishes the `CI` check on pull requests.

Enrollment starts paused with one issue slot and manual merges. Leave `FACTORY_PAUSED` unset or set it to `true` until the owner has reviewed the trusted runtime, installed the App on this repository, configured its credentials and model access, and run `factory: setup check`. Keep `FACTORY_AUTOMERGE` unset or false. App installation and protected branch configuration are owner actions. Success requires a real `ready-for-agent` issue, an App-created pull request, and the checks on its head.

Use the [local App installer and self-delivery runbook](docs/factory/self-delivery.md) to enroll Mordecai or another selected repository.
