# CLI

The `mordecai` command is `bin/mordecai.mjs` in this package. It needs Node.js 24 or later. From a checkout, run `node bin/mordecai.mjs`.

Run `mordecai --help` for the command list and `mordecai COMMAND --help` for each command's options. The text below is taken from that output.

The top-level help has three parts. `Start here:` lists the four journey commands, `init`, `try`, `explain` and `sync`. `Lower-level commands` lists the rest, with a note that the `init` and `try` journeys do not need them. The last line of the help says that enrollment uses the signed-in `gh` account and starts paused with manual merges. `mordecai COMMAND --help` prints the usage and options for one command.

Every command exits `2` on a usage error (an unknown flag, a flag without its value, a missing or surplus argument), when `gh` is not signed in, and, for `explain` and `sync`, when `factory.yaml` cannot be loaded or does not exist. Other failures exit `1`. A legacy-shaped `factory.yaml` that `init` refuses is one of those: it exits `1`, not `2`, because the flags were fine. An unknown flag that starts a real one (`--key` for `--key-file`) prints `Did you mean --key-file?` and names every flag it starts (`Did you mean --runtime or --runtime-ref?`). Otherwise one that is within two edits of a real flag prints `Did you mean --<flag>?` before the usage block, and one that differs only in letter case prints `Did you mean --<flag>? Flags are case-sensitive.`. A `--flag=value` spelling is read the same way. A value that cannot be used (a bad `--sha`, repository or tag) prints one line and no usage block. So do `sync` flags that are fine alone and cannot go together, and `init` key files that are missing: those add `Run mordecai <command> --help for options.`.

Four commands carry the journeys: `init`, `try`, `explain` and `sync`. `doctor`, `setup`, `activate` and the registration commands are lower-level onboarding commands.

Commands that read or change a repository use the signed-in GitHub CLI account (`gh auth login`). When `gh` is not signed in, `init`, `try`, `doctor`, `setup`, `activate` and `enroll` stop with exit code 2 and this message:

```text
gh is not signed in. Run `gh auth login` as an administrator of <owner/repo>, then run this command again.
```

`init --dry-run` words it differently, because it is a warning and not a failure: `gh: not signed in. A real run needs `gh auth login` as an administrator of <owner/repo>.`, followed by `gh said: ...`. It exits 0 even when `gh` is not signed in, so you can see the problem before you run it for real.

Config errors name the file that was actually read, so check that path first when a value seems ignored. A file that was read and is invalid is named by its path alone: `explain` prints `<file>: <reason>` and `sync` prints `mordecai sync: <file>: <reason>`. A file the system could not read keeps `Cannot read <file>: <reason>` (`mordecai sync: Cannot read <file>: <reason>` for `sync`). All of these exit 2.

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

Pinning: `init` pins the newest `vX.Y.Z` release whose workflows accept `workflow_call`, unless you pass `--runtime-ref`. No tag up to v1.22.0 does. When none qualifies, `init` stops with `Pin a commit: mordecai init --sha <commit> --runtime PATH (no Mordecai release accepts workflow_call yet; newest: vX.Y.Z)`. `sync` prints the same line with `mordecai sync`. With `--runtime PATH` the commit in that line is the checkout's `HEAD`.

With neither `--sha` nor `--runtime`, and no pin recorded in the repository, `init` and `sync` list the releases with `git ls-remote --tags https://github.com/Cabeda/mordecai` (your own `git`, over the network) and then fetch each candidate's workflow files from `raw.githubusercontent.com` to check them. With `--runtime PATH` the tags come from that checkout, and `git ls-remote` runs only when it has no `vX.Y.Z` tag. When the lookup fails, the message is `Pin a commit: mordecai <init|sync> --sha <commit> --runtime PATH (could not look up the newest Mordecai release: git ls-remote <url> failed: <reason>)`. Until a release includes modular adoption, pass `--sha <commit> --runtime PATH`. `--runtime PATH` is a local clone of `Cabeda/mordecai` at that commit. Without `--runtime`, `init` fetches the workflow files from `raw.githubusercontent.com` to check the pin. If that fails, it exits 2 with `could not verify ...; pass --runtime PATH, or --no-verify-pin to skip`. `--no-verify-pin` skips the check.

An uncallable pin is refused with `<label> predates callable workflows (<files> lack a workflow_call trigger).`, followed by the next step. With `--runtime PATH`, `init` and `sync` search the tags and branches of that checkout, newest first, and print `The newest callable commit in PATH is <sha> (<tag or branch>); run again with --sha <sha>`. A commit with a release tag is named by the tag. When the checkout has no callable commit, the line is `Pin a commit that has them: git -C PATH fetch origin feat/modular-adoption, then use git -C PATH rev-parse FETCH_HEAD as --sha`. Without `--runtime` it is `Pin a commit that has them: --sha <commit> --runtime PATH`, plus `or --upgrade <tag>` when a qualifying release exists. `init --dry-run` exits 2 on an uncallable pin. Unlike the `gh` sign-in warning, it does not exit 0.

If `factory.yaml` exists, `init` never changes it. It reads the file in the current directory and on the default branch, and a dry run and a real run give the same answer. A real run and a dry run both check the file in the current directory first, before they detect the repository or ask `gh` anything, so a legacy file, or one that lacks a chosen module, is refused even with `gh` signed out and no repository known. Three outcomes are possible:

```text
factory.yaml exists; init keeps it unchanged. <module> is already enabled[; <module> is already enabled]
```

This is the usual case: the file has `version: 1` and enables every module you asked for. `init` goes on and opens a pull request with the workflow only.

```text
factory.yaml exists and does not enable <module>[, <module>]. Add this under modules, then run <mordecai sync|mordecai init> again:
  <module>: {}
```

The file has `version: 1` but lacks a module you asked for. `init` exits 2 and prints no plan. It says `mordecai sync` when `.github/workflows/mordecai.yml` already exists, and `mordecai init` when it does not.

```text
factory.yaml in the working tree is the legacy shape: init keeps it unchanged; convert it with `mordecai sync --migrate` first.
```

The file has no `version: 1`. `init` exits 1 and prints no plan. The message names where the file was found: `in the working tree`, or `on <branch>` for the default branch (`factory.yaml on main is the legacy shape: ...`). A legacy file with `modules:` and no `version: 1` is converted the same way. See [Migrate from copied workflows](../how-to/migrate-from-copied-workflows.md).

The model provider decides the secret name: `opencode/` and `opencode-go/` use `OPENCODE_API_KEY`, `openai/` uses `OPENAI_API_KEY` and `anthropic/` uses `ANTHROPIC_API_KEY`.

When the App key file cannot sign, `init` exits 2 with `Cannot read the App private key at <path>: it must be the .pem file GitHub generated for the App`, before it contacts GitHub. A `--key-file` or `--model-key-file` that does not exist, or is empty, exits 2 with `App key file not found: <path>` (`Model key file not found: <path>`, `... file is empty: <path>`) and `Run mordecai init --help for options.`, with no usage block. `init --dry-run` looks for both files too: one the command line names that is not there is listed under `Inputs still needed for a real run` as `--key-file PATH (<path> does not exist)`. With `--create-app` the key file is written by `init`, so it is not looked for. When `api.github.com` does not answer while `init` checks the App installation, it exits 1 with `Could not reach api.github.com to check the App installation: <cause>`, and changes nothing.

Exit codes: `0` success, `1` a legacy `factory.yaml` (refused before anything else is read), `api.github.com` unreachable, or another failure, `2` usage error, `gh` not signed in, a `factory.yaml` that lacks the module, a key file that is missing or cannot sign, or an uncallable pin.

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
| `pullRequestReview` | Lists open, non-draft pull requests from this repository. Asks before setting `FACTORY_PAUSED=false`. Dispatches the `pull-request-review` job for the chosen pull request and prints the run link. When the run cannot be found, it prints `https://github.com/<owner/repo>/actions/workflows/mordecai.yml`. |
| `dailyReview` | Asks before setting `FACTORY_PAUSED=false`. Dispatches the `daily-review` job with `publish=preview`. Preview writes nothing to GitHub. Without a run to link it prints `https://github.com/<owner/repo>/actions/workflows/mordecai.yml`. |
| `delivery` | Lists open issues without `ready-for-agent`. Without `--setup-run` it prints what to run first and stops. With it, activates the pilot issue (sets `FACTORY_PILOT_ISSUE` and `FACTORY_PAUSED=false`). It requires a fresh `factory-setup.yml` run. |

`--issue` belongs to `delivery`. With another module `try` exits 2 before it dispatches anything: `--issue is for delivery; pullRequestReview reviews pull requests (use --pr N)` (for `dailyReview`: `--issue is for delivery; dailyReview takes no issue`). Several eligible pull requests or issues need `--pr` or `--issue` when there is no terminal. Without `--yes` and without a terminal, `try` refuses to change `FACTORY_PAUSED`.

When the workflow is not on the default branch, or a repository variable is missing, `try` prints the command that fixes it, in full: `mordecai init --module <first module factory.yaml enables, else pullRequestReview> --repo <owner/repo> --sha <commit> --runtime PATH`. When `.github/workflows/mordecai.yml` exists in the current directory, `<commit>` is the commit it pins. Otherwise replace `<commit>`, and always `PATH`, as for `init`.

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

For a legacy `factory.yaml`, `explain` warns `warning: roles.<role>.permissions.<scope>: version 1 and conversion refuse this scope; Mordecai will still request it for this legacy file` for each scope outside the grantable list. The file keeps working, and `mordecai doctor` prints the same warning.

Exit codes: `0` success, `2` usage error (an unknown flag, module or forge, a flag without its value), no `factory.yaml` in the current directory, or a `factory.yaml` that cannot be read or is invalid.

`explain` and `sync` read `factory.yaml` from the current directory. Outside a repository with one, they stop with:

```text
No factory.yaml in <cwd>. Run `mordecai init --module pullRequestReview --sha <commit> --runtime PATH` (PATH is a local clone of Cabeda/mordecai; see docs/tutorials/review-your-first-pull-request.md#pin-a-commit) to start, or set FACTORY_CONFIG.
```

What `explain` says about each module:

- `pullRequestReview` also runs every 30 minutes on a schedule (`*/30 * * * *`). The schedule catches pull request events that GitHub did not deliver. The event triggers stay the primary path.
- A `Background` line lists each fixed-cron pass of an enabled module as `<cron>  <job> (<purpose>)`: `pull-request-review` (`catches missed events`) and every delivery job. `dailyReview` and `operations` have none: they run on their own schedule only. GitLab has none.
- `--module NAME` ends with a table of resolved values. For `dailyReview.experts` it shows the configured list and marks a name that only a custom expert defines `(custom, not run)`, because custom experts are validated and not executed. `--json` keeps the plain list.
- `dailyReview` with `publish: digest` files one issue per day labelled `factory:digest`.
- A custom expert under `experts:` is marked `(validated, not executed yet)`. Its configuration is checked, but nothing runs it. See [Add an expert](../how-to/add-an-expert.md).
- A `version: 1` file with `FACTORY_APP_SLUG` unset reads `not set (set FACTORY_APP_SLUG: gh variable set FACTORY_APP_SLUG --body <slug>; mordecai init sets it on a new install; until then mordecai-factory[bot])`. With it set, the identity is `<slug>[bot]`. On GitLab, and for a legacy file with no login, it reads `not set yet (mordecai init configures it; until then ...)`.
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

Examples:
  mordecai sync --sha <commit> --runtime PATH
  mordecai sync --check --sha <commit> --runtime PATH
  mordecai sync --migrate --from vX.Y.Z --sha <commit> --runtime PATH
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

With `--runtime PATH` the message ends with the newest callable commit that checkout has (`The newest callable commit in PATH is <sha> (<ref>); run again with --sha <sha>`) or, when it has none, with `git -C PATH fetch origin feat/modular-adoption, then use git -C PATH rev-parse FETCH_HEAD as --sha`. Without `--runtime` it adds `or --upgrade <tag>` only when a qualifying release exists. Until a release includes modular adoption, pin a commit with `--sha` and `--runtime`. `--ci-workflow` and `--release-workflow` are remembered in the file's `# options:` line.

A `--upgrade TAG --sha SHA` pair with `--runtime` fails when `TAG` does not point at `SHA`: `tag TAG points at <real>, not <sha>; drop --sha or pass the matching commit`. A tag missing from `--runtime PATH` fails without network access: `tag TAG not found in --runtime PATH; fetch tags there or pass --sha`.

With `--upgrade` or `--sha`, `sync` refuses to move the pin to an older release unless you pass `--allow-downgrade`. The message names the target as `--sha <sha> (<tag>|untagged)` or `vX.Y.Z (<sha>)` and ends with `is older than the current pin <sha> (<tag>); pass --allow-downgrade to move back`.

`sync` refuses to drop a module that the generated workflow still runs unless you pass `--yes`. This applies to write mode, `--dry-run` and `--check`. The message is `warning: <module> is enabled in .github/workflows/mordecai.yml but not in factory.yaml; this sync removes it`.

For `--migrate`, `--from` takes a tag or a full commit SHA. A SHA skips the tag lookup, but the commit is still fetched from GitHub unless `--runtime PATH` points at a local checkout. Use `--runtime` for offline use. `--sha` with `--migrate` sets the pin. It does not change `--from`. Plain `mordecai sync` refuses while a copied `factory-*.yml` workflow of an enabled module exists, because it would run twice next to `mordecai.yml`. It exits 2, and its message starts `Found copied Mordecai workflows (`, lists only those copies, names only the modules they duplicate (`would run pullRequestReview twice`) and tells you to run `mordecai sync --migrate` to replace the copies that are identical to the pin. A plain sync has no `--from`, so it cannot know where a copy came from. When `--runtime PATH` has the commit the file or `--sha` pins and a copy differs from it, the message says `<file> differs from the pinned commit <sha>; if it came from a release, run mordecai sync --migrate --from TAG. If you changed it, move your change into factory.yaml, then delete the copy (git rm .github/workflows/<file>), or disable the module.` It never calls such a copy a modified copy: only `--migrate --from` compares against a ref you named. Without a source to compare, a copy is not said to differ. `--force` overrides it. `--dry-run` prints that message as a warning and continues. `--check` prints the warning and exits 1 while such copies exist, even when `mordecai.yml` is current (it then adds `<path> is current, but the copied workflows above still run next to it.`); with `--force` the copies are ignored and only drift fails it. A copy of a module that is not enabled is not a duplicate: it keeps running on its own triggers, so `sync` writes and prints `note: <files> still run on their own triggers (module <module> is not enabled)`. See [Migrate from copied workflows](../how-to/migrate-from-copied-workflows.md) for the plan's rules.

A `--check` that finds drift prints `<path> is out of date. Run `mordecai sync --sha <pin> [--runtime PATH]` and commit the result.` with the pin the check used and the `--runtime` it was given, so the fix recreates the same file.

A `--migrate` plan that has a blocked entry exits 2 after printing the plan, with or without `--apply`, and changes nothing. Blocked means: the legacy `factory.yaml` says something version 1 cannot (the plan names each key path); the converted file would behave differently (the plan lists each difference); or a `modules:` block next to legacy keys disagrees with them (`remove the modules: block you added, or make it match the legacy keys`). Two checks use your environment, not the file. Version 1 takes the bot login from `FACTORY_APP_SLUG`, and the plan refuses in four cases. The file defines roles but declares no login: `identities.<id>.login is not declared; version 1 takes the login from FACTORY_APP_SLUG. Set FACTORY_APP_SLUG to your App slug and run again`. The declared login is the example placeholder: `identities.<id>.login is the example placeholder your-app[bot]; replace it with your App's login first`. `FACTORY_APP_SLUG` is not set and differs from the declared login: `identities.<id>.login is <login>; version 1 takes the login from FACTORY_APP_SLUG. Run again with FACTORY_APP_SLUG=<slug> (and set the repository variable: gh variable set FACTORY_APP_SLUG --body <slug>)`. `FACTORY_APP_SLUG` is set to another value: the same text, starting `FACTORY_APP_SLUG=<value> does not match identities.<id>.login <login>.`. And a legacy file that omits a key version 1 fills with the release default (the model chain, a limit) differs by that default until you pass `--accept-defaults`, which lists those defaults in the plan instead. A legacy `autonomy.promoteIssues`, `autonomy.mergeTwoWayDoors` or `autonomy.resolveConflicts` that is not literally `true` or `false` (`"yes"`, `1`, an empty value) blocks the plan with `autonomy.<key>: expected true or false`; the conversion compares `mergeTwoWayDoors` and `resolveConflicts` the way the runners read them, by truthiness. A role the legacy file grants but no module enables (a merger without `twoWayDoors`) is kept as an explicit `overrides.roles.<role>.permissions` grant, never dropped, because workflows gate on the role. When only kept copies remain, the plan says `Nothing to delete; <n> kept copies still run alongside mordecai.yml`.

On GitLab, `sync` supports `pullRequestReview` and `dailyReview`. It refuses `delivery` and `operations`. Pipeline schedules are not YAML, so it prints the `glab` commands that create them and never runs them. `--apply` exists only with `--migrate`. `--migrate` is GitHub only (`--migrate only applies to GitHub workflows`, and `--upgrade cannot be combined with --migrate`: each prints one line and `Run mordecai sync --help for options.`, no usage block).

`--migrate --apply` prints only what it did (`updated`, `wrote`, `converted`, `deleted` lines), then the notes and the `git status` hint. It does not repeat the plan or its header lines (`Caller pins ...`, `Copies compared against ...`, `Applying this also upgrades ...`). After the actions come the conversion notes, a `Note: this also upgraded the pin from <from> to <pin>.` line when the compared ref and the pin differ, the kept copies, and for each kept copy of an enabled module `warning: <path> would run <module> twice next to mordecai.yml. Choose one: move the copy's change into factory.yaml and delete the copy (git rm .github/workflows/<file>), or disable the module.` The plan prints the same warning under `Kept, needs your decision:`, also when only kept copies remain, so you see it before you apply. A plan that is blocked, or has nothing to do, still prints in full.

Exit codes: `0` success, `1` drift under `--check`, or copied workflows of an enabled module present under `--check` (also when `mordecai.yml` is current), `2` usage or generation error, including a refused plain `sync` while copies of an enabled module exist, an uncallable or unverifiable pin, a `--migrate` plan with a blocked entry, no `factory.yaml` in the current directory, and a `factory.yaml` that cannot be loaded (an unknown tool, a forbidden `tokenFrom`, a duplicate key, `modules:` without a `version: 1` line).

## `mordecai doctor`

```text
Usage: mordecai doctor [--repo OWNER/REPO]

Check a repository's enrollment: environments, secrets, variables, App installation and rules.
Changes nothing. Exits non-zero and lists the problems when something is missing.
Without --repo it checks the repository `gh repo view` reports (else the github.com origin remote), as init and try do.
```

Checks what the enabled modules need: the App installation permissions, both environments (default branch only), secrets by name, variables, the generated workflow (an offline `sync --check`) and, for delivery, the labels, Gate 1 and the default branch rules. It prints each problem as an instruction and starts nothing. When the default branch has no `factory.yaml` (the adoption pull request is not merged), `doctor` says `factory.yaml is not on <branch>. Merge the adoption pull request (<url>, when one is open) or run mordecai init --module <m> --repo <owner/repo> --sha <commit> --runtime PATH` and exits 1. `--help` prints doctor's usage. A `bootstrap.sh` install fails with migration steps.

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
