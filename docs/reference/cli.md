# CLI

The `mordecai` command is `bin/mordecai.mjs` in this package. It needs Node.js 24 or later. From a checkout, run `node bin/mordecai.mjs`.

Run `mordecai --help` for the command list and `mordecai COMMAND --help` for each command's options. The text below is taken from that output.

The top-level help has three parts. `Start here:` lists the four journey commands, `init`, `try`, `explain` and `sync`. `Lower-level commands` lists the rest, with a note that the `init` and `try` journeys do not need them. The last line of the help says that enrollment uses the signed-in `gh` account and starts paused with manual merges. `mordecai COMMAND --help` prints the usage and options for one command.

Every command exits `2` on a usage error: an unknown flag, a flag without its value, a missing or surplus argument. Other failures exit `1`.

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
Usage: mordecai init [options]

  --module NAME            pullRequestReview, dailyReview or delivery (repeatable)
  --repo OWNER/REPO        default: the repository `gh repo view` reports
  --app-id ID              use an existing GitHub App ...
  --key-file PATH          ... with this private key (also where --create-app saves the new key)
  --create-app             register a new App with only the chosen modules' permissions
    --name NAME            App name (default: Mordecai)
    --organization ORG     register it under an organization
  --model PROVIDER/MODEL   default: opencode-go/muse-ember-1.1-free
  --model-key-file PATH    the model provider key; read from a file, never from a flag
  --runtime-ref TAG        Mordecai release to pin (default: the newest vX.Y.Z release that accepts workflow_call; if none does, pass --sha and --runtime)
  --sha SHA                pin this commit instead (with --runtime-ref TAG, --runtime checks that TAG is this commit)
  --runtime PATH           a Mordecai checkout: tags resolve there, and the pin is checked for workflow_call there
                           (without it the check reads raw.githubusercontent.com)
  --no-verify-pin          do not check that the pinned commit accepts workflow_call (a note is printed instead)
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
Usage: mordecai try [options]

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
Usage: mordecai explain [options]

  --module NAME      pullRequestReview, dailyReview, delivery, operations: also show every resolved value of that module and where it came from
  --json             print the report as JSON instead of text
  --forge NAME       github or gitlab: say "pull requests" or "merge requests" and leave out what GitLab cannot do (default: github)
  --app-id ID        the GitHub App id, shown with the identity
  --app-slug SLUG    the GitHub App slug, shown as the bot login (SLUG[bot])
  --repo OWNER/REPO  accepted and ignored: explain reads factory.yaml in the current directory
  --help             print this text
```

| Flag | Meaning |
|---|---|
| `--module NAME` | Show one module. |
| `--json` | Print JSON instead of text. |
| `--forge github\|gitlab` | Describe the module on that forge. On GitLab the review is a merge request pipeline and the check is a commit status. |
| `--app-id ID`, `--app-slug SLUG` | Show the App identity instead of "the GitHub App configured by FACTORY_APP_SLUG". |
| `--repo OWNER/REPO` | Accepted and ignored. `explain` describes the repository in the current directory. |

Exit codes: `0` success, `1` unreadable or invalid configuration, `2` usage error (an unknown flag, module or forge, a flag without its value) or no `factory.yaml` in the current directory.

`explain` and `sync` read `factory.yaml` from the current directory. Outside a repository with one, they stop with:

```text
No factory.yaml in <cwd>. Run `mordecai init --module pullRequestReview --sha <commit> --runtime PATH` to start, or set FACTORY_CONFIG.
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
Usage: mordecai sync [options]

  --check                   exit 1 and print the diff when the generated file is out of date
                            (exit 2, with the diff, when the file would also drop a module and --yes is absent)
  --check with --sha/--upgrade
                            compare against that pin, so a file that pins another commit is drift
  --check alone             compare against the file's own pin and factory.yaml; the pin's workflows are fetched from
                            raw.githubusercontent.com unless you pass --runtime PATH or --no-verify-pin
  --dry-run                 print the diff, write nothing (same exit 2 and diff for a module that would be dropped)
  --forge github|gitlab     default: detected from `git remote get-url origin`
  --upgrade TAG             pin the Mordecai release TAG (resolved to a commit SHA); refuses an older release than the current pin
  --runtime-ref TAG         the same as --upgrade TAG (the name "mordecai init" uses)
  --allow-downgrade         with --upgrade or --sha: allow a commit older than the current pin
  --sha SHA                 pin this commit (no tag lookup); the pin is checked in --runtime PATH, or on raw.githubusercontent.com without it
                            With --upgrade TAG, --runtime checks that TAG is this commit; without it the file names no tag
  --ci-workflow NAME        name of your CI workflow, for the delivery heartbeat (repeatable)
  --release-workflow NAME   name of your release workflow, for operations (repeatable)
  --runtime PATH            a Mordecai checkout: --upgrade and --from tags resolve there (never on the network), and the pin is
                            checked for workflow_call there; the newest release comes from its tags when it has any
  --no-verify-pin           do not check that the pinned commit accepts workflow_call (a note is printed instead)
  --force                   write mordecai.yml even though copied factory-*.yml workflows exist
  --yes                     write even though modules enabled in the current mordecai.yml are no longer enabled in factory.yaml
  --migrate                 plan the move from copied factory-*.yml workflows
    --apply                 with --migrate: write the caller and delete identical copies
    --from TAG|SHA          with --migrate: the Mordecai ref the copies were taken from (default: compare against the pin)
    --accept-defaults       with --migrate: accept differences that exist only because the legacy file omits a key that version 1
                            fills with the release default (the model chain, a limit); the plan lists them

Without a pin in the file, --sha or --upgrade, sync pins the newest vX.Y.Z release that accepts workflow_call
(it looks through the newest five; if none does, pass --sha).
Every pin is checked for workflow_call: with --runtime in that checkout, otherwise on raw.githubusercontent.com.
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

Without a flag `sync` reads the existing pin from the generated file. `--sha` or `--upgrade` replaces it. `--runtime-ref TAG` is another name for `--upgrade TAG` (the name `mordecai init` uses); naming two different tags is a usage error. `--sha` is checked to be a commit. The `# tag` comment is resolved from the tags that point at it, and the comment is omitted when none does. With `--runtime`, `sync` checks the pin locally. Without `--runtime`, `sync` fetches the workflow files from `raw.githubusercontent.com` to check it. If that fails, it exits 2 with `could not verify ...; pass --runtime PATH, or --no-verify-pin to skip`. `--no-verify-pin` skips the check. Without any check, `sync` prints a note that the commit was not verified.

For GitHub, the check also requires that every workflow file the enabled modules call (`delivery` includes the reviewer) has a `workflow_call:` trigger at the pinned commit. An uncallable pin is refused, and `sync` writes nothing:

```text
<label> predates callable workflows (<files> lack a workflow_call trigger). Pin a commit that has them: --sha <commit> --runtime PATH
```

The message adds `or --upgrade <tag>` only when a qualifying release exists. Until a release includes modular adoption, pin a commit with `--sha` and `--runtime`. `--ci-workflow` and `--release-workflow` are remembered in the file's `# options:` line.

A `--upgrade TAG --sha SHA` pair with `--runtime` fails when `TAG` does not point at `SHA`: `tag TAG points at <real>, not <sha>; drop --sha or pass the matching commit`. A tag missing from `--runtime PATH` fails without network access: `tag TAG not found in --runtime PATH; fetch tags there or pass --sha`.

With `--upgrade` or `--sha`, `sync` refuses to move the pin to an older release unless you pass `--allow-downgrade`. The message names the target as `--sha <sha> (<tag>|untagged)` or `vX.Y.Z (<sha>)` and ends with `is older than the current pin <sha> (<tag>); pass --allow-downgrade to move back`.

`sync` refuses to drop a module that the generated workflow still runs unless you pass `--yes`. This applies to write mode, `--dry-run` and `--check`. The message is `warning: <module> is enabled in .github/workflows/mordecai.yml but not in factory.yaml; this sync removes it`.

For `--migrate`, `--from` takes a tag or a full commit SHA. A SHA skips the tag lookup, but the commit is still fetched from GitHub unless `--runtime PATH` points at a local checkout. Use `--runtime` for offline use. `--sha` with `--migrate` sets the pin. It does not change `--from`. Plain `mordecai sync` refuses while a copied `factory-*.yml` workflow of an enabled module exists, because it would run twice next to `mordecai.yml`. It exits 2, and its message starts `Found copied Mordecai workflows (`, lists only those copies and names `--migrate`. `--force` overrides it. `--dry-run` prints that message as a warning and continues. `--check` prints the warning and exits 1 because `mordecai.yml` is missing or differs. A copy of a module that is not enabled is not a duplicate: it keeps running on its own triggers, so `sync` writes and prints `note: <files> still run on their own triggers (module <module> is not enabled)`. See [Migrate from copied workflows](../how-to/migrate-from-copied-workflows.md) for the plan's rules.

A `--migrate` plan that has a blocked entry exits 2 after printing the plan, with or without `--apply`, and changes nothing. Blocked means: the legacy `factory.yaml` says something version 1 cannot (the plan names each key path); the converted file would behave differently (the plan lists each difference); or a `modules:` block next to legacy keys disagrees with them (`remove the modules: block you added, or make it match the legacy keys`). Two checks use your environment, not the file. Version 1 takes the bot login from `FACTORY_APP_SLUG`: when the legacy login differs from what the converted file resolves to, the plan says `identities.<id>.login is <login>; version 1 takes the login from FACTORY_APP_SLUG. Run again with FACTORY_APP_SLUG=<slug> (and set the repository variable: gh variable set FACTORY_APP_SLUG --body <slug>)`. And a legacy file that omits a key version 1 fills with the release default (the model chain, a limit) differs by that default until you pass `--accept-defaults`, which lists those defaults in the plan instead. A role the legacy file grants but no module enables (a merger without `twoWayDoors`) is kept as an explicit `overrides.roles.<role>.permissions` grant, never dropped, because workflows gate on the role. When only kept copies remain, the plan says `Nothing to delete; <n> kept copies still run alongside mordecai.yml`.

On GitLab, `sync` supports `pullRequestReview` and `dailyReview`. It refuses `delivery` and `operations`. Pipeline schedules are not YAML, so it prints the `glab` commands that create them and never runs them. `--apply` exists only with `--migrate`. `--migrate` is GitHub only.

Exit codes: `0` success, `1` drift under `--check` or copied workflows present under `--check`, `2` usage or generation error, including a refused plain `sync` while copies of an enabled module exist, an uncallable or unverifiable pin, a `--migrate` plan with a blocked entry, and no `factory.yaml` in the current directory.

## `mordecai doctor`

```text
Usage: mordecai doctor [--repo OWNER/REPO]

Check a repository's enrollment: environments, secrets, variables, App installation and rules.
Changes nothing. Exits non-zero and lists the problems when something is missing.
Without --repo it checks the repository `gh repo view` reports (else the github.com origin remote), as init and try do.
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

## Usage of the lower-level commands

The output of `mordecai COMMAND --help`, for each lower-level command.

### `mordecai setup`

```text
Usage: mordecai setup --repo OWNER/REPO

Run `doctor`, then dispatch the factory setup check on the default branch.
```

### `mordecai activate`

```text
Usage: mordecai activate --repo OWNER/REPO --pilot ISSUE --setup-run RUN_ID

Activate delivery for one pilot issue after a successful setup run (sets FACTORY_PAUSED=false).
```

### `mordecai enroll`

```text
Usage: mordecai enroll --repo OWNER/REPO [--repo OWNER/REPO] --model PROVIDER/MODEL
       mordecai enroll --apply --repo OWNER/REPO --model PROVIDER/MODEL --app-id ID --key-file PATH [--model-key-file PATH]

Without --apply, prints the enrollment plan and changes nothing. With --apply, creates the
environments, secrets and variables, and enrolls each repository paused.
  --share-app-key   allow one App key to serve several repositories
```

### `mordecai register-url`

```text
Usage: mordecai register-url [--name NAME] [--no-open] [--dry-run]

Open GitHub's pre-filled App registration form (URL-parameter template). No key is captured.
  --name NAME   App name (default: Mordecai Factory)
  --no-open     print the URL, do not open a browser
  --dry-run     print the URL, do not open a browser
```

### `mordecai register`

```text
Usage: mordecai register [--dry-run]
       mordecai register --manifest --name NAME --key-file PATH [--organization ORG] [--dry-run]

Without --manifest this is register-url. With --manifest, registers the App through GitHub's
manifest flow and saves its private key to --key-file (a new file; it is never overwritten).
  --dry-run     print the manifest, register nothing
```

### `mordecai existing`

```text
Usage: mordecai existing --app-slug SLUG

Print the installation URL of an App you already registered.
```

### `mordecai publish-bundle`

```text
Usage: mordecai publish-bundle OWNER/REPO RUN ATTEMPT ISSUE BASE HEAD [--apply]

Review a protected candidate the factory could not publish itself, and open it as a draft pull request.
Run it locally with your own GitHub CLI login (no GITHUB_TOKEN or GH_TOKEN set).

  OWNER/REPO   the repository the factory run was for
  RUN ATTEMPT  the factory run and attempt that produced the candidate
  ISSUE        the issue number
  BASE HEAD    the full commit SHAs of the default branch the candidate was built on, and of the candidate
  --apply      push the candidate and open the draft pull request; without it the diff is shown and nothing is published
```
