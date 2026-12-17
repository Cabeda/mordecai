# Migrate from copied workflows

Older installs copied `factory-*.yml` workflows into `.github/workflows/`. `mordecai sync --migrate` replaces the identical copies with one generated `mordecai.yml` that calls the same workflows at a pinned release. Your existing `factory.yaml`, legacy or v1, keeps working during the move.

While copies exist, plain `mordecai sync` refuses to run. It exits 2, and its message starts `Found copied Mordecai workflows (` and names `--migrate`. `--force` overrides that refusal. Use `--migrate` instead. `--dry-run` prints the same message as a warning and continues. `--check` prints the warning and exits 1, because `mordecai.yml` is missing or differs.

Nothing is committed for you.

## 1. Plan

Run from your repository root:

```sh
mordecai sync --migrate --from v1.5.0
```

`--from` takes the Mordecai tag or the full commit SHA that your copies came from. The plan compares each copy with that ref. A wrong or missing `--from` marks as locally modified only the files that changed between the two releases. `--from` does not set the pin. The generated caller pins this CLI's release, or the release you choose with `--upgrade TAG` or `--sha`.

Without `--from`, the plan compares against the pin of an existing `mordecai.yml`, or against the newest release when there is none. The header then says so:

```text
Copies compared against <sha> (<tag>); pass --from to name the release they came from
```

With `--from`, the header names both refs:

```text
Caller pins <sha> (<tag>); copies were taken from <from>
```

When the two releases differ, the plan also prints `Applying this also upgrades from <from-tag> to <tag>.` Applying the plan then moves your repository to the newer release. Read the release notes between the two before you apply. If you want to stay on the old release, pin it explicitly with the commit of the old tag and a local checkout:

```sh
mordecai sync --migrate --from v1.5.0 --sha <commit of v1.5.0> --runtime ~/src/mordecai
```

Pass the commit instead of a tag to skip the tag lookup:

```sh
mordecai sync --migrate --sha 0123456789abcdef0123456789abcdef01234567
```

`--sha` sets the pin. It does not make the run offline. The commit is still fetched from GitHub. For offline use, pass `--runtime PATH` with a local Mordecai checkout at that commit:

```sh
mordecai sync --migrate --from v1.5.0 --runtime ~/src/mordecai
```

The plan prints one line per file. This example uses a full 40-character SHA:

```text
Migration plan (nothing is committed):
Caller pins 0123456789abcdef0123456789abcdef01234567 (v1.6.0); copies were taken from v1.5.0
Applying this also upgrades from v1.5.0 to v1.6.0.

  add       .github/workflows/mordecai.yml
  delete    .github/workflows/factory-reviewer.yml  (identical to the --from ref; replaced by the pullRequestReview job in mordecai.yml)

Kept, needs your decision:
  keep      .github/workflows/factory-janitor.yml  (locally modified (+12 -3 lines against the --from ref))
```

The first line is the generated caller. `add` means `.github/workflows/mordecai.yml` does not exist yet. After you apply the plan and run it again, the file exists and matches, so the line reads `unchanged  .github/workflows/mordecai.yml`. Nothing is written for it.

Each copy gets one of these outcomes. The reason text in brackets is printed exactly as shown. In each reason, `the --from ref` is `the compared ref` when you pass no `--from`.

- **Identical, module enabled: delete.** The copy is byte-identical to the file at `--from`, and the module that owns it is enabled. The reason is `replaced by the <module> job in mordecai.yml`.
- **Identical, owning module disabled: keep.** Deleting it would stop that module. The reason is `module <module> is disabled in factory.yaml; deleting this copy would stop it`.
- **Identical, no module replaces it: keep.** This covers `factory-setup.yml`, which `mordecai setup` dispatches, and `factory-fix.yml`, which no module owns. The reason is `no module replaces this workflow`.
- **Modified: keep.** Only you know whether the change should survive. The generated caller runs the upstream workflow, so a kept copy and the caller can both run. Either move your change into configuration, or keep the copy and disable its module. The reason is `locally modified (+N -M lines against the --from ref)`.
- **Not present at the ref: keep.** The file does not exist at `--from`, so the plan cannot compare it. The reason is `not present in Mordecai at the --from ref`.

Kept copies are listed under `Kept, needs your decision:`. Deleted copies are listed as `delete`. If there are no copies, the plan says `No copied factory-*.yml workflows found.`

## 2. Apply

```sh
mordecai sync --migrate --from v1.5.0 --apply
```

`--apply` writes `.github/workflows/mordecai.yml` and deletes the identical copies in your working tree. It does not touch kept copies. Review `git status`, then commit both in one pull request.

## 3. Check

```sh
mordecai sync --check
mordecai explain
mordecai doctor --repo OWNER/REPO
```

`sync --check` confirms that the generated file matches `factory.yaml`. `explain` shows what runs. `doctor` verifies the repository settings.

## Notes

- `--migrate` works on GitHub only. It cannot be combined with `--check` or `--upgrade`.
- `sync --migrate` also works on a legacy file that has a stray `modules:` key, which is a key without `version: 1`. The plan says `factory.yaml has modules: without version: 1; the conversion adds version: 1`, and the conversion adds the key.
- Pass `--ci-workflow NAME` and `--release-workflow NAME` if your CI and release workflows are not called `CI` and `Release`. The delivery heartbeat and the operations module follow those workflows.
- The reusable workflows are one-way doors in Mordecai itself (`.github/` is in [one-way paths](../reference/one-way-paths.md)). In your repository, changing `mordecai.yml` is also a workflow change. Review it like one.
- A repository set up with `scripts/bootstrap.sh` keeps repository-level secrets and a `Factory` ruleset. `mordecai doctor` rejects that layout and prints the steps to move to `mordecai init`. Run `mordecai init` before you delete the repository-level secrets.
- Moving to `version: 1` is a separate choice from migrating the workflows. The v1 file does not carry an identity. The bot login comes from the `FACTORY_APP_SLUG` repository variable, which `init` and `enroll` set. Until it is set, `mordecai explain` prints the identity as `not set yet (mordecai init configures it; until then mordecai-factory[bot])`. [`examples/v1/convocados.factory.yaml`](../../examples/v1/convocados.factory.yaml) matches the legacy Convocados policy only when `FACTORY_APP_SLUG=convocados-master` is set. See [factory.yaml reference](../reference/factory-yaml.md#legacy-shape).
- [`examples/convocados.factory.yaml`](../../examples/convocados.factory.yaml) is the current legacy example on `main`. It is not the v1.5.0 policy. Compare it with your own `factory.yaml` rather than copying it.
