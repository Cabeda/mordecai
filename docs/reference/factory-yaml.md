# `factory.yaml`

`factory.yaml` at the repository root is the only Mordecai configuration you commit. It has two shapes:

- **Version 1** (the module shape). It has `version: 1`. You list the modules you want. Everything else comes from the Mordecai release you pin.
- **Legacy**. It has no `version` key. It loads exactly as before. See [Legacy shape](#legacy-shape).

Detection looks only at `version`, never at the structure, because the top-level `experts:` key means a lens list in the legacy shape and a map of custom experts in version 1. An empty `version:` or `version: "0"` is read as legacy.

Sources of truth: [`scripts/factory/modules.mjs`](../../scripts/factory/modules.mjs) (validation and normalization), [`scripts/factory/release-defaults.mjs`](../../scripts/factory/release-defaults.mjs) (defaults) and [`scripts/factory/config.mjs`](../../scripts/factory/config.mjs) (loading and precedence). Examples: [`examples/v1/`](../../examples/v1).

Check any file offline with `FACTORY_CONFIG=path/to/factory.yaml mordecai explain`. It prints the resolved result. `--json` prints the same facts as JSON. Where a value can come from more than one place, `explain` says which (for example `release default`, or the `FACTORY_*` variable that set it). With no `factory.yaml` in the directory, `explain` stops with ``No factory.yaml in <dir>. Run `mordecai init --module pullRequestReview --sha <commit> --runtime PATH` to start, or set FACTORY_CONFIG.``

## Rules

- A module is enabled when its key is present with a map as its value. Write `{}` for "this release's defaults". Remove the key to disable the module.
- A key with no value (`pullRequestReview:` and nothing after it) is an error. The message tells you to write `{}`.
- Unknown keys are errors in version 1. The message lists the allowed keys.
- A legacy key at the top level of a version 1 file (`identity`, `identities`, `roles`, `autonomy`, `limits`, `runtime`, `workspace`, `operations`) is an error that names its version 1 replacement.
- The parser is a dependency-free YAML subset. Lists of maps are not supported. Mordecai's parser accepts an unquoted cron expression, but other YAML tools read a leading `*` as an alias. Quote cron values.
- The validator reports every problem in one run. Each message starts with the key path, for example `modules.delivery.limits.attemptsPerTask: expected an integer >= 1`.

## Schema

```yaml
version: 1                  # required
owner: your-github-login    # optional; FACTORY_OWNER wins

modules:                    # a module that is absent is disabled
  pullRequestReview:
    skills: []
  dailyReview:
    schedule: "17 7 * * *"
    timezone: UTC
    experts: [ux, security, qa, tester, devops, architecture, sre, product]
    publish: digest
  delivery:
    intake: off
    merge: manual
    conflicts: manual
    checks:
      required: []
    limits:
      concurrentChanges: 1
      attemptsPerTask: 3
      issuesPerDay: 2
      riskLabels: []
    generatedPaths: []
    oneWayPaths: []
  operations:
    url: https://example.com/health   # required when operations is enabled
    apps: []
    recovery: report

experts: {}                 # custom experts; see below
tools: {}                   # MCP tools; see below
overrides: {}               # advanced; see below
```

The values shown are the release defaults. Only `operations.url` has none.

### `owner`

A GitHub login. `FACTORY_OWNER` overrides it. The owner is the account whose `/factory resume` and `/factory agree` comments count. A repository can leave `owner` out of `factory.yaml` and set the `FACTORY_OWNER` repository variable instead; Mordecai's own `factory.yaml` does.

### `modules.pullRequestReview`

| Key | Type | Default | Notes |
|---|---|---|---|
| `skills` | list of repository paths | `[]` | Accepted and validated; not yet executed. See [Add a skill](../how-to/add-a-skill.md). |

### `modules.dailyReview`

| Key | Type | Default | Notes |
|---|---|---|---|
| `schedule` | 5-field cron | `"17 7 * * *"` | Written into the generated workflow. Day-of-week and month names (`MON`, `JAN`) are accepted. Ranges must ascend. |
| `timezone` | IANA zone | `UTC` | Written as the schedule item's `timezone:` key. |
| `experts` | list, at least one | all eight built-ins | Each is a built-in name or a custom expert defined under `experts`. No duplicates. |
| `publish` | `preview`, `digest`, `issue` | `digest` | `preview` writes only the job summary. `digest` files one issue per day. `issue` files one issue per finding and the digest. |

Built-in experts: `ux`, `security`, `qa`, `tester`, `devops`, `architecture`, `sre`, `product`.

### `modules.delivery`

| Key | Type | Default | Notes |
|---|---|---|---|
| `intake` | `off`, `advise`, `handle` | `off` | `off`: a person applies the ready label. `advise`: Mordecai assesses the backlog on the record and applies the label only after the owner comments `/factory agree`. `handle`: Mordecai offers assessed-ready issues itself. |
| `merge` | `manual`, `twoWayDoors` | `manual` | `manual`: Mordecai never merges. `twoWayDoors`: it merges changes that are green, approved on the exact head, and touch no [one-way path](one-way-paths.md). Setting this is an owner decision. |
| `conflicts` | `manual`, `resolve` | `manual` | `resolve` lets the integrator repair merge conflicts under the same attempt budget. |
| `checks.required` | list of check names | `[]` | Enforced by the merge gate in addition to the built-in list. It never replaces the built-in list. |
| `limits.concurrentChanges` | integer ≥ 1 | `1` | Changes in flight at once. |
| `limits.concurrentReviews` | integer ≥ 1 | no release default; the code uses 3 | Reviews one run fans out to. |
| `limits.attemptsPerTask` | integer ≥ 1 | `3` | The repair-round budget per change. See [Round](../factory/CONTEXT.md#round). |
| `limits.issuesPerDay` | integer ≥ 0 | `2` | New issues admitted per day. |
| `limits.riskLabels` | list of labels, each at most 50 characters, no commas | `[]` | Exclusive risk lanes: at most one issue with each label in flight. |
| `generatedPaths` | list of repository paths | `[]` | Paths the workspace regenerates and ignores. |
| `oneWayPaths` | list of path globs | `[]` | Paths whose changes keep the human gate under `merge: twoWayDoors`, added to the [built-in one-way paths](one-way-paths.md). It never removes a built-in one. |

### `modules.operations`

| Key | Type | Default | Notes |
|---|---|---|---|
| `url` | `https` URL | none, required | No credentials, query string or fragment. |
| `apps` | list of names (letters, digits, `.`, `_`, `-`; at most 63 characters) | `[]` | The apps `restart-once` may restart. An app whose name ends in `-scheduler` restarts with `FLY_SCHEDULER_TOKEN`; every other app with `FLY_DEPLOY_TOKEN`. |
| `recovery` | `report`, `restart-once` | `report` | `report` never restarts. `restart-once` restarts each app once per incident. |

### `experts`

A map of custom experts. Accepted and validated; not yet executed. See [Add an expert](../how-to/add-an-expert.md).

| Key | Type | Notes |
|---|---|---|
| `<name>.instructions` | repository path ending in `.md` | Required. No `..`, leading `/`, `~`, drive letter, backslash or control character. |
| `<name>.tools` | list of tool names | Default `[]`. Each must exist under `tools`. |

Names are lowercase letters and hyphens, at least two characters.

### `tools`

A map of MCP tools. Accepted and validated; not yet executed. See [Add an MCP tool](../how-to/add-an-mcp-tool.md).

| Key | Type | Notes |
|---|---|---|
| `<name>.type` | `mcp` | Required. |
| `<name>.url` | `https` URL | Required. No credentials, query string or fragment. |
| `<name>.tokenFrom` | secret **name**, `UPPER_SNAKE_CASE` | Required. Must not start with `FACTORY_` or `GITHUB_`. |

### `overrides`

Advanced. `mordecai explain` shows what you override.

| Key | Notes |
|---|---|
| `roles.<role>.model` | A `provider/model` string. |
| `roles.<role>.permissions` | Scope to `read`, `write` or `none`. See below. |
| `limits.<key>` | Same keys and checks as `modules.delivery.limits`. Applies after the module value. |
| `legacyLogins` | List of bot logins (`name[bot]`) an earlier factory installation acted as. Their historical comments and commits still count as the factory's own. Default none. |
| `runtime.opencode`, `runtime.browser` | Pinned version such as `2.4.5`. Defaults `2.4.5` and `0.45.0`. |
| `runtime.modelChain` | Ordered list of `provider/model`. Defaults `opencode-go/muse-ember-1.1-free`, then `opencode-go/deepseek-v4.1-flash`. |
| `runtime.compaction.keepTokens`, `.buffer` | Integer ≥ 1, default `16000`. Percentage string such as `"15%"`, default `"15%"`. |

Role names: `orchestrator`, `implementer`, `repairer`, `integrator`, `reviewer`, `merger`, `janitor`, `operator`, `sweeper`.

Permission overrides follow these rules. Version 1 files and conversion apply the same rules.

- Lowering is always allowed. You can change `write` to `read`, or `none` to remove a scope.
- You can add a scope that the role's release profile does not have, on any role. The scope must be one of `contents`, `pull_requests`, `issues`, `checks`, `actions`, `discussions` or `statuses`. A repository that files upstream defect reports as discussions grants `orchestrator.discussions: write` this way.
- A role whose module is off can be granted up to its release profile. Conversion uses this for latent grants: a permission no enabled module needs stays as an explicit override, so behaviour does not change. `mordecai explain` shows such a role as `enabled by overrides (<scopes>)`.
- You cannot raise a scope that the role's release profile already has. The validator names the key.
- Any other scope is rejected with its key path. This includes `administration`, `workflows`, `secrets`, `organization_*`, `members`, `*_secrets`, `environments` and `repository_hooks`. The rule applies in version 1 files and in conversion.

Preview mode (`publish: preview`) writes nothing. That describes what Mordecai derives from the module. An explicit override grant is your decision, so `mordecai explain` shows it as `enabled by overrides (<scopes>)`.

See [Permissions](permissions.md) for what each module derives.

## Precedence

Highest first:

1. `FACTORY_*` environment variables. Repository variables reach Mordecai this way, because workflows bind `vars.FACTORY_*` into the job environment. Empty values count as unset.
2. `factory.yaml`.
3. The release defaults of the pinned Mordecai release (version 1 only).

A legacy install has no release-default layer and falls back to `factory.json` when no YAML file exists. `FACTORY_CONFIG` selects a file, or a directory, and wins over the project-root lookup.

| Variable | Overrides |
|---|---|
| `FACTORY_MODEL_CHAIN` | `overrides.runtime.modelChain` (the whole chain, comma-separated) |
| `FACTORY_MODEL` | The head of the model chain. It keeps the committed fallbacks. |
| `FACTORY_CONCURRENT_CHANGES` | `modules.delivery.limits.concurrentChanges` |
| `FACTORY_CONCURRENT_REVIEWS` | `modules.delivery.limits.concurrentReviews` |
| `FACTORY_ATTEMPTS_PER_TASK` | `modules.delivery.limits.attemptsPerTask` |
| `FACTORY_ISSUES_PER_DAY` | `modules.delivery.limits.issuesPerDay` |
| `FACTORY_RISK_LABELS` | `modules.delivery.limits.riskLabels` (comma-separated) |
| `FACTORY_APP_SLUG` | The App identity. Version 1 has no identity key; this variable is the only source. Without it the login is `mordecai-factory[bot]`. Set by `mordecai init` and `enroll`. Set it with `gh variable set FACTORY_APP_SLUG --body <slug>` for a version 1 file that has no `FACTORY_APP_SLUG` yet. Until it is set, `mordecai explain` shows the identity as `not set yet (mordecai init configures it; until then mordecai-factory[bot])`. |
| `FACTORY_OWNER` | `owner` |

`FACTORY_PAUSED`, the admission settings (`FACTORY_MAX_IN_FLIGHT`, `FACTORY_ACTIVE_HOURS`) and the label overrides (`FACTORY_READY_LABEL`, `FACTORY_BLOCKED_LABEL`) are read from the environment only.

## Legacy shape

A file without `version` is the legacy shape. Its top-level keys are `identity`, `identities`, `roles` (permissions per role), `autonomy`, `limits`, `experts` (`orchestratorPrompt` and `lenses`), `runtime`, `workspace`, `operations`, `delivery.requiredChecks`, `delivery.oneWayPaths`, `identities.<id>.legacyLogins` and `owner`. The files [`examples/web-app.factory.yaml`](../../examples/web-app.factory.yaml) and [`examples/dotfiles.factory.yaml`](../../examples/dotfiles.factory.yaml) show it.

A legacy file may set `delivery.requiredChecks`. The merge gate enforces these checks in addition to the built-in checks.

A legacy file may set `delivery.oneWayPaths`, a list of path globs that keep the human gate (see [One-way paths](one-way-paths.md)), and `identities.<id>.legacyLogins`, a list of bot logins (`name[bot]`) an earlier factory installation acted as. Each is validated when the file loads and defaults to none.

The legacy loader has no defaults. A role that a legacy file leaves out has no permissions, so that role is disabled. A legacy install gets a read-only `modules` view that `explain`, `doctor` and `sync` use:

| Legacy | Module view |
|---|---|
| A reviewer role with permissions | `pullRequestReview` enabled |
| `experts.lenses` not empty | `dailyReview` enabled, `publish: issue` |
| An implementer role with permissions | `delivery` enabled |
| `autonomy.triageMode` (or `promoteIssues: true`) | `delivery.intake` (`handle` for `promoteIssues`) |
| `autonomy.mergeTwoWayDoors` | `delivery.merge` |
| `autonomy.resolveConflicts` | `delivery.conflicts` |
| `operations` map | `operations` |

`doctor`'s setup check passes with either setting: a legacy file with `autonomy.mergeTwoWayDoors: true`, or a version 1 file with `delivery.merge: twoWayDoors`. Turning on two-way-door merges is an owner decision either way.

Converting a legacy file maps each legacy key to a version 1 key:

| Legacy key | Version 1 key |
|---|---|
| `roles` | `modules` (`pullRequestReview`, `delivery`). Permissions that differ from release defaults, and latent grants that no enabled module needs, become `overrides`. |
| `experts` | `modules` (`dailyReview`) |
| `operations` | `modules` (`operations`) |
| `autonomy` | `delivery.intake`, `delivery.merge`, `delivery.conflicts` |
| `limits` | `delivery.limits` |
| `workspace.generatedPaths` | `delivery` |
| `delivery.requiredChecks` | `delivery` |
| `delivery.oneWayPaths` | `delivery.oneWayPaths` |
| `identities.master.legacyLogins` | `overrides.legacyLogins` |
| `owner` | `owner` |
| `identity` | Dropped. The bot login becomes `FACTORY_APP_SLUG`, which conversion requires in the environment and as a repository variable before it runs. |
| `runtime` | `overrides`, when it differs from release defaults |

The conversion checks that the converted file behaves the same as the legacy one. If it does not, the plan prints the difference and `--apply` refuses to write.

To move a legacy install to version 1, see [Migrate from copied workflows](../how-to/migrate-from-copied-workflows.md#convert-factoryyaml-to-version-1). [`examples/v1/web-app.factory.yaml`](../../examples/v1/web-app.factory.yaml) is the legacy web-app file expressed in version 1. It has no identity key, so it equals the legacy policy only when `FACTORY_APP_SLUG=web-app-factory` is set.
