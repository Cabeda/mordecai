# CLI

The `mordecai` command is `bin/mordecai.mjs` in this package. It needs Node.js 24 or later. From a checkout, run `node bin/mordecai.mjs`.

Run `mordecai --help` for the command list and `mordecai COMMAND --help` for each command's options. The text below is taken from that output.

The top-level help has three parts. `Start here:` lists the four journey commands, `init`, `try`, `explain` and `sync`. `Lower-level commands` lists the rest, with a note that the `init` and `try` journeys do not need them. The last line of the help says that enrollment uses the signed-in `gh` account and starts paused with manual merges. `mordecai COMMAND --help` prints the usage and options for one command.

Four commands carry the journeys: `init`, `try`, `explain` and `sync`. `doctor`, `setup`, `activate` and the registration commands are lower-level onboarding commands.

Commands that read or change a repository use the signed-in GitHub CLI account (`gh auth login`). When `gh` is not signed in, `init` and `try` stop with exit code 2 and this message:

```text
gh is not signed in. Run `gh auth login` as an administrator of <owner/repo>, then run this command again.
```

`init --dry-run` prints the same warning, followed by `gh said: ...`, so you can see the problem before you run it for real. It exits 0 even when `gh` is not signed in.

Config errors name the file that was actually read, so check that path first when a value seems ignored.

## `mordecai init`

Adopt Mordecai in one repository, one capability at a time. It verifies the GitHub App, creates the `factory-publish` and `factory-model` environments, sets secrets and variables, and opens one adoption pull request from the branch `mordecai/adopt` with `factory.yaml` and `.github/workflows/mordecai.yml`. It never pushes to the default branch and never overwrites an existing `factory.yaml`. Re-running it resumes: whatever exists is skipped.

```text
mordecai init [options]

  --module NAME            pullRequestReview, dailyReview or delivery (repeatable)
  --repo OWNER/REPO        default: the repository `gh repo view` reports
  --app-id ID              use an existing GitHub App ...
  --key-file PATH          ... with this private key (also where --create-app saves the new key)
  --create-app             register a new App with only the chosen modules' permissions
    --name NAME            App name (default: Mordecai)
    --organization ORG     register it under an organization
  --model PROVIDER/MODEL   default: opencode-go/muse-ember-1.1-free
  --model-key-file PATH    the model provider key; read from a file, never from a flag
  --runtime-ref TAG        Mordecai release to pin (default: the newest vX.Y.Z release that accepts workflow_call)
  --sha SHA                pin this commit (full 40-character SHA) instead of a release
  --runtime PATH           a local clone of Cabeda/mordecai; checks the pin without the network
  --no-verify-pin          skip the check that the pin accepts workflow_call
  --rulesets               delivery only: also create the delivery rulesets
  --yes                    do not ask for confirmation
  --dry-run                print the plan and the pull request body; change nothing
```

Without `--module` in a terminal, `init` asks which capability you want first. Without a terminal, `--module` is required. `operations` is not an `init` choice. Add it to `factory.yaml` yourself.

Pinning: `init` pins the newest `vX.Y.Z` release whose workflows accept `workflow_call`, unless you pass `--runtime-ref`. No tag up to v1.22.0 does. When none qualifies, `init` stops with `No Mordecai release accepts workflow_call yet (newest: vX.Y.Z). Pin a commit instead: mordecai sync --sha <sha> --runtime PATH`. Until a release includes modular adoption, pass `--sha <commit> --runtime PATH`. `--runtime PATH` is a local clone of `Cabeda/mordecai` at that commit. Without `--runtime`, `init` fetches the workflow files from `raw.githubusercontent.com` to check the pin. If that fails, it exits 2 with `could not verify ...; pass --runtime PATH, or --no-verify-pin to skip`. `--no-verify-pin` skips the check.

An uncallable pin is refused with `<label> predates callable workflows (<files> lack a workflow_call trigger). Pin a commit that has them: --sha <commit> --runtime PATH`, plus `or --upgrade <tag>` when a qualifying release exists. `init --dry-run` exits 2 on an uncallable pin. Unlike the `gh` sign-in warning, it does not exit 0.

If `factory.yaml` exists, `init` keeps it unchanged and says whether the module you asked for is enabled:

```text
factory.yaml exists; init keeps it unchanged. <module> is <already enabled|not in it: add `<module>: {}` under modules yourself>
```

Add the module yourself when the file does not enable it, then run `mordecai sync`. A legacy file with `modules:` and no `version: 1` must be converted first. See [Migrate from copied workflows](../how-to/migrate-from-copied-workflows.md).

The model provider decides the secret name: `opencode/` and `opencode-go/` use `OPENCODE_API_KEY`, `openai/` uses `OPENAI_API_KEY` and `anthropic/` uses `ANTHROPIC_API_KEY`.

Exit codes: `0` success, `1` failure, `2` usage error, `gh` not signed in, or an uncallable pin.

## `mordecai try`

Run the enabled module once on real work, after the adoption pull request is merged. It refuses until `.github/workflows/mordecai.yml` is on the default branch and `factory.yaml` has `version: 1`.

```text
mordecai try [options]

  --module NAME      pullRequestReview, dailyReview or delivery (default: the first enabled)
  --repo OWNER/REPO  default: the repository `gh repo view` reports
  --pr N             pullRequestReview: the open pull request to review
  --issue N          delivery: the pilot issue (an open issue without the ready label)
  --setup-run ID     delivery: the successful factory setup run (see `mordecai setup`)
  --yes              do not ask before setting FACTORY_PAUSED=false
```

| Module | What `try` does |
|---|---|
| `pullRequestReview` | Lists open, non-draft pull requests from this repository. Asks before setting `FACTORY_PAUSED=false`. Dispatches the `pull-request-review` job for the chosen pull request and prints the run link. |
| `dailyReview` | Asks before setting `FACTORY_PAUSED=false`. Dispatches the `daily-review` job with `publish=preview`. Preview writes nothing to GitHub. |
| `delivery` | Lists open issues without `ready-for-agent`. Without `--setup-run` it prints what to run first and stops. With it, activates the pilot issue (sets `FACTORY_PILOT_ISSUE` and `FACTORY_PAUSED=false`). It requires a fresh `factory-setup.yml` run. |

Several eligible pull requests or issues need `--pr` or `--issue` when there is no terminal. Without `--yes` and without a terminal, `try` refuses to change `FACTORY_PAUSED`.

Exit codes: `0` success, `1` refusal or failure, `2` usage error or `gh` not signed in.

## `mordecai explain`

Offline and credential-free. Reads `factory.yaml` (honouring `FACTORY_CONFIG` and the `FACTORY_*` variables) and says what each module runs on, with which identity and model, what it can publish and who merges.

```text
mordecai explain [--module pullRequestReview|dailyReview|delivery|operations] [--json] [--forge github|gitlab] [--app-id ID] [--app-slug SLUG]
```

| Flag | Meaning |
|---|---|
| `--module NAME` | Show one module. |
| `--json` | Print JSON instead of text. |
| `--forge github\|gitlab` | Describe the module on that forge. On GitLab the review is a merge request pipeline and the check is a commit status. |
| `--app-id ID`, `--app-slug SLUG` | Show the App identity instead of "the GitHub App configured by FACTORY_APP_SLUG". |

Exit codes: `0` success, `1` unreadable or invalid configuration, `2` no `factory.yaml` in the current directory, `64` usage error.

`explain` and `sync` read `factory.yaml` from the current directory. Outside a repository with one, they stop with:

```text
No factory.yaml in <cwd>. Run `mordecai init --module pullRequestReview` to start, or set FACTORY_CONFIG.
```

What `explain` says about each module:

- `pullRequestReview` also runs every 30 minutes on a schedule (`*/30 * * * *`). The schedule catches pull request events that GitHub did not deliver. The event triggers stay the primary path.
- `dailyReview` with `publish: digest` files one issue per day labelled `factory:digest`.
- A custom expert under `experts:` is marked `(validated, not executed yet)`. Its configuration is checked, but nothing runs it. See [Add an expert](../how-to/add-an-expert.md).
- Before `mordecai init` has run, the identity reads `not set yet (mordecai init configures it; until then mordecai-factory[bot])`.
- With `delivery.merge: twoWayDoors`, a merge waits for the built-in required checks plus `delivery.checks.required`.

## `mordecai sync`

Regenerate the forge caller from `factory.yaml`, print the diff, and write the file. On GitHub the file is `.github/workflows/mordecai.yml`. On GitLab it is `.gitlab/mordecai.yml`.

```text
mordecai sync [options]

  --check                   exit 1 and print the diff when the generated file is out of date
  --dry-run                 print the diff, write nothing
  --forge github|gitlab     default: detected from `git remote get-url origin`
  --upgrade TAG             pin the Mordecai release TAG (resolved to a commit SHA); refuses an older release than the current pin
  --allow-downgrade         with --upgrade or --sha: allow the pin to move to an older release
  --sha SHA                 pin this commit (full 40-character SHA; no tag lookup)
  --runtime PATH            a local Mordecai checkout: tags (--upgrade, --from, the newest release) resolve there before the network, and the pin is checked there
  --no-verify-pin           skip the check that the pin accepts workflow_call
  --ci-workflow NAME        name of your CI workflow, for the delivery heartbeat (repeatable)
  --release-workflow NAME   name of your release workflow, for operations (repeatable)
  --force                   write mordecai.yml even though copied factory-*.yml workflows exist
  --yes                     write even though a module enabled in the current mordecai.yml is no longer enabled in factory.yaml
  --migrate                 plan the move from copied factory-*.yml workflows
    --apply                 with --migrate: write the caller and delete identical copies
    --from TAG|SHA          with --migrate: the Mordecai ref the copies were taken from (see the ref order in the migration guide)
```

Without a pin in the file, `--sha` or `--upgrade`, `sync` pins the newest `vX.Y.Z` release that accepts `workflow_call`.

Write mode prints one line:

- `wrote <path> (new file, N lines)` when the file is created.
- `updated <path> (+A -D lines)` when it changes.
- `<path> is up to date` when nothing changes.

Write mode does not print the diff. Run `--dry-run` first to read it. The full diff prints with `--dry-run` or `--check`.

`--dry-run` prints the first line `mordecai sync (dry run): <path> would be created|updated|unchanged. Nothing was written.` and then the diff, if there is one. It writes nothing.

When delivery is enabled and you pass no `--ci-workflow`, `sync` warns `assuming your CI workflow is named "CI"; pass --ci-workflow NAME if it differs (delivery's heartbeat listens for it)`.

Outside a repository with no `factory.yaml`, `sync` stops with exit code 2 and the same message as `explain` (see above).

Without a flag `sync` reads the existing pin from the generated file. `--sha` or `--upgrade` replaces it. `--sha` is checked to be a commit. The `# tag` comment is resolved from the tags that point at it, and the comment is omitted when none does. With `--runtime`, `sync` checks the pin locally. Without `--runtime`, `sync` fetches the workflow files from `raw.githubusercontent.com` to check it. If that fails, it exits 2 with `could not verify ...; pass --runtime PATH, or --no-verify-pin to skip`. `--no-verify-pin` skips the check. Without any check, `sync` prints a note that the commit was not verified.

For GitHub, the check also requires that every workflow file the enabled modules call (`delivery` includes the reviewer) has a `workflow_call:` trigger at the pinned commit. An uncallable pin is refused, and `sync` writes nothing:

```text
<label> predates callable workflows (<files> lack a workflow_call trigger). Pin a commit that has them: --sha <commit> --runtime PATH
```

The message adds `or --upgrade <tag>` only when a qualifying release exists. Until a release includes modular adoption, pin a commit with `--sha` and `--runtime`. `--ci-workflow` and `--release-workflow` are remembered in the file's `# options:` line.

A `--upgrade TAG --sha SHA` pair with `--runtime` fails when `TAG` does not point at `SHA`: `tag TAG points at <real>, not <sha>; drop --sha or pass the matching commit`. A tag missing from `--runtime PATH` fails without network access: `tag TAG not found in --runtime PATH; fetch tags there or pass --sha`.

With `--upgrade` or `--sha`, `sync` refuses to move the pin to an older release unless you pass `--allow-downgrade`. The message is `vX.Y.Z (<sha>) is older than the current pin <sha>; pass --allow-downgrade to move back`.

`sync` refuses to drop a module that the generated workflow still runs unless you pass `--yes`. This applies to write mode, `--dry-run` and `--check`. The message is `warning: <module> is enabled in .github/workflows/mordecai.yml but not in factory.yaml; this sync removes it`.

For `--migrate`, `--from` takes a tag or a full commit SHA. A SHA skips the tag lookup, but the commit is still fetched from GitHub unless `--runtime PATH` points at a local checkout. Use `--runtime` for offline use. `--sha` with `--migrate` sets the pin. It does not change `--from`. Plain `mordecai sync` refuses while copied `factory-*.yml` workflows exist. It exits 2, and its message starts `Found copied Mordecai workflows (` and names `--migrate`. `--force` overrides it. `--dry-run` prints that message as a warning and continues. `--check` prints the warning and exits 1 because `mordecai.yml` is missing or differs. See [Migrate from copied workflows](../how-to/migrate-from-copied-workflows.md) for the plan's rules.

On GitLab, `sync` supports `pullRequestReview` and `dailyReview`. It refuses `delivery` and `operations`. Pipeline schedules are not YAML, so it prints the `glab` commands that create them and never runs them. `--apply` exists only with `--migrate`. `--migrate` is GitHub only.

Exit codes: `0` success, `1` drift under `--check` or copied workflows present under `--check`, `2` usage or generation error, including a refused plain `sync` while copies exist, an uncallable or unverifiable pin, and no `factory.yaml` in the current directory.

## `mordecai doctor`

```text
mordecai doctor --repo OWNER/REPO
mordecai doctor --help
```

Checks what the enabled modules need: the App installation permissions, both environments (default branch only), secrets by name, variables, the generated workflow (an offline `sync --check`) and, for delivery, the labels, Gate 1 and the default branch rules. It prints each problem as an instruction and starts nothing. `--help` prints doctor's usage. A `bootstrap.sh` install fails with migration steps.

## Lower-level commands

| Command | Use |
|---|---|
| `mordecai setup --repo OWNER/REPO` | Runs `doctor`, then dispatches `factory-setup.yml` on `main`. Needs exactly one repository. |
| `mordecai activate --repo OWNER/REPO --pilot ISSUE --setup-run RUN_ID` | Activates delivery for one pilot issue. `try --module delivery` calls the same code. |
| `mordecai enroll --repo OWNER/REPO [--repo ...] --model PROVIDER/MODEL [--dry-run]` | The earlier enrollment path. It opens a pull request that copies the runtime's templates (scripts, `.opencode`, workflows) into the repository, including `factory-setup.yml`. Prints a plan. With `--apply --app-id ID --key-file PATH [--model-key-file PATH]` it enrolls. |
| `mordecai register-url [--name NAME] [--no-open] [--dry-run]` | Opens GitHub's pre-filled App registration form. |
| `mordecai register [--manifest --name NAME --key-file PATH [--organization ORG]] [--dry-run]` | Without `--manifest`, the same as `register-url`. With it, captures the private key automatically into a new file. |
| `mordecai existing --app-slug SLUG` | Prints the installation URL of an existing App. |
| `mordecai publish-bundle` | Internal. The trusted publish step calls it. |

New installs use `init`. `enroll` and `scripts/bootstrap.sh` are the legacy paths.
