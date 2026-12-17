# Migrate from copied workflows

Older installs copied twelve `factory-*.yml` workflows into `.github/workflows/`. `mordecai sync --migrate` replaces the copies with one generated `mordecai.yml` that calls the same workflows at a pinned release. Your existing `factory.yaml`, legacy or v1, keeps working during the move.

Nothing is committed for you.

## 1. Plan

Run from your repository root:

```sh
mordecai sync --migrate --from v1.5.0
```

`--from` is the Mordecai tag or commit your copies came from. Without it, `sync` uses the pin of an existing `mordecai.yml`, or this package's release. The plan compares each copy with that ref, so a wrong `--from` makes every copy look modified.

Add `--runtime PATH` to read the files from a local Mordecai checkout instead of fetching one commit from GitHub.

The plan prints one line per file:

```text
Migration plan (nothing is committed):

  add       .github/workflows/mordecai.yml
  delete    .github/workflows/factory-reviewer.yml  (identical to the pinned ref; replaced by the pullRequestReview job in mordecai.yml)

Kept, needs your decision:
  keep      .github/workflows/factory-janitor.yml  (locally modified (+12 -3 lines against the pinned ref))
```

The rules:

- A copy that is byte-identical to the file at `--from` carries no local decision. The plan deletes it when the module that owns it is enabled in `factory.yaml`.
- A copy you modified is kept and listed with its diffstat. Only you know whether the change should survive. The generated caller runs the upstream workflow, so a kept copy and the caller can both run. Decide for each one: move your change into configuration, or keep the copy and disable its module.
- A copy of an identical file whose module is disabled is kept, because deleting it would stop something.
- A copy that does not exist at the ref is kept as `unknown`.

## 2. Apply

```sh
mordecai sync --migrate --from v1.5.0 --apply
```

`--apply` writes `.github/workflows/mordecai.yml` and deletes the identical copies in your working tree. Review `git status`, then commit both in one pull request.

## 3. Check

```sh
mordecai sync --check
mordecai explain
mordecai doctor --repo OWNER/REPO
```

`sync --check` confirms that the generated file matches `factory.yaml`. `explain` shows what runs. `doctor` verifies the repository settings.

## Notes

- `--migrate` works on GitHub only. It cannot be combined with `--check` or `--upgrade`.
- Pass `--ci-workflow NAME` and `--release-workflow NAME` if your CI and release workflows are not called `CI` and `Release`. The delivery heartbeat and the operations module follow those workflows.
- The reusable workflows are one-way doors in Mordecai itself (`.github/` is in [one-way paths](../reference/one-way-paths.md)). In your repository, changing `mordecai.yml` is also a workflow change. Review it like one.
- A repository set up with `scripts/bootstrap.sh` keeps repository-level secrets and a `Factory` ruleset. `mordecai doctor` rejects that layout and prints the steps to move to `mordecai init`. Run `mordecai init` before you delete the repository-level secrets.
- To keep the legacy `factory.yaml` shape or move to `version: 1` is a separate choice. See [factory.yaml reference](../reference/factory-yaml.md#legacy-shape).
