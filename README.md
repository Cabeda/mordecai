<p align="center">
  <img src="assets/mordecai.svg" width="180" alt="Mordecai logo">
</p>

# Mordecai

**Mordecai is an autonomous Delivery Factory runtime that turns a labelled GitHub Issue into a reviewed, gated pull request — and merges the reversible ones itself.**

Named for Dungeon Crawler Carl's guildmaster: the trainer who knows the System's
rules and keeps the party pointed at the next floor.

## Quick start — autonomous in under 5 minutes

You need: a GitHub repo you administer, [`gh`](https://cli.github.com/) signed
in (`gh auth login`), Node ≥ 18, and an OpenCode (Go/Zen) API key.

### 1. Run the one-command setup

From your consumer repo's checkout:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/Cabeda/mordecai/v1/scripts/bootstrap.sh)
```

This does everything scriptable for the **minimum master bot** (one GitHub App
shared by all roles):

- copies the `factory: *` workflow templates + trusted-events policy (existing
  files are never overwritten),
- opens GitHub's App-registration page and prints the exact values to paste —
  **this is the only step only you can do**, because GitHub requires your
  browser session: name it `<repo>-factory`, disable the webhook, install it
  on this repo only, and grant Contents / Pull requests / Issues / Checks /
  Discussions `read+write` and Actions `read` (nothing else),
- captures the App ID + downloaded `.pem`, verifies the ID/key pair against
  GitHub, and sets `FACTORY_APP_ID`, `FACTORY_APP_KEY`, `FACTORY_REVIEW_KEY`,
  `FACTORY_MODEL` and `FACTORY_OWNER` (via `gh`),
- writes `factory.yaml` from [`examples/dotfiles.factory.yaml`](examples/dotfiles.factory.yaml)
  with your bot's login and your owner filled in,
- generates a minimal consumer `scripts/factory/gate.sh` (Gate 1) from your
  detected test command (`npm test` / `pytest` / `go test` / …) and links the
  remaining runtime scripts beside it,
- creates the labels (`ready-for-agent`, `factory:review`, `factory:blocked`,
  `factory:explored`, `needs-human`), smoke-tests the config, commits and
  pushes the adoption files to the default branch, applies the
  trusted-events policy, creates the `Factory` branch ruleset (PR required,
  `Factory Review` check bound to your App, zero native approvals), and
  dispatches the `factory: setup check` workflow.

It is idempotent — re-running it resumes wherever a previous run stopped, and
`MORDECAI_NO_PUSH=1` skips the commit/push/activation half if you want to
review the files first.

### 2. Flip the pause switch (after the check is green)

Setup runs paused on purpose (`FACTORY_PAUSED=true`). Once the
`factory: setup check` run is green:

```sh
gh variable set FACTORY_PAUSED --body false
```

### 3. Watch it work

Open an Issue, label it `ready-for-agent`. Mordecai implements it on a
`factory/*` branch, Gate 1 + CI run, the Reviewer publishes a signed
verdict, and the merge gate merges **two-way-door** changes (undo = one
revert) itself. One-way doors — migrations, auth, workflows, dependencies,
deploy config — stop at `needs-human` for you; exhausted budgets stop at
`factory:blocked` with the evidence attached. Pause everything any time with
`gh variable set FACTORY_PAUSED --body true`.

Full operating manual: [`docs/factory/master-bot.md`](docs/factory/master-bot.md)
(split roles into separate bots, operations/recovery, owner decisions) and
[`docs/factory/portability.md`](docs/factory/portability.md) (the extraction
contract).

## How it works

```
ready-for-agent Issue
  → Factory: reproduce, implement, Gate 1, open PR
  → CI (Gate 2) + independent Reviewer (signed verdict on the exact head)
  → findings or red CI: Fixer repairs on the same branch (bounded rounds)
  → Merge gate: green + approved + two-way door → merged by Mordecai
  → anything else → needs-human / factory:blocked, with evidence
```

Every role is an event or a cron; GitHub holds all the state (labels and
comments), so a run can die mid-flight and the next one reads the truth from
the repo. Roles (orchestrator, implementer, repairer, integrator, reviewer,
merger, janitor, operator, sweeper) are primary agents in `.opencode/agents/`,
each minting a short-lived, permission-subset token for its identity — the
model never sees a publication key.

## Reference

- **Layout** — `scripts/factory/` orchestration (admission, attempt/repair,
  reviewer signing + trusted publish, merge gate, operations) including the
  provider-agnostic model chain (`model-chain.mjs`) and the declarative config
  loader (`config.mjs`, `factory-yaml.mjs`); `.github/workflows/factory-*.yml`
  + `.github/actions/factory-token/` + `factory-runtime/` are the GitHub
  Actions entry points consumers adopt; `.opencode/` agents/prompts/skills;
  `docs/factory/` the manual; `examples/` ready consumer policies
  (`convocados.factory.yaml` live, `dotfiles.factory.yaml` no-deploy start).
- **Configuration precedence** (highest first): `FACTORY_*` env vars (incl.
  repo variables workflows bind in) → `factory.yaml` at the consumer root →
  legacy `factory.json`. Mapped env: `FACTORY_MODEL_CHAIN`,
  `FACTORY_MODEL` (chain head), `FACTORY_CONCURRENT_CHANGES`,
  `FACTORY_ATTEMPTS_PER_TASK`, `FACTORY_ISSUES_PER_DAY`, `FACTORY_OWNER`;
  `FACTORY_PAUSED` is env-only. No credentials needed to verify the seam:
  `FACTORY_CONFIG=./factory.yaml node scripts/smoke-config.mjs`.
- **Gate 1 stays consumer-owned**: `scripts/factory/gate.sh` runs your
  validation commands. The runtime shipped here carries Convocados' pnpm gate
  as the reference — adapt the command lines per repo (the bootstrap's
  generated gate is the minimal starting point).
- **Versions** are semver tags on `main`, setup-node shaped: push `vX.Y.Z` →
  release workflow floats `vX`. Consumers pin `@v1` (floating major,
  recommended), `@v1.2.0`, or a full SHA; the runtime materializes at job
  time (`.factory-runtime/` + symlinked `scripts/factory`, `factory-kit`,
  `.opencode` — a consumer's real entry point always wins, with sibling
  runtime files linked individually beside a consumer `gate.sh`). Current
  release: **v1.0.0** (`@v1` floats to it). A release that changes workflow
  bodies must be picked up by re-copying templates; runtime code flows with
  the ref.
- **Status**: Convocados consumes Mordecai live; the same smoke script proves
  the config seam against the Convocados policy and the dotfiles example.

## Mordecai as a consumer

The root `factory.yaml` describes Mordecai's own delivery policy. Validate the
checkout with Node.js 24 and `bash scripts/factory/gate.sh`. CI also runs
`actionlint` and publishes the `CI` check on pull requests.

Enrollment starts paused with one issue slot and manual merges. Leave
`FACTORY_PAUSED` unset or set it to `true` until the owner has reviewed the
trusted runtime, installed the App on this repository, configured its
credentials and model access, and run `factory: setup check`. Keep
`FACTORY_AUTOMERGE` unset or false. App installation and protected branch
configuration are owner actions. Success requires a real
`ready-for-agent` issue, an App-created pull request, and the checks on its
head.

Use the [local App installer and self-delivery runbook](docs/factory/self-delivery.md)
to enroll Mordecai or another selected repository.
