# Modular adoption: one App, one `factory.yaml`, one generated workflow

> **Superseded in part.** This is the first design draft. Its module names (`pullRequestReview`, `dailyReview`), its `delivery.intake` and `delivery.merge` keys, its `skills`, `tools` and custom-expert map, and its legacy-shape conversion no longer exist. The schema that ships is in [the `factory.yaml` reference](../../reference/factory-yaml.md); the direction is in [the adoption roadmap](../../explanation/roadmap.md).

Status: implemented in part (2026-12-17); see
[the tickets' implementation status](modular-adoption-tickets.md#implementation-status).
Owner decisions are listed in [Decisions needed](#decisions-needed).

## Problem

A maintainer who wants pull request reviews must currently adopt the whole
delivery loop: twelve copied workflows, a Gate 1 script, delivery labels, a
`Factory Review` ruleset, nine role permission blocks, and a paused activation
flow. The documentation also promises things the installation does not do:

- The README quick start promised automatic merging, but the example it
  installs sets `mergeTwoWayDoors: false`. That is the real mismatch.
- There are two enrollment paths. `bootstrap.sh` uses repository secrets, a
  `Factory` ruleset and a push to main. `mordecai enroll` uses environments,
  two rulesets and a pull request. `doctor` rejects every `bootstrap.sh`
  install ([enrollment.mjs:299](../../../scripts/factory/onboarding/enrollment.mjs)).
- The README says Node ≥ 18, but the runtime and tests need Node 24.
- [examples/dotfiles.factory.yaml](../../../examples/dotfiles.factory.yaml)
  still names `web-app-factory[bot]`.

## Goal

The maintainer's first decision is "what do I want Mordecai to do here?" A
review-only repository needs this configuration and nothing else:

```yaml
version: 1
modules:
  pullRequestReview: {}
```

The first milestone's acceptance test: start from a repository that has its
own CI and an open pull request. The maintainer connects the App, reviews two
small files in one adoption pull request, and gets a review on the open pull
request. They then enable daily review with one YAML edit and preview its
first report.

## Non-goals

- Replacing the delivery loop. Delivery keeps its admission, repair, review and
  merge gates. The module only changes how it is configured and installed.
- Changing the signed verdict format or the merge gate during milestone 1.
- Removing the legacy configuration shape. Existing consumers keep working unchanged.

## Design

### 1. Configuration v1

`factory.yaml` keeps its name. A file with `version: 1` uses the module shape.
A file without `version` is the legacy shape and loads exactly as today.
Detection uses only `version`, never the structure, because top-level
`experts:` means different things in the two shapes.

```yaml
version: 1
owner: your-github-login       # optional; FACTORY_OWNER wins

modules:                       # omitted = disabled; {} = this release's defaults
  pullRequestReview:
    skills: [.agents/skills/api-compatibility]
  dailyReview:
    schedule: "0 8 * * 1-5"    # quoted: the parser treats * as text only when quoted
    timezone: Europe/Lisbon
    experts: [architecture, security]
    publish: issue             # preview | digest | issue
  delivery:
    checks:
      required: ["CI / test"]  # added to the built-in list, never replaces it
    merge: manual              # manual | twoWayDoors

experts:                       # custom experts; built-ins need no entry
  architecture:
    instructions: .github/mordecai/architecture.md
    tools: [serviceCatalog]

tools:
  serviceCatalog:
    type: mcp
    url: https://catalog.internal.example/mcp
    tokenFrom: SERVICE_CATALOG_TOKEN   # a secret name from the owner's allow-list

overrides:                     # advanced; shown by `mordecai explain`
  limits: { concurrentChanges: 1 }
  roles: { reviewer: { model: opencode-go/deepseek-v4.1-flash } }
```

Rules:

- An explicit `null` (a key with no value) is rejected with a message telling
  the maintainer to write `{}`. A module is enabled when its value is a map.
- Unknown keys are errors in v1. The legacy shape keeps its current lenient
  behaviour.
- `factory-kit` owns the v1 JSON Schema and validator. Its current divergent
  `version: 1` contract (`goal`, `agents`, `pipeline`), which no runtime code
  reads, is retired. See decision D1.

#### Normalization

`loadConfig` gains a pure `normalizeConfig(raw, releaseDefaults)` step, run
before `applyFactoryEnvOverrides`. It turns a v1 file into the internal shape
the roughly 20 consuming scripts already read, so none of them change.

| v1 input | Internal output |
|---|---|
| (always) | `identity: master`, `identities.master.login` from `FACTORY_APP_SLUG`, all nine `roles`, `runtime`, `limits`, `workspace` from `release-defaults.mjs` |
| `modules.pullRequestReview` present | reviewer role permissions = the review profile |
| `modules.dailyReview` present | `experts = { orchestratorPrompt: default, lenses: [...] }`; orchestrator role permissions = `issues: write` |
| `modules.delivery` present | implementer, repairer, integrator and janitor permissions = delivery profiles; `autonomy.mergeTwoWayDoors = (merge == twoWayDoors)`; `delivery.requiredChecks` |
| module absent | that module's roles keep their entry with `permissions: {}`, so `resolveRole` and the lists of all bot logins keep working |
| `overrides.*` | merged over the defaults; a permission override can only lower a scope |

The token action already treats role permissions as a ceiling
([factory-token/action.yml:51](../../../.github/actions/factory-token/action.yml)),
so a smaller derived set is always safe. Check that `permissionExceeds`
handles a role with an empty permission map.

#### Permissions each module needs

| Module | GitHub App permissions | Repository setup |
|---|---|---|
| `pullRequestReview` | contents: read, pull requests: write, checks: write, issues: read | environments `factory-publish` and `factory-model`; secrets `FACTORY_APP_KEY`, `FACTORY_REVIEW_KEY`, model key. No labels, ruleset or gate script. |
| `dailyReview` | adds issues: write (only when `publish` is `issue` or `digest`) | the same environments |
| `delivery` | contents: write, pull requests: write, issues: write, checks: write, actions: read | delivery labels, Gate 1 (`scripts/factory/gate.sh` or `checks.required`), the required-checks ruleset, the pilot activation flow |

`installationProblems` changes from "exactly `APP_PERMISSIONS`" to "at least
what the enabled modules need". `init` requests only that set.

### 2. One generated workflow

`mordecai sync` writes `.github/workflows/mordecai.yml` from `factory.yaml`.
The file starts with a header saying it is generated. Each enabled module
becomes one job calling a reusable workflow in a pinned Mordecai release:

```yaml
# Generated by `mordecai sync` from factory.yaml. Do not edit; run `mordecai sync`.
name: mordecai
on:
  pull_request_target: { types: [opened, synchronize, reopened, ready_for_review] }
  workflow_dispatch: { inputs: { pr: { required: false, type: string } } }
permissions: {}
jobs:
  pull-request-review:
    if: github.event_name != 'workflow_dispatch' || inputs.pr != ''
    permissions: { contents: read, issues: read, pull-requests: read }
    uses: OWNER/mordecai/.github/workflows/mordecai-pr-review.yml@<40-hex sha> # v1.7.0
    secrets: inherit
```

- Triggers are the union of the enabled modules' triggers. The daily schedule
  is written into the workflow as a cron. GitHub does not read cron
  expressions from configuration at run time, so a schedule change is a
  workflow diff the maintainer reviews. `timezone` is written as the
  schedule item's `timezone:` key, which GitHub Actions supports since
  March 2026 ([changelog](https://blog.github.com/changelog/2026-03-19-github-actions-late-march-2026-updates/)).
  `actionlint` must accept the key; T1 checks that.
- `uses:` is pinned to a full commit SHA with the tag as a comment, so a
  release upgrade is a one-line reviewable diff (`mordecai sync --upgrade`).
- `mordecai sync --check` exits non-zero when the generated file is out of
  date. The adoption pull request adds it to the consumer's CI.
- Teams that already own their Actions orchestration can call the reusable
  workflows directly. That is the advanced interface, documented in the
  reference section.

Work in this repository: add `mordecai-pr-review.yml`, then
`mordecai-daily-review.yml`, then `mordecai-delivery.yml`, as `workflow_call`
workflows. Build them beside the existing `factory-*.yml` files, which stay in
force for existing consumers and Mordecai until the owner approves a cutover. These
files are one-way doors (`^\.github\/` in `ONE_WAY_PATHS`).

Open questions for the spike ticket (T1), to verify on a scratch repository
before any reusable workflow is merged:

1. Does `vars.*` in a called workflow resolve to the caller repository's
   variables? GitHub's documentation says yes; we have not tested it.
2. Do jobs inside the called workflow that declare `environment:
   factory-publish` get the caller's environment secrets?
3. Does the actions ruleset policy (`factory-actions-policy.json`) apply its
   event restriction to the caller file, the called file, or both?
4. Does `pull_request_target` plus `workflow_call` keep the fork-skip and
   same-repository checks the reviewer has today?

### 3. CLI: `init`, `sync`, `explain`, `try`

All commands live in `bin/mordecai.mjs`. `bootstrap.sh` is deprecated: it
prints a notice pointing to `mordecai init` and keeps working for one major
release. Both paths converge on the `enroll` model (environments, rulesets
created through the API, an adoption pull request instead of a push to main).

| Command | What it does |
|---|---|
| `mordecai init` | 1. Ask for the first capability: review pull requests, review the codebase daily, or deliver approved issues. 2. Connect a bot: use an existing App (`--app-id`, key file) or the manifest creation flow (`register --manifest`), requesting only that capability's permissions. 3. Create environments and secrets, and generate `FACTORY_REVIEW_KEY`. 4. Write `factory.yaml` and the generated workflow, and open the adoption pull request. Its body contains the `explain` output and, for delivery, the CI checks Mordecai will require or the checks that still need configuring. |
| `mordecai try` | After the adoption pull request merges. Review: list open pull requests, dispatch a review for the chosen one, print the link to the result. Daily: dispatch "Run once now" in preview mode and link the report. Delivery: pick one approved issue and run the existing pilot activation (`activate --pilot`). |
| `mordecai sync [--check] [--upgrade]` | Regenerate the workflow and print the diff. Fail with `--check` on drift. Bump the pin with `--upgrade`. |
| `mordecai explain [--module X] [--json]` | Offline, without credentials. Shows what runs, when, with which identity and tools, what it can publish, and who merges. `--module` shows the resolved experts, schedule and the source of each value (release default, `factory.yaml`, or `FACTORY_*` variable). |
| `mordecai doctor` | Existing check, made module-aware: it checks only what the enabled modules need. |

Example `explain` output for the review-only file:

```text
pullRequestReview  enabled (release defaults, mordecai v1.7.0)
  Runs on      pull requests opened, updated, reopened or marked ready, from
               branches in this repository (forks are skipped)
  Identity     acme-mordecai[bot] (GitHub App 123456)
  Model        opencode-go/deepseek-v4.1-flash (release default)
  Publishes    one review comment and a "Factory Review" check per head
  Merges       never. Merges stay with maintainers.
dailyReview  disabled (add `dailyReview: {}` under modules)
delivery     disabled
```

### 4. Daily review

The daily workflow is switched off today because its publisher scripts
(`scripts/daily-review/file-issue.mjs` and `digest.mjs`) do not exist.

- Build the publisher. It validates findings against the expert contract (see
  section 5), then publishes according to `publish`:
  - `preview`: the job summary and an artifact; no GitHub writes. This is what
    `mordecai try` uses.
  - `digest`: one issue per run with the digest.
  - `issue`: one issue per finding, labelled `factory:explored`, deduplicated
    by fingerprint.
- Daily review never adds `ready-for-agent` by itself. Promotion
  (`promotion.ts`) runs only when the delivery module is enabled and its
  triage policy allows it. Today the skill couples the two.
- Replace the repository-specific path rules in `pick-lenses.mjs` with
  `appliesTo` globs on each built-in expert.

### 5. One expert contract

Built-in and custom experts receive a bounded input and return an
`ExpertResult` JSON document. Mordecai validates it, renders it, publishes it
and records which expert ran.

```text
ExpertResult {
  expert: string            // "reviewer", "security", "architecture"
  source: builtin | custom  // custom = default-branch file + content hash
  input: { kind: pullRequest | snapshot, head, patchId? }
  status: completed | failed | skipped
  findings: [{ id, title, severity, blocking, evidence: [{ path, line?, quote? | command? }],
               acceptance?, fingerprint }]
}
```

- Today there are three incompatible shapes: the reviewer's Markdown with a
  regex-recovered ledger, the daily skill's JSON example, and `PilotFinding`
  in `expert-pilot.ts`. The contract replaces all three. The built-in reviewer
  first emits `ExpertResult` beside its Markdown. A renderer produces today's
  comment from it, so the signed verdict format does not change.
- Which experts ran, with their hashes, goes into a signed manifest that
  extends the existing `<!-- factory:reviewed:… -->` marker. A new marker is
  added rather than changing the current one.
- Custom expert instructions and skills are read from the default branch at
  the runtime pin, never from the pull request head. A pull request that
  changes them is a configuration change reviewed like any other.
- Each expert that has tools runs in its own job or container. Only that
  expert's `tokenFrom` secret is in its environment. It emits only an
  `ExpertResult` artifact, and only the publisher job signs. All agents share
  one opencode process today, which is why a container per expert is needed.
- `tokenFrom` must name a secret on an allow-list that the owner sets in the
  trusted `factory-tools` environment. A pull request cannot make Mordecai
  read an arbitrary secret.
- An MCP tool is exposed through a trusted shim started by the runner, the
  same pattern as `expert-evidence.mjs`. The shim holds the token, allows
  read-only methods, and restricts hosts. Tool output is untrusted evidence.
- Before publishing, the publisher strips `<!-- factory:… -->` markers from
  finding text, caps lengths and counts, and checks paths.

### 6. Documentation for the full SDLC

Restructure `docs/` by purpose. Existing files move rather than being
rewritten. Repository-specific material goes under a labelled example.

```text
README.md                         what Mordecai does, the three journeys, links
docs/
  tutorials/
    review-your-first-pull-request.md   init → adoption PR → try (milestone 1 acceptance)
    add-a-daily-review.md               one YAML edit → preview → publish
    deliver-your-first-issue.md         delivery module → pilot issue → merge
  how-to/
    connect-a-github-app.md       existing App or manifest; permissions per module
    write-an-issue-for-delivery.md      the missing issue contract
    review-a-factory-change.md    what factory:review asks of a human; refuse, resume
    approve-a-one-way-door.md
    operate-and-recover.md        pause, resume, budget renewal, blocked triage, rollback
    upgrade-mordecai.md           mordecai sync --upgrade
    add-a-skill.md / add-an-expert.md / add-an-mcp-tool.md
    call-the-reusable-workflows.md      advanced: own the orchestration
  reference/
    factory-yaml.md               v1 schema, defaults, legacy shape, precedence
    cli.md                        init, try, sync, explain, doctor
    expert-contract.md            ExpertResult schema
    permissions.md                per module, per role
    labels-and-states.md
    one-way-paths.md              generated from ONE_WAY_PATHS
  explanation/
    vision.md  how-it-works.md  trust-and-security.md
    glossary.md                   docs/factory/CONTEXT.md, plus one-way/two-way door and round
  factory/                        contributor and owner internals; retros; ADRs
```

Corrections to make immediately, independent of the new interface:

- README: say what the example actually does (merges stay manual until the
  owner enables two-way-door merging), and require Node 24.
- `dotfiles.factory.yaml`: replace `web-app-factory[bot]` with a placeholder.
- Qualify consumer issue numbers with their repository.
- Reconcile the role table (the Reviewer does not push fixes) and the Fixer's
  round limit (three or ten).

## Milestones

1. **M0 — Truth.** Documentation corrections and the reusable workflow spike.
2. **M1 — Review-only adoption.** v1 config, `explain`, `mordecai-pr-review.yml`,
   `sync`, `init` for review, `try` on a pull request, tutorial. Done when the
   acceptance test in [Goal](#goal) passes on a scratch repository.
3. **M2 — Daily review.** Publisher, `mordecai-daily-review.yml`, schedule
   through `sync`, preview, built-in expert selection, tutorial.
4. **M3 — Delivery as a module.** `delivery` mapping, additive required checks,
   `merge: manual | twoWayDoors`, `init` and `try` for delivery, one enrollment
   path, retire `bootstrap.sh`.
5. **M4 — Extensions.** `ExpertResult`, reviewer skills, Markdown experts, MCP
   tools with scoped credentials, release upgrade flow.

## Decisions needed

| # | Decision | Recommendation |
|---|---|---|
| D1 | `factory-kit`'s unused `version: 1` contract | Retire it; `factory-kit` owns the new v1 schema |
| D2 | Add `workflow_call` reusable workflows (one-way door) | Yes, beside the existing workflows; cut over per consumer later |
| D3 | Review-only installs keep `FACTORY_REVIEW_KEY` signing | Yes, so the review history is trusted when delivery is enabled later |
| D4 | `FACTORY_PAUSED` for review-only | Keep it as the global emergency stop; `try` asks before setting it to `false`. Delivery keeps the pilot activation. |
| D5 | Deprecate `bootstrap.sh` in favour of `init` | Yes; converge on the `enroll` model |
| D6 | Daily review never promotes to `ready-for-agent` without the delivery module | Yes |
| D7 | `tokenFrom` allow-list lives in the `factory-tools` environment | Yes |
| D8 | Generated workflow pins `uses:` to a full SHA | Yes, with the tag as a comment |
