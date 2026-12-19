# `factory.yaml`

`factory.yaml` at the repository root is the only Mordecai configuration you commit. It has one shape: `version: 1`. You list the modules you want. Everything else comes from the Mordecai release you pin. A file without `version: 1` is refused; there is no older shape to fall back to.

Sources of truth: [`scripts/factory/modules.mjs`](../../scripts/factory/modules.mjs) (validation and normalization), [`scripts/factory/release-defaults.mjs`](../../scripts/factory/release-defaults.mjs) (defaults) and [`scripts/factory/config.mjs`](../../scripts/factory/config.mjs) (loading and precedence). The JSON Schema for editors is [`factory-kit/config.schema.json`](../../factory-kit/config.schema.json). Examples: [`examples/v1/`](../../examples/v1).

Check any file offline with `FACTORY_CONFIG=path/to/factory.yaml mordecai explain`. It prints the resolved result. `--json` prints the same facts as JSON. Where a value can come from more than one place, `explain` says which (for example `release default`, or the `FACTORY_*` variable that set it). With no `factory.yaml` in the directory, `explain` stops with ``No factory.yaml in <dir>. Run `mordecai init --module review --sha <commit> --runtime PATH` to start, or set FACTORY_CONFIG.``

## Rules

- A module is enabled when its key is present with a map as its value. Write `{}` for "this release's defaults". Remove the key to disable the module.
- A key with no value (`review:` and nothing after it) is an error. The message tells you to write `{}`.
- Unknown keys are errors. The message lists the allowed keys and, when one is close, says which you may have meant.
- A key from the old shape is an error that names its replacement: `identity` and `identities` (the App identity comes from `FACTORY_APP_SLUG`), `roles`, `autonomy`, `limits`, `workspace`, `delivery`, `operations`, and `modules.delivery.intake` and `merge` (now `modules.triage` and `modules.merge`). The old module names `pullRequestReview` and `dailyReview` are errors too; they are now `review` and `scheduledReview`, and no alias for the old names exists.
- `tools`, `skills`, `overrides.roles.<role>.model` and the top-level `experts` map are rejected with a pointer to [#157](https://github.com/Cabeda/mordecai/issues/157): nothing reads them, so a file that sets one would promise something that does not happen. Custom experts are Markdown files; see [Custom experts](#custom-experts).
- The parser is a dependency-free YAML subset. Lists of maps are not supported. Mordecai's parser accepts an unquoted cron expression, but other YAML tools read a leading `*` as an alias. Quote cron values.
- The validator reports every problem in one run. Each message starts with the key path, for example `modules.delivery.limits.attemptsPerTask: expected an integer >= 1`.

## Accepted, not yet active

Some keys validate today and do nothing yet, because the runtime that acts on them is not built. They are safe to write: they cannot change what runs. `mordecai explain` prints `accepted, not yet active (#NNN)` next to each one you set, and next to every default of a key that is not active in the `--module` table.

| Keys | Issue |
|---|---|
| `modules.review.comment`, `check`, `include`, `exclude`, `skip`, `trigger`, `catchUp`, `minSeverity`, `maxFindings`, `language`, `limits` | #143 |
| `modules.review.publish` | #144 (until then the review still posts one comment and the `Factory Review` check) |
| `model`, `budget` | #146 |
| `mordecai report`, `mordecai remove` (commands, not keys) | #147 |
| `modules.scheduledReview.limits`, `pauseWhenNoiseAbove` | #150 |
| `labels`, `modules.scheduledReview.sink`, `modules.scheduledReview.publish: webhook` | #151 |
| `modules.botPullRequests`, `modules.merge.scope: bots` | #152 |
| `forge.gitlab` | #153 |
| `modules.triage` as a module of its own (the delivery jobs act on `mode` until then) | #155 |
| `trust` | #156 |
| `inbox` | #158 |
| `modules.review.experts`, and a custom name in `modules.scheduledReview.experts` | #159 |
| `modules.delivery.pilot`, `repair` | no issue assigned yet |

## Schema

```yaml
version: 1                  # required
owner: your-github-login    # optional; FACTORY_OWNER wins

model: { endpoint: https://llm-gateway.example.com/v1, tokenFrom: LLM_TOKEN }   # optional
budget: { monthlyUsd: 20, until: monthly, onExceed: pause }                    # optional
labels: { finding: "type::bug", digest: "type::report", ready: ready-for-agent } # optional
runtime: { repository: example-org/mordecai-mirror }                           # optional
forge: { gitlab: { host: gitlab.example.com, componentPath: platform/mordecai } } # optional
inbox: { mention: [your-github-login] }                                         # optional
trust: { autoPromote: false }                                                   # optional

modules:                    # a module that is absent is disabled
  review:
    publish: summary
    comment: update
    check: none
    include: []
    exclude: []
    skip: { drafts: false, authors: [], labels: [] }
    trigger: [opened, ready_for_review]
    catchUp: off
    minSeverity: info
    # maxFindings, language: en, limits, experts: []
  botPullRequests:
    authors: [renovate[bot], dependabot[bot]]
    action: review
  scheduledReview:
    schedule: "17 7 * * *"
    timezone: UTC
    experts: [security, architecture]
    publish: digest
  triage:
    mode: advise
  delivery:
    pilot: false
    repair: true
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
    reportFactoryDefects: false
  merge:
    scope: bots
  operations:
    url: https://example.com/health   # required when operations is enabled
    apps: []
    recovery: report

overrides: {}               # advanced; see below
```

The values shown are the release defaults. Only `operations.url` has none. A key with no default (`maxFindings`, `limits`, `sink.webhook`, `pauseWhenNoiseAbove`) means "no limit" or "not set".

### `owner`

A GitHub login. `FACTORY_OWNER` overrides it. The owner is the account whose `/factory resume` and `/factory agree` comments count. A repository can leave `owner` out of `factory.yaml` and set the `FACTORY_OWNER` repository variable instead; Mordecai's own `factory.yaml` does.

### `model`

Send model calls to your own endpoint instead of the default provider. Both keys are required. Accepted, not yet active (#146).

| Key | Type | Notes |
|---|---|---|
| `endpoint` | `https` URL | No credentials, query string or fragment. |
| `tokenFrom` | secret **name**, `UPPER_SNAKE_CASE` | The secret that holds the token, never the token. Must not start with `FACTORY_` or `GITHUB_`. |

```yaml
model: { endpoint: https://llm-gateway.example.com/v1, tokenFrom: LLM_TOKEN }
```

`explain` prints `model calls go to llm-gateway.example.com instead of the default provider` and `the model token is read from the secret LLM_TOKEN`.

### `budget`

A spending cap. When it is reached a run is skipped and the reason is recorded; nothing else stops. Accepted, not yet active (#146).

| Key | Type | Default | Notes |
|---|---|---|---|
| `monthlyUsd` | number greater than 0 | none, required | US dollars for the budget period. |
| `until` | `monthly`, `quota` | `monthly` | `monthly`: the period is a calendar month. `quota`: the period lasts until the model provider's own quota resets. |
| `onExceed` | `pause` | `pause` | The only action: skip the run and record why. |

```yaml
budget: { monthlyUsd: 20, until: monthly, onExceed: pause }
```

### `labels`

The names your repository uses for Mordecai's logical labels. A GitLab scoped label such as `type::bug` is fine. Accepted, not yet active (#151).

| Key | Default today | Used for |
|---|---|---|
| `finding` | `factory:explored` | The issue filed for a scheduled-review finding. |
| `digest` | `factory:digest` | The digest issue. |
| `ready` | `ready-for-agent` | Offering an issue to delivery. |
| `blocked` | `factory:blocked` | Holding an issue for a decision. |

Each name is at most 255 characters and has no comma.

```yaml
labels: { finding: "type::bug", digest: "type::report", ready: ready-for-agent }
```

### `runtime`

| Key | Type | Notes |
|---|---|---|
| `repository` | `owner/name` | A mirror of the Mordecai repository. `mordecai sync` writes it into every `uses:` line of the generated workflow and checks the pin there. Default: the pin already in the generated file, else the canonical repository. |

```yaml
runtime: { repository: example-org/mordecai-mirror }
```

The runtime pins (`opencode`, `browser`, `modelChain`, `compaction`) are under [`overrides.runtime`](#overrides).

### `forge`

| Key | Type | Notes |
|---|---|---|
| `gitlab.host` | host name, optional port | Where the GitLab components are included from. |
| `gitlab.componentPath` | `group/project` path | The project that holds the components. |

Accepted, not yet active (#153).

```yaml
forge: { gitlab: { host: gitlab.example.com, componentPath: platform/mordecai } }
```

### `inbox`

| Key | Type | Default | Notes |
|---|---|---|---|
| `mention` | list of logins or `org/team` names, without `@` | `[]` | Who is @-mentioned in what Mordecai posts. By default nobody is. |

Accepted, not yet active (#158).

```yaml
inbox: { mention: [your-github-login, example-org/maintainers] }
```

### `trust`

| Key | Type | Notes |
|---|---|---|
| `autoPromote` | `false` | The only accepted value. Mordecai never moves itself to a higher trust level; the owner does. |

Accepted, not yet active (#156).

```yaml
trust: { autoPromote: false }
```

### `modules.review`

Reviews pull requests from branches in this repository. Controls are accepted, not yet active (#143, #144): today every enabled review posts one comment and a `Factory Review` check on each pull request, and the generated workflow has a catch-up pass every 30 minutes.

| Key | Type | Default | Notes |
|---|---|---|---|
| `publish` | `summary`, `comment` | `summary` | `summary` writes only the job summary: no comment, no check, no label (#144). |
| `comment` | `update`, `new`, `none` | `update` | `update` keeps one comment and edits it. `new` posts a comment on every run. |
| `check` | `none`, `neutral`, or a check name | `none` | `neutral` reports a neutral check. Any other value is the name of the check context. |
| `include` | list of path globs | `[]` | Review only files that match. Empty reviews every file. |
| `exclude` | list of path globs | `[]` | Leave files that match out. |
| `skip.drafts` | boolean | `false` | |
| `skip.authors` | list of logins | `[]` | `renovate[bot]` is a valid login. |
| `skip.labels` | list of labels | `[]` | |
| `trigger` | list, at least one | `[opened, ready_for_review]` | `opened`, `ready_for_review`, `push`, `manual` or `label:<name>`. |
| `catchUp` | `off`, `hourly` or a 5-field cron | `off` | A pass that picks up pull requests whose events GitHub did not deliver. |
| `minSeverity` | `critical`, `high`, `medium`, `low`, `info` | `info` | Findings below it are dropped. |
| `maxFindings` | integer ≥ 1 | no limit | |
| `language` | language tag such as `en`, `pt-PT` | `en` | The language of the review. |
| `limits.reviewsPerDay` | integer ≥ 1 | no limit | Later reviews are skipped and the reason recorded. |
| `limits.maxDiffLines` | integer ≥ 1 | no limit | A larger diff is skipped and the reason recorded. |
| `experts` | list of expert names | `[]` | Built-in experts or [custom experts](#custom-experts) (#159). |

Path globs use `*`, `**`, `?` and a trailing `/`, as in [one-way paths](one-way-paths.md).

```yaml
modules:
  review:
    publish: comment
    comment: update
    check: neutral
    include: [services/payments/**]
    exclude: ["**/*.lock", "**/generated/**"]
    skip: { drafts: true, authors: [renovate[bot]], labels: [no-ai-review] }
    trigger: [opened, ready_for_review, label:ai-review]
    catchUp: hourly
    minSeverity: medium
    maxFindings: 5
    language: en
    limits: { reviewsPerDay: 20, maxDiffLines: 1500 }
```

### `modules.botPullRequests`

A lane for dependency-bot pull requests. Accepted, not yet active (#152).

| Key | Type | Default | Notes |
|---|---|---|---|
| `authors` | list of logins, at least one | `[renovate[bot], dependabot[bot]]` | |
| `action` | `review`, `label`, `merge-when-green` | `review` | `merge-when-green` needs [`modules.merge`](#modulesmerge). |

```yaml
modules:
  botPullRequests: { authors: [renovate[bot]], action: label }
```

### `modules.scheduledReview`

Runs experts over the default branch on a schedule.

| Key | Type | Default | Notes |
|---|---|---|---|
| `schedule` | 5-field cron | `"17 7 * * *"` | Written into the generated workflow. Day-of-week and month names (`MON`, `JAN`) are accepted. Ranges must ascend. |
| `timezone` | IANA zone | `UTC` | Written as the schedule item's `timezone:` key. |
| `experts` | list, at least one | `[security, architecture]` | Built-in names, or [custom experts](#custom-experts). No duplicates. |
| `publish` | `summary`, `digest`, `issues`, `webhook` | `digest` | `summary` writes only the job summary. `digest` files one issue per day. `issues` files one issue per finding and the digest. `webhook` posts to `sink.webhook`; it is accepted, not yet active (#151), and publishes only the job summary until then. |
| `sink.webhook` | `https` URL | none | Where `publish: webhook` posts. Required with `publish: webhook`. Accepted, not yet active (#151). |
| `limits.maxFindings` | integer ≥ 1 | no limit | Accepted, not yet active (#150). |
| `pauseWhenNoiseAbove` | number from 0 to 1 | never | Pause the review when more than this share of findings is closed as noise. Accepted, not yet active (#150). |

Built-in experts: `ux`, `security`, `qa`, `tester`, `devops`, `architecture`, `sre`, `product`.

```yaml
modules:
  scheduledReview:
    schedule: "0 8 * * 1"
    experts: [security, architecture]
    publish: webhook
    sink: { webhook: https://tracker-bridge.example.com/hooks/mordecai }
    limits: { maxFindings: 5 }
    pauseWhenNoiseAbove: 0.5
```

### `modules.triage`

Assesses new issues. It holds `issues: write` and nothing else. Accepted, not yet active (#155) as a module of its own: until then the delivery jobs act on `mode`, and with no delivery module nothing runs.

| Key | Type | Default | Notes |
|---|---|---|---|
| `mode` | `advise`, `handle` | `advise` | `advise`: Mordecai assesses the backlog on the record and applies the ready label only after the owner comments `/factory agree`. `handle`: Mordecai offers assessed-ready issues itself, and only genuine owner choices escalate, as a question. A repository without triage has no `modules.triage`: a person applies the ready label. |

```yaml
modules:
  triage: { mode: advise }
```

### `modules.delivery`

Implements issues you offer and repairs them. It also runs `review`, because the merge gate is the reviewer's signed verdict.

| Key | Type | Default | Notes |
|---|---|---|---|
| `pilot` | boolean | `false` | Run as a pilot. Accepted, not yet active. |
| `repair` | boolean | `true` | Run the repair loop. Accepted, not yet active. |
| `conflicts` | `manual`, `resolve` | `manual` | `resolve` lets the integrator repair merge conflicts under the same attempt budget. |
| `checks.required` | list of check names | `[]` | Enforced by the merge gate in addition to the built-in list. It never replaces the built-in list. |
| `limits.concurrentChanges` | integer ≥ 1 | `1` | Changes in flight at once. |
| `limits.concurrentReviews` | integer ≥ 1 | no release default; the code uses 3 | Reviews one run fans out to. |
| `limits.attemptsPerTask` | integer ≥ 1 | `3` | The repair-round budget per change. See [Round](../factory/CONTEXT.md#round). |
| `limits.issuesPerDay` | integer ≥ 0 | `2` | New issues admitted per day. |
| `limits.riskLabels` | list of labels, each at most 50 characters, no commas | `[]` | Exclusive risk lanes: at most one issue with each label in flight. |
| `generatedPaths` | list of repository paths | `[]` | Paths the workspace regenerates and ignores. |
| `oneWayPaths` | list of path globs | `[]` | Paths whose changes keep the human gate under [`modules.merge`](#modulesmerge), added to the [built-in one-way paths](one-way-paths.md). It never removes a built-in one. |
| `reportFactoryDefects` | boolean | `false` | Report a defect in the Mordecai runtime as a Discussion in this repository. See [Upstream feedback](../factory/upstream-feedback.md). |

```yaml
modules:
  delivery:
    pilot: true
    repair: false
    conflicts: manual
    checks: { required: ["CI"] }
    limits: { concurrentChanges: 1, attemptsPerTask: 3, issuesPerDay: 2 }
    oneWayPaths: [db/migrations/]
```

### `modules.merge`

Merging needs review: `modules.review` or `modules.delivery` must be enabled.

| Key | Type | Default | Notes |
|---|---|---|---|
| `scope` | `bots`, `twoWayDoors` | `bots` | `bots`: merge dependency-bot pull requests that are green and reviewed; accepted, not yet active (#152). `twoWayDoors`: merge changes that are green, approved on the exact head, and touch no [one-way path](one-way-paths.md). Setting `twoWayDoors` is an owner decision. |

Without `modules.merge`, Mordecai never merges.

```yaml
modules:
  review: {}
  merge: { scope: twoWayDoors }
```

### `modules.operations`

| Key | Type | Default | Notes |
|---|---|---|---|
| `url` | `https` URL | none, required | No credentials, query string or fragment. |
| `apps` | list of names (letters, digits, `.`, `_`, `-`; at most 63 characters) | `[]` | The apps `restart-once` may restart. An app whose name ends in `-scheduler` restarts with `FLY_SCHEDULER_TOKEN`; every other app with `FLY_DEPLOY_TOKEN`. |
| `recovery` | `report`, `restart-once` | `report` | `report` never restarts. `restart-once` restarts each app once per incident. |

### Custom experts

A name in an `experts` list that is not built in refers to a Markdown file in your repository: `.mordecai/experts/<name>.md`. Mordecai checks only that the name is lowercase letters, digits and hyphens, and starts with a letter. It does not read the file yet: custom experts are accepted, not yet active (#159), so a scheduled review that lists only custom experts has nothing to run, and `explain` says so. A custom name that is also a built-in name does not override it.

### `overrides`

Advanced. `mordecai explain` shows what you override.

| Key | Notes |
|---|---|
| `roles.<role>.permissions` | Scope to `read`, `write` or `none`. See below. |
| `limits.<key>` | Same keys and checks as `modules.delivery.limits`. Applies after the module value. |
| `legacyLogins` | List of bot logins (`name[bot]`) an earlier factory installation acted as. Their historical comments and commits still count as the factory's own. Default none. |
| `runtime.opencode`, `runtime.browser` | Pinned version such as `2.4.5`. Defaults `2.4.5` and `0.45.0`. |
| `runtime.modelChain` | Ordered list of `provider/model`. Defaults `opencode-go/muse-ember-1.1-free`, then `opencode-go/deepseek-v4.1-flash`. |
| `runtime.compaction.keepTokens`, `.buffer` | Integer ≥ 1, default `16000`. Percentage string such as `"15%"`, default `"15%"`. |

Role names: `orchestrator`, `implementer`, `repairer`, `integrator`, `reviewer`, `merger`, `janitor`, `operator`, `sweeper`.

Permission overrides follow these rules.

- Lowering is always allowed. You can change `write` to `read`, or `none` to remove a scope.
- You can add a scope that the role's release profile does not have, on any role. The scope must be one of `contents`, `pull_requests`, `issues`, `checks`, `actions`, `discussions` or `statuses`. A repository that files upstream defect reports as discussions grants `orchestrator.discussions: write` this way.
- A role whose module is off can be granted up to its release profile. A permission no enabled module needs can stay as an explicit override, so workflows that gate on the role keep running. `mordecai explain` shows such a role as `enabled by overrides (<scopes>)`.
- You cannot raise a scope that the role's release profile already has. The validator names the key.
- Any other scope is rejected with its key path. This includes `administration`, `workflows`, `secrets`, `organization_*`, `members`, `*_secrets`, `environments` and `repository_hooks`.

`publish: summary` on a scheduled review writes nothing, so it derives only `issues: read` for the orchestrator. An explicit override grant is your decision, so `mordecai explain` shows it as `enabled by overrides (<scopes>)`.

See [Permissions](permissions.md) for what each module derives.

## Precedence

Highest first:

1. `FACTORY_*` environment variables. Repository variables reach Mordecai this way, because workflows bind `vars.FACTORY_*` into the job environment. Empty values count as unset.
2. `factory.yaml` (or the same file as `factory.json`, when no YAML file exists).
3. The release defaults of the pinned Mordecai release.

`FACTORY_CONFIG` selects a file, or a directory, and wins over the project-root lookup.

| Variable | Overrides |
|---|---|
| `FACTORY_MODEL_CHAIN` | `overrides.runtime.modelChain` (the whole chain, comma-separated) |
| `FACTORY_MODEL` | The head of the model chain. It keeps the committed fallbacks. |
| `FACTORY_CONCURRENT_CHANGES` | `modules.delivery.limits.concurrentChanges` |
| `FACTORY_CONCURRENT_REVIEWS` | `modules.delivery.limits.concurrentReviews` |
| `FACTORY_ATTEMPTS_PER_TASK` | `modules.delivery.limits.attemptsPerTask` |
| `FACTORY_ISSUES_PER_DAY` | `modules.delivery.limits.issuesPerDay` |
| `FACTORY_RISK_LABELS` | `modules.delivery.limits.riskLabels` (comma-separated) |
| `FACTORY_APP_SLUG` | The App identity. The file has no identity key; this variable is the only source. Without it the login is `mordecai-factory[bot]`. Set by `mordecai init`. Set it with `gh variable set FACTORY_APP_SLUG --body <slug>` for a file whose repository has no `FACTORY_APP_SLUG` yet. Until it is set, `mordecai explain` shows the identity as `not set (set FACTORY_APP_SLUG: ...; until then mordecai-factory[bot])`. |
| `FACTORY_OWNER` | `owner` |

`FACTORY_PAUSED`, the admission settings (`FACTORY_MAX_IN_FLIGHT`, `FACTORY_ACTIVE_HOURS`) and the label overrides (`FACTORY_READY_LABEL`, `FACTORY_BLOCKED_LABEL`) are read from the environment only.

## Examples

[`examples/v1/review-only.factory.yaml`](../../examples/v1/review-only.factory.yaml) is the smallest useful file. [`examples/v1/web-app.factory.yaml`](../../examples/v1/web-app.factory.yaml) runs delivery with triage, two-way-door merges and operations. [`examples/v1/full.factory.yaml`](../../examples/v1/full.factory.yaml) sets every key once. Mordecai's own [`factory.yaml`](../../factory.yaml) is a version 1 file too.
