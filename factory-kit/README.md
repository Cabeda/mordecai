# factory-kit

The JSON Schema and command-line validator for the version 1 `factory.yaml`,
the module shape. A file with `version: 1` names what Mordecai should do in a
repository; everything else comes from the release you pin.

```yaml
version: 1
modules:
  review: {}
```

A file without `version: 1` is refused.

## Contract

- A module that is absent is disabled. `{}` enables it with the release
  defaults in `scripts/factory/release-defaults.mjs`. A module key with no
  value at all (`scheduledReview:`) is an error that tells you to write `{}`.
  The modules are `review`, `botPullRequests`, `scheduledReview`, `triage`,
  `delivery`, `merge` and `operations`.
- Unknown keys are errors, and the message names the key path. The keys of the
  older shape (`identity`, `identities`, `roles`, `autonomy`, `limits`,
  `workspace`) and the old module names (`pullRequestReview`, `dailyReview`)
  are errors that say where their replacement lives. `tools`, `skills`, a
  per-role `model` and the top-level `experts` map are rejected too (#157).
- `owner` is optional; `FACTORY_OWNER` wins.
- `model`, `budget`, `labels`, `runtime`, `forge`, `inbox` and `trust` apply to
  every module. `model.tokenFrom` is the **name** of a secret
  (`LLM_TOKEN`), never a value, and may not start with `FACTORY_` or `GITHUB_`.
- Names in an `experts` list are built-in experts (`ux`, `security`, `qa`,
  `tester`, `devops`, `architecture`, `sre`, `product`) or custom ones in
  `.mordecai/experts/<name>.md`. Only the shape of the name is checked.
- `modules.scheduledReview.schedule` is a five-field cron (quote it) and
  `timezone` an IANA name.
- Some keys are accepted before their runtime exists; `mordecai explain` marks
  each `accepted, not yet active (#NNN)`.
- `overrides` is advanced. A permission override can only lower what the enabled
  modules grant, or add a scope from the allowlist that no release profile
  carries: `contents`, `pull_requests`, `issues`, `checks`, `actions`,
  `discussions` or `statuses` (for example `discussions: write`). Version 1
  files refuse any other scope. `administration`, `workflows` and `secrets` can
  never be granted from this file.

The role permissions, App permissions, and the source of each value (release
default, file, or `FACTORY_*` variable) are computed by
`scripts/factory/modules.mjs`; `mordecai explain` shows them.

Worked files: [`examples/v1/review-only.factory.yaml`](../examples/v1/review-only.factory.yaml),
[`full.factory.yaml`](../examples/v1/full.factory.yaml) and
[`web-app.factory.yaml`](../examples/v1/web-app.factory.yaml).

## Validate

```bash
node factory-kit/src/cli.ts validate --config factory.yaml
```

No install step: the validator parses the file with the runtime's own
dependency-free parser and applies the runtime's own rules, so a file that
validates here loads there. Exit codes: `0` valid · `3` invalid (every problem
printed, one per line, each starting with its key path) · `64` bad usage.

Omitting `--config` selects `factory.yaml`. A missing value, unknown flag,
duplicate flag or trailing argument returns `64`, even if the default file is
valid.

`config.schema.json` gives editors completion and inline errors. It cannot
check that an expert or tool name resolves; the validator does. Point the
editor at it with a first-line comment:

```yaml
# yaml-language-server: $schema=factory-kit/config.schema.json
```

## What this replaces

The earlier experimental `version: 1` contract (`goal`, `agents`, `vcs`,
`pipeline`, `review`, `issues`) had no runtime consumer and has been retired;
see decision D1 in `docs/factory/design/modular-adoption.md`.
