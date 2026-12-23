# Upgrade Mordecai

A repository installed with `mordecai init` pins a Mordecai commit in `.github/workflows/mordecai.yml`. Each job calls a reusable workflow at a full commit SHA, with the tag as a comment when a tag points at it:

```yaml
uses: OWNER/mordecai/.github/workflows/factory-reviewer.yml@<40-hex sha> # vX.Y.Z
```

The generated caller calls the workflows with `workflow_call`. The pin must be a release or commit whose workflows accept that trigger. No tag up to v1.22.0 does.

## Which pin to use

Install the CLI tarball attached to the numbered GitHub Release, for example `npm install --global ./mordecai-2.0.0.tgz`. The release workflow checks that the package version matches the tag. A released CLI defaults to its own release. Use the CLI from the target release when upgrading your workflow pin.

From an untagged source checkout, `init` and `sync` can pick the newest `vX.Y.Z` release whose workflows accept `workflow_call`. If no release qualifies, they stop with:

```text
Pin a commit: mordecai sync --sha <commit> --runtime PATH (<reason>)
```

The command name is the one you ran, `init` or `sync`. `<reason>` says why no release was chosen. For example, no release accepts `workflow_call` yet (newest: vX.Y.Z).

Until a release includes modular adoption, pin a commit. Every journey does this. To get `<commit>` and `PATH`, see [Pin a commit](../tutorials/review-your-first-pull-request.md#pin-a-commit):

```sh
mordecai sync --sha <40-hex sha> --runtime PATH
```

`PATH` is a local clone of `OWNER/mordecai` at that commit. `--runtime PATH` lets `init` and `sync` check the pin with no network access. An uppercase SHA is accepted. If the pin is not in that checkout, the command fails with `commit <sha> is not in --runtime PATH; fetch it there or pass a commit it has`, and it does not use the network. Fetch the commit into `PATH`, or pass a commit it has.

Without `--runtime`, `init` and `sync` fetch the workflow files from `raw.githubusercontent.com` to check the pin. If that fails they exit 2:

```text
could not verify ...; pass --runtime PATH, or --no-verify-pin to skip
```

On success they print `verified <label> accepts workflow_call (raw.githubusercontent.com)`. `--no-verify-pin` skips the check. Use it only when you have checked the commit another way.

A pin that cannot be called is refused, with a message in this form:

```text
<label> predates callable workflows (<files> lack a workflow_call trigger). Pin a commit that has them: --sha <commit> --runtime PATH
```

The message adds `or --upgrade <tag>` only when a qualifying release exists. `sync --check` also fails on an uncallable pin. `init --dry-run` exits 2 on one.

## Upgrade

Read the diff first. `--dry-run` prints it and writes nothing:

```sh
mordecai sync --dry-run --upgrade vX.Y.Z
```

Then write it:

```sh
mordecai sync --upgrade vX.Y.Z
```

Write mode prints one summary line, such as `updated .github/workflows/mordecai.yml (+A -D lines)`. `sync` resolves the tag to a commit SHA with `git ls-remote`. Commit the change in a pull request, as for any workflow change.

To pin the commit yourself, pass `--sha` with a full 40-character SHA:

```sh
mordecai sync --upgrade vX.Y.Z --sha <40-hex sha> --runtime PATH
```

With `--runtime`, the tag must point at that SHA. If it does not, `sync` stops:

```text
tag TAG points at <real>, not <sha>; drop --sha or pass the matching commit
```

With `--runtime`, a tag that is missing from the checkout stops `sync` too, without any network access:

```text
tag TAG not found in --runtime PATH; fetch tags there or pass --sha
```

Fetch the tags in that checkout, or pass `--sha` for the commit.

## Downgrade

`sync` refuses to move the pin to an older release. It stops with:

```text
--sha <sha> (<tag>|untagged) is older than the current pin <sha> (<tag>); pass --allow-downgrade to move back
```

`--upgrade` prints the same message in the same shape.

Pass `--allow-downgrade` with `--upgrade` or `--sha` only when you mean to roll back:

```sh
mordecai sync --upgrade vX.Y.Z --allow-downgrade
```

## Modules that were removed

`sync` refuses to drop a module that the generated workflow still runs, unless you pass `--yes`. The check applies to write mode, `--dry-run` and `--check`. Without `--yes`, `--dry-run` and `--check` print the warning and the diff, then exit 2. Other drift under `--check` exits 1:

```text
warning: <module> is enabled in .github/workflows/mordecai.yml but not in factory.yaml; this sync removes it
```

Pass `--yes` only when you have removed the module on purpose.

## Update the runtime variable

The reusable workflows also read `FACTORY_RUNTIME_SHA` for jobs that do not run from the generated caller (for example `factory-setup.yml`). After you merge the upgrade, set it to the same SHA:

```sh
gh variable set FACTORY_RUNTIME_SHA --body <40-hex sha> --repo OWNER/REPO
```

Run `mordecai setup` again if you use delivery. Activation requires a setup run that is newer than the last runtime or credential change.

## Check for drift

```sh
mordecai sync --check
```

Without a pin argument, `sync --check` checks that the file matches `factory.yaml` and its own pin. It also checks that the pinned workflow files accept `workflow_call`. It fetches them from `raw.githubusercontent.com` unless you pass `--runtime PATH` (local checkout) or `--no-verify-pin`. In CI, pass the pin you expect:

```sh
mordecai sync --check --sha <commit> --runtime PATH
```

`sync` accepts `--runtime-ref TAG` as another name for `--upgrade TAG`.

It exits 1 and prints the diff when the file pins something else, or when the generated file differs from what `factory.yaml` and the pin would produce. It also fails on an uncallable pin. Run it in your CI to catch hand edits.

## Read the changes first

An upgrade can change what a module does. Before you merge it:

1. Read the release notes for the tag.
2. Run `mordecai sync --dry-run --upgrade vX.Y.Z` and read the diff.
3. Run `mordecai explain` with the new release checked out, and compare it with the previous output. Release defaults can change what `{}` means. `explain` prints `Pinned: <sha> (<tag>|untagged)` from `mordecai.yml`. Its header's `CLI` line shows the checkout you run it from, so check that it is the release you expect.
4. Run `mordecai doctor --repo OWNER/REPO`. A release can raise the App permissions a module needs.

If the upgrade goes wrong, revert the pull request. The pin returns to the previous SHA.
