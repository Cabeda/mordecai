# Upgrade Mordecai

A repository installed with `mordecai init` pins a Mordecai release in `.github/workflows/mordecai.yml`. Each job calls a reusable workflow at a full commit SHA, with the tag as a comment:

```yaml
uses: Cabeda/mordecai/.github/workflows/factory-reviewer.yml@<40-hex sha> # v1.6.0
```

An upgrade changes only the pin, so you review it as a small diff.

## Upgrade

```sh
mordecai sync --upgrade v1.7.0
```

`sync` resolves the tag to a commit SHA with `git ls-remote`, rewrites the generated file, prints the diff and writes it. Use `--dry-run` first to see the diff without writing. Commit the change in a pull request, as for any workflow change.

To pin a commit without network access, pass `--sha` with a full 40-character SHA:

```sh
mordecai sync --upgrade v1.7.0 --sha 0123456789abcdef0123456789abcdef01234567
```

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

It exits 1 and prints the diff when the generated file differs from what `factory.yaml` and the pin would produce. Run it in your CI to catch hand edits.

## Read the changes first

An upgrade can change what a module does. Before you merge it:

1. Read the release notes for the tag.
2. Run `mordecai explain` with the new release checked out, and compare it with the previous output. Release defaults can change what `{}` means.
3. Run `mordecai doctor --repo OWNER/REPO`. A release can raise the App permissions a module needs.

If the upgrade goes wrong, revert the pull request. The pin returns to the previous SHA.
