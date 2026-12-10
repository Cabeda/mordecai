# Mordecai — the Delivery Factory runtime

Named for Dungeon Crawler Carl's guildmaster: the trainer who knows the
System's rules and keeps the party pointed at the next floor. Mordecai is the
Delivery Factory orchestration, extracted from the Convocados repo so other
repositories can consume it instead of copying an embedded implementation.

- `scripts/factory/` — orchestration (admission, attempt/repair, reviewer
  signing and trusted publish, merge gate, operations), including the
  provider-agnostic model chain (`model-chain.mjs`) and the declarative
  config loader (`config.mjs`, `factory-yaml.mjs`).
- `.github/workflows/factory-*.yml` + `.github/actions/factory-token/` — the
  GitHub Actions entry points and token minting. These live here as the
  reference templates a consumer adopts.
- `.opencode/` — role agents, prompts, skills, and the model-fallback plugin.
- `docs/factory/` — the operating manual (Start with `README.md`, then
  `master-bot.md` for credential setup, `portability.md` for the extraction
  contract).
- `examples/` — ready consumer policies: `convocados.factory.yaml` (the live
  Convocados policy) and `dotfiles.factory.yaml` (a no-deploy, manual-merge
  starting point).

## Configuration precedence

Highest first (see `scripts/factory/config.mjs`):

1. `FACTORY_*` env vars — includes GitHub repository variables bound into the
   job env by workflows. Mapped: `FACTORY_MODEL_CHAIN`,
   `FACTORY_MODEL` (chain head only), `FACTORY_CONCURRENT_CHANGES`,
   `FACTORY_ATTEMPTS_PER_TASK`, `FACTORY_ISSUES_PER_DAY`, `FACTORY_OWNER`.
2. `factory.yaml` at the consumer repo root (canonical committed policy).
3. `factory.json` — legacy fallback when no yaml exists.

## Consuming from another repo

Current tested consumption pattern: **vendor at a pinned ref** — copy
`scripts/factory/`, `.opencode/`, and the `factory-*.yml` workflows into the
consumer repo, replace `factory.yaml` with the consumer's policy, and adapt
GATE 1 in `scripts/factory/gate.sh` to that repo's validation commands
(Convocados' pnpm/Prisma/Android gate does not transfer as-is). Then:

1. Extend the GitHub App installation to the consumer repo (or register a new
   App); set that repo's `FACTORY_APP_ID` variable and `FACTORY_APP_KEY`
   secret, a fresh `FACTORY_REVIEW_KEY`, and `FACTORY_MODEL` = chain head.
2. Start paused (`FACTORY_PAUSED=true`), apply
   `node scripts/factory/actions-policy.mjs --apply` from a reviewed `main`
   checkout, add branch rulesets requiring `CI` + `Factory Review`, and run
   the `factory: setup check` workflow.
3. Smoke-test the configuration seam without any credentials:

   ```sh
   FACTORY_CONFIG=./factory.yaml node scripts/smoke-config.mjs
   ```

   A checkout-pattern variant (checking this repo out at a pinned ref inside
   a workflow and invoking `scripts/factory/*` by path) works for script
   invocation — the dotfiles smoke workflow is the reference — but the
   OpenCode plugin only auto-loads when `.opencode/plugins/` is vendored
   into the consumer checkout, so vendoring remains the supported path until
   the workflows are converted to reusable workflows (follow-up).

## Status

Convocados is migrating to consume this repo as a pinned submodule at
`.factory-runtime/` (symlinks for `scripts/factory`, `.opencode`, and
`factory-kit`; workflows check out submodules). This repo is proven against
both the Convocados policy and the dotfiles example via the smoke script
above. Converting the workflows to reusable workflows is a follow-up.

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

## CI and GitHub Releases

Runtime checks and workflow lint run on pull requests, merge-queue changes,
and pushes to `main`. The required `CI` check reports both job results.
Pull requests cancel superseded runs.

After CI passes on protected `main`, the release job publishes a GitHub Release
with generated notes and a tag pinned to the tested commit. Conventional
Commits determine the SemVer bump. `feat` increments the minor version,
`fix`, `perf`, and `revert` increment the patch version, and breaking changes
increment the major version. Internal-only commits wait for the next release.

Preview the local plan with `node scripts/release.mjs --plan`. To recover a
failed publication while its commit is still at the tip of `main`, rerun the
failed job or dispatch **CI** on `main` with **publish** selected. The publisher
reuses a matching tag and leaves existing releases intact. GitHub supplies the
source archives for each release.
