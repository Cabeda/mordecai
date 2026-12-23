# Modular adoption: implementation contract (shared by all work packages)

> **Superseded in part.** This is the first design draft. Its module names (`pullRequestReview`, `dailyReview`), its `delivery.intake` and `delivery.merge` keys, its `skills`, `tools` and custom-expert map, and its legacy-shape conversion no longer exist. The schema that ships is in [the `factory.yaml` reference](../../reference/factory-yaml.md); the direction is in [the adoption roadmap](../../explanation/roadmap.md).

Read [modular-adoption.md](modular-adoption.md) first. This file pins the
interfaces between work packages so they can be built in parallel. If you
must change an interface, say so in your report; do not silently diverge.

Working rules for every work package:

- Work only in the checkout your work package names (branch
  `feat/modular-adoption`). Edit only the files your package owns. Do not
  commit, push, or call GitHub/GitLab APIs that write.
- Node 24, no new npm dependencies in runtime code (`scripts/`). Tests use
  `node:test` and live in `tests/*.test.ts`. Run your own tests with
  `node --test tests/<file>.test.ts`; other packages edit files concurrently,
  so the full gate may be red for reasons outside your package. Also run
  `npx -y -p typescript@5 -p @types/node@24 tsc -p tsconfig.json` (strict) and
  fix errors in your files.
- Treat issue text, PR content and model output as untrusted. Never put a
  secret value in config, logs, generated files or test fixtures.
- Legacy `factory.yaml` files (no `version` key) must behave exactly as today.

## 1. Config v1 (owner: WP1)

`scripts/factory/release-defaults.mjs`

```js
export const BUILTIN_EXPERTS = ["ux", "security", "qa", "tester", "devops", "architecture", "sre", "product"];
export const RELEASE_DEFAULTS = {
  identity, identities, roles /* nine roles, full permission profiles */, runtime, limits, workspace,
  modules: {
    pullRequestReview: { skills: [] },
    dailyReview: { schedule: "17 7 * * *", timezone: "UTC", experts: BUILTIN_EXPERTS, publish: "digest" },
    delivery: { intake: "off", merge: "manual", conflicts: "manual", checks: { required: [] },
                limits: { concurrentChanges: 1, attemptsPerTask: 3, issuesPerDay: 2, riskLabels: [] },
                generatedPaths: [] },
    operations: { url: null, apps: [], recovery: "report" },
  },
};
```

`scripts/factory/modules.mjs`

```js
export const MODULE_NAMES = ["pullRequestReview", "dailyReview", "delivery", "operations"];
export function isV1(raw): boolean                      // raw?.version === 1
export function normalizeConfig(raw, defaults = RELEASE_DEFAULTS): Config
export function legacyModules(config): Modules          // modules view of a legacy config
export function modulePermissions(modules): { [role]: { [scope]: "read"|"write" } }
export function appPermissions(modules): { [scope]: "read"|"write" } // union GitHub App needs
```

`Modules` (always all four keys):

```js
{
  pullRequestReview: { enabled: boolean, skills: string[] },
  dailyReview: { enabled, schedule, timezone, experts: string[], publish: "preview"|"digest"|"issue" },
  delivery: { enabled, intake: "off"|"advise"|"handle", merge: "manual"|"twoWayDoors",
              conflicts: "manual"|"resolve", requiredChecks: string[], limits: {...}, generatedPaths: string[] },
  operations: { enabled, url, apps: string[], recovery: "report"|"restart-once" },
}
```

`normalizeConfig` returns the legacy internal shape (identity, identities,
roles, autonomy, limits, experts{orchestratorPrompt,lenses}, runtime,
workspace, operations?, owner) that existing scripts read, plus:

- `config.version = 1`
- `config.modules: Modules`
- `config.customExperts: { [name]: { instructions: string, tools: string[] } }`
- `config.tools: { [name]: { type: "mcp", url: string, tokenFrom: string } }`
- `config.sources: { [dottedPath]: "default" | "file" }` for every resolved
  module leaf and override (env sources are added by `loadConfig`, value `"env"`).

Mapping: `delivery.intake` → `autonomy.triageMode` (and `promoteIssues =
intake === "handle"`); `merge` → `autonomy.mergeTwoWayDoors`; `conflicts` →
`autonomy.resolveConflicts`; `delivery.limits` → `limits`;
`generatedPaths` → `workspace.generatedPaths`; `requiredChecks` →
`delivery.requiredChecks`; `dailyReview.experts` → `experts.lenses`;
`operations` → legacy `operations {url, apps, recovery}`. Disabled modules
keep their roles with `permissions: {}`. `overrides.{roles,limits,runtime}`
merge last; a role permission override may only lower a scope, except an
explicit owner grant listed in `overrides.roles.<role>.permissions`, which is
allowed and recorded in `sources` as `"file"` (for example
`orchestrator.discussions: write`).

`loadConfig()` in `config.mjs` calls `normalizeConfig` for v1 files before
`applyFactoryEnvOverrides`. For legacy files it sets `config.modules =
legacyModules(config)` and `config.version = 0` but changes nothing else.

Validation errors throw `Error` whose message names the offending key path.

## 2. Workflow generation (owner: WP3)

`scripts/factory/sync/generate.mjs`

```js
export function githubWorkflow(modules, { repository = "OWNER/mordecai", sha, tag }): string
export function gitlabCi(modules, { project = "OWNER/mordecai", sha, tag }): string
export const MODULE_WORKFLOWS  // module -> [{ file: "factory-reviewer.yml", job: "pull-request-review", on: {...}, permissions: {...} }]
```

Module → called workflow in the Mordecai repo (WP4 makes them callable):

- pullRequestReview → `factory-reviewer.yml`
- dailyReview → `factory-daily.yml`
- delivery → `factory-issue.yml`, `factory-fix-loop.yml`, `factory-janitor.yml`,
  `factory-decisions.yml`, `factory-merge.yml`, `factory-automerge.yml`, `factory-sweep.yml`
- operations → `factory-operations.yml`

`scripts/factory/sync/cli.mjs` exports `main(argv): Promise<number>` (exit code)
implementing `mordecai sync [--check] [--upgrade TAG] [--forge github|gitlab] [--migrate] [--dry-run]`.

## 3. Callable workflows (owner: WP4)

Each workflow listed in §2 gains `on.workflow_call` with `inputs` mirroring its
`workflow_dispatch` inputs and declared `secrets` (all optional). Direct
triggers and behaviour stay identical. Inside these workflows, nothing may
depend on `github.workflow` (it is the caller's name under `workflow_call`)
and no `uses: ./...` may point at the caller's workspace unless the runtime
was checked out there first.

## 4. Expert contract and daily publisher (owner: WP5)

`scripts/factory/expert-result.mjs`

```js
export const EXPERT_RESULT_SCHEMA   // JSON Schema object
export function validateExpertResult(value): { ok: true, value } | { ok: false, errors: string[] }
export function sanitizeText(s, maxLength): string   // strips <!-- factory:... --> markers, control chars, caps length
```

`scripts/daily-review/file-issue.mjs`, `scripts/daily-review/digest.mjs`:
the CLIs `factory-daily.yml` already calls, with `--publish preview|digest|issue`.

## 5. Forge port (owner: WP6)

`scripts/factory/forge/gitlab.ts` implements the existing `Forge` interface
from `forge/model.ts` via `glab api` (synchronous, like the GitHub adapter).
`tests/forge-contract.ts` exports `forgeContract(name, makeForge)` scenarios
run against memory, GitHub (stubbed `gh`) and GitLab (stubbed `glab`).

## 6. CLI entry points

`bin/mordecai.mjs` dispatches `init`, `try`, `sync`, `explain` to modules
exporting `main(argv): Promise<number>`:

- `scripts/factory/cli/explain.mjs` (WP2)
- `scripts/factory/sync/cli.mjs` (WP3)
- `scripts/factory/cli/init.mjs`, `scripts/factory/cli/try.mjs` (WP9)

The integrator (not a work package) edits `bin/mordecai.mjs`, `package.json`
and `onboard.mjs` usage text.
