# Migrate from copied workflows

Older installs copied `factory-*.yml` workflows into `.github/workflows/`. `mordecai sync --migrate` replaces the identical copies with one generated `mordecai.yml` that calls the same workflows at a pinned commit. Your existing `factory.yaml`, legacy or v1, keeps working during the move.

While copies that duplicate an enabled module exist, plain `mordecai sync` refuses to run. It exits 2, and its message starts `Found copied Mordecai workflows (` and names `--migrate`. `--force` overrides that refusal. For copies identical to the pin, use `--migrate` instead. Without `--from`, a copy that differs from the pinned commit `<sha>` reads `differs from the pinned commit <sha>; if it came from a release, run mordecai sync --migrate --from TAG`. With a known `--from`, a modified copy gets the `git rm` or disable instruction described below. `--dry-run` prints the same message as a warning and continues. `--check` exits 1 while copies of an enabled module's workflow exist, even when `mordecai.yml` is current. It also exits 1 when `mordecai.yml` is missing or differs. Copies of disabled modules do not block `sync`. They keep running on their own triggers, and the plan notes them.

A repository pinned to a release that predates `workflow_call` cannot move to `mordecai.yml`. Keep the copies, and do not run `--migrate` until you upgrade. `--migrate` refuses the same way that `sync` does, with the `predates callable workflows` message from [Upgrade Mordecai](upgrade-mordecai.md).

Nothing is committed for you.

## 1. Plan

No release has callable workflows yet, so pin a commit. Run from your repository root:

```sh
mordecai sync --migrate --from v1.5.0 --sha <commit> --runtime PATH
```

`--from` is optional. It takes the Mordecai tag or the full commit SHA that your copies came from. When you pass a SHA, the header shows it as `<sha> (<tag>)`, with the tag that points at it. `--runtime PATH` is a local clone of `Cabeda/mordecai` at the pinned commit. To get `<commit>` and `PATH`, see [Pin a commit](../tutorials/review-your-first-pull-request.md#pin-a-commit).

The plan compares each copy with one ref. The ref is chosen in this order:

1. `--from`, if you give it.
2. The `--sha` or `--upgrade` pin, if you give one.
3. The pin in an existing `mordecai.yml`.
4. The default pin that `sync` would choose.

A copy compared against the wrong ref shows as locally modified, even when you did not change it. Check the header line before you read the outcomes. `--from` does not set the pin. The generated caller pins the commit or release you choose with `--sha` or `--upgrade`.

Without `--from`, the header says which ref the copies were compared against:

```text
Copies compared against <sha> (<tag>); pass --from to name the release they came from
```

With `--from`, the header names both refs:

```text
Caller pins <sha> (<tag>); copies were taken from <from>
```

`(untagged)` in place of `<tag>` means no release tag points at the pinned commit. It is expected until a release includes modular adoption. An untagged commit works.

When the two refs differ, the plan also prints `Applying this also upgrades from <from> to <pin>.` The `<pin>` is the tag, or the first 12 characters of the SHA when the pin is untagged. Applying the plan then moves your repository to the pinned commit. Read the release notes between the two before you apply.

Pass `--sha` with a full 40-character SHA to skip the tag lookup. The commit is still fetched from GitHub unless `--runtime PATH` points at a local checkout, so add `--runtime` for offline use. `--sha` sets the pin. It does not change `--from`.

The plan prints one line per file. This example is illustrative, with placeholders where the real values go:

```text
Migration plan (nothing is committed):
Caller pins <sha> (<tag>); copies were taken from v1.5.0
Applying this also upgrades from v1.5.0 to <tag>.

  add       .github/workflows/mordecai.yml
  delete    .github/workflows/factory-reviewer.yml  (identical to the --from ref; replaced by the pull-request-review job in mordecai.yml)

Kept, needs your decision:
  keep      .github/workflows/factory-janitor.yml  (locally modified (+12 -3 lines against the --from ref))
```

The first line is the generated caller. `add` means `.github/workflows/mordecai.yml` does not exist yet. After you apply the plan, the file exists and matches, so the plan no longer lists it.

Each copy gets one of these outcomes. The reason text in brackets is printed exactly as shown. In each reason, `the --from ref` is `the compared ref` when you pass no `--from`.

- **Identical, module enabled: delete.** The copy is byte-identical to the file at `--from`, and the module that owns it is enabled. The reason names the real job key in `mordecai.yml`, for example `replaced by the pull-request-review job in mordecai.yml`. Each delivery workflow is replaced by its own `delivery-*` job.
- **Identical, owning module disabled: keep.** The copy keeps running on its own triggers, and the plan notes that.
- **Identical, no module replaces it: keep.** This covers `factory-setup.yml`, which `mordecai setup` dispatches, and `factory-fix.yml`, which no module owns. The reason is `no module replaces this workflow`.
- **Modified: keep.** Only you know whether the change should survive. The generated caller runs the upstream workflow, so a kept copy and the caller can both run. Either move your change into configuration, or keep the copy and disable its module. The reason is `locally modified (+N -M lines against the --from ref)`.

  `--migrate` never removes a modified copy. Plain `mordecai sync` says `<file> is a modified copy of the <module> workflow; move your change into factory.yaml, then delete the copy (git rm .github/workflows/<file>), or disable the module`. To finish the move by hand: put your change in `factory.yaml`, run `git rm .github/workflows/<file>`, and commit the result. Or disable the module instead.
- **Not present at the ref: keep.** The file does not exist at `--from`, so the plan cannot compare it. The reason is `not present in Mordecai at the --from ref`.

Kept copies are listed under `Kept, needs your decision:`. Deleted copies are listed as `delete`. The plan also shows `warning: <file> would run <module> twice next to mordecai.yml.` for each kept copy of an enabled module. If there are no copies, the plan says `No copied factory-*.yml workflows found.`

A re-run after `--apply` prints `Nothing to migrate.` when no copies remain. When kept copies remain, it prints `Nothing to delete; <n> kept copies still run alongside mordecai.yml` instead.

## 2. Apply

```sh
mordecai sync --migrate --from v1.5.0 --sha <commit> --runtime PATH --apply
```

`--apply` writes `.github/workflows/mordecai.yml` and deletes the identical copies in your working tree. It does not touch kept copies. Its output is only the action lines, the notes and a `git status` hint. The notes include `Note: this also upgraded the pin from <from> to <pin>.` when the `--from` and pin refs differ. For each kept copy of an enabled module, a warning says it `would run <module> twice next to mordecai.yml`. Choose one: move the copy's change into `factory.yaml` and delete the copy, or disable the module. If you convert `factory.yaml`, also run `gh variable set FACTORY_APP_SLUG --body <slug>` (see [Convert factory.yaml](#convert-factoryyaml-to-version-1)). Review `git status`, then commit both in one pull request.

## 3. Check

```sh
mordecai sync --check --sha <commit> --runtime PATH
mordecai explain
mordecai doctor --repo OWNER/REPO
```

`sync --check` confirms that the generated file matches `factory.yaml` and the pin you pass. It exits 1 while copies of an enabled module's workflow exist, even when `mordecai.yml` is current. `explain` shows what runs. `doctor` verifies the repository settings.

## Convert factory.yaml to version 1

A legacy `factory.yaml` is converted in the same plan. Run the plan with the pin:

```sh
mordecai sync --migrate --sha <commit> --runtime PATH
```

The plan prints `convert   factory.yaml (legacy → version 1)` and then the converted file. `--apply` writes it. The conversion maps these keys:

| Legacy key | Version 1 key |
|---|---|
| `roles` | `modules` (`pullRequestReview`, `delivery`) |
| `experts` | `modules` (`dailyReview`) |
| `operations` | `modules` (`operations`) |
| `autonomy` | `delivery.intake`, `delivery.merge`, `delivery.conflicts` |
| `limits` | `delivery.limits` |
| `workspace.generatedPaths` | `delivery` |
| `delivery.requiredChecks` | `delivery` |
| `owner` | `owner` (kept) |
| `identity` | dropped. The login comes from `FACTORY_APP_SLUG`. Conversion refuses until it is set; see below. |
| `runtime`, role permissions that differ from release defaults | `overrides` |

Latent grants are role permissions that no enabled module needs. For example, `merger` may hold a write permission for manual merges while no delivery module is enabled. The conversion keeps each one as an explicit `overrides.roles.<role>.permissions` entry, so behaviour does not change. An override can grant a role up to its release profile even when its module is off, and never more.

If the legacy file declares a bot login (`identities.<id>.login`), conversion compares that login with `FACTORY_APP_SLUG`. Version 1 takes the login from `FACTORY_APP_SLUG` only, so set it in the environment and as a repository variable, then run the plan again:

```sh
FACTORY_APP_SLUG=<slug> mordecai sync --migrate --sha <commit> --runtime PATH
gh variable set FACTORY_APP_SLUG --body <slug>
```

The plan refuses the conversion in these cases:

- The legacy file declares no login: `identities.master.login is not declared; ...`
- The login is the example placeholder: `identities.master.login is the example placeholder your-app[bot]; replace it with your App's login first`. Setting `FACTORY_APP_SLUG` to another value does not clear this refusal. Edit the login line first.
- `FACTORY_APP_SLUG` is unset and the file declares a login: `identities.master.login is convocados-master[bot]; version 1 takes the login from FACTORY_APP_SLUG. Run again with FACTORY_APP_SLUG=convocados-master (and set the repository variable: gh variable set FACTORY_APP_SLUG --body convocados-master)`
- `FACTORY_APP_SLUG` differs from the declared login: `FACTORY_APP_SLUG=<value> does not match identities.<id>.login <login>.`

The conversion then checks that the converted file behaves the same as the legacy one. It compares which roles are enabled, each role's bot login, the model chain, `promoteIssues`, and the other legacy settings: roles, autonomy, limits, experts, workspace, operations, owner, required checks and runtime.

Runtime settings the legacy file omits take the release defaults. These are `runtime.opencode`, `runtime.browser`, `runtime.compaction` and `runtime.modelChain`. Each one that is omitted needs `--accept-defaults`, passed to `sync --migrate`. A missing `experts.orchestratorPrompt` is also a default. The plan accepts it with `--accept-defaults`. A legacy value that differs from version 1 is always a difference. No flag accepts it. A plan with any difference is blocked. It prints a line such as:

```text
blocked   factory.yaml (legacy → version 1; differs: <keys>)
```

The line ends `; pass --accept-defaults` when every difference is a release default.

`--apply` refuses to write, and the plan exits 2.

The plan also prints conversion notes. There is one note for each kept latent grant, and one for each legacy value that differs from a release default, such as `dailyReview.publish: issue` for a legacy file with `experts.lenses`. Each note is a decision you can change in `factory.yaml`.

Some legacy settings cannot be converted at all. The plan refuses them with these reasons, and `--accept-defaults` does not change that:

- a lens that is not built in
- a non-default `orchestratorPrompt`
- a feedback key
- a non-boolean autonomy flag, for example `autonomy.mergeTwoWayDoors: "yes"`: `autonomy.<key>: expected true or false`
- an identity on a role. The plan prints the role and the identity, for example `roles.orchestrator.identity: version 1 has one bot login for every role (FACTORY_APP_SLUG); orchestrator uses the identity "other"`.
- more than one identity in the file
- an identity other than `master`. The plan prints `identity <name>: version 1 has one GitHub App identity (master); convert by hand or keep the legacy file`.
- a permission above the release profile

Comments are not carried over. Git history keeps them.

A legacy file with a stray `modules:` block is converted when the block agrees with the legacy settings. It is refused when the block conflicts with them. Remove the conflicting block, or correct it, and run the plan again.

## Notes

- `--migrate` works on GitHub only. It cannot be combined with `--check` or `--upgrade`.
- A `factory.yaml` with a `modules:` key and no `version: 1` is handled by `--migrate`, in one of two ways:
  - If `modules:` is the only key, the plan says `factory.yaml has modules: without version: 1; the conversion adds version: 1`. `--apply` adds `version: 1` to the config file in use.
  - If the file also has legacy keys, it is converted as described in [Convert factory.yaml to version 1](#convert-factoryyaml-to-version-1).
- Pass `--ci-workflow NAME` and `--release-workflow NAME` if your CI and release workflows are not called `CI` and `Release`. The delivery heartbeat and the operations module follow those workflows.
- The reusable workflows are one-way doors in Mordecai itself (`.github/` is in [one-way paths](../reference/one-way-paths.md)). In your repository, changing `mordecai.yml` is also a workflow change. Review it like one.
- A repository set up with `scripts/bootstrap.sh` keeps repository-level secrets and a `Factory` ruleset. `mordecai doctor` rejects that layout and prints the steps to move to `mordecai init`. Run `mordecai init` before you delete the repository-level secrets.
- Converting `factory.yaml` to `version: 1` happens in the same plan. The v1 file does not carry an identity. The bot login comes from the `FACTORY_APP_SLUG` repository variable, which `init` and `enroll` set. Until it is set, `mordecai explain` prints the identity as `not set (set FACTORY_APP_SLUG: gh variable set FACTORY_APP_SLUG --body <slug>; mordecai init sets it on a new install; until then mordecai-factory[bot])`. `not set yet` is only for GitLab and legacy files. For a version 1 file without `FACTORY_APP_SLUG`, run `gh variable set FACTORY_APP_SLUG --body <slug>` to set it.
- [`examples/v1/convocados.factory.yaml`](../../examples/v1/convocados.factory.yaml) matches the legacy Convocados policy only when `FACTORY_APP_SLUG=convocados-master` is set. See [factory.yaml reference](../reference/factory-yaml.md#legacy-shape).
- [`examples/convocados.factory.yaml`](../../examples/convocados.factory.yaml) is the current legacy example on `main`. It is not a release policy. Compare it with your own `factory.yaml` rather than copying it.
