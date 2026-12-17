# factory-kit

The JSON Schema and command-line validator for the version 1 `factory.yaml`,
the module shape. A file with `version: 1` names what Mordecai should do in a
repository; everything else comes from the release you pin.

```yaml
version: 1
modules:
  pullRequestReview: {}
```

A file without `version` is the legacy shape. It loads exactly as before and is
not described here.

## Contract

- A module that is absent is disabled. `{}` enables it with the release
  defaults in `scripts/factory/release-defaults.mjs`. A module key with no
  value at all (`dailyReview:`) is an error that tells you to write `{}`.
- Unknown keys are errors, and the message names the key path. The legacy top
  level keys (`identity`, `identities`, `roles`, `autonomy`, `limits`,
  `runtime`, `workspace`) are errors in version 1 and say where their
  replacement lives.
- `owner` is optional; `FACTORY_OWNER` wins.
- `experts` is the map of **custom** experts. Built-in experts (`ux`,
  `security`, `qa`, `tester`, `devops`, `architecture`, `sre`, `product`) need
  no entry. `instructions` is a repository-relative `.md` path without `..`.
- `tools` define MCP tools. `tokenFrom` is the **name** of a secret
  (`SERVICE_CATALOG_TOKEN`), never a value, and may not start with `FACTORY_` or
  `GITHUB_`. Every tool an expert lists must be defined.
- `modules.dailyReview.schedule` is a five-field cron (quote it) and `timezone`
  an IANA name. `experts` entries must be built in or defined under `experts`.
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
[`convocados.factory.yaml`](../examples/v1/convocados.factory.yaml), which
expresses the legacy [`examples/convocados.factory.yaml`](../examples/convocados.factory.yaml).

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
