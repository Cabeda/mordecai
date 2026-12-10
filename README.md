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

Mordecai is versioned like `actions/setup-node`: consumers pin a ref —
`@v1` (floating major, recommended), `@v1.2.0` (exact release), or a full
SHA — and the runtime is materialized at job time. No submodule, nothing
vendored into the consumer tree beyond policy and workflow files:

1. Copy `.github/workflows/factory-*.yml` from this repo into the consumer.
   The templates reference `Cabeda/mordecai/.github/actions/factory-token@v1`
   and, after each checkout, `Cabeda/mordecai/.github/actions/factory-runtime@v1`,
   which checks this repo out at the pinned ref into `.factory-runtime/` and
   symlinks `scripts/factory`, `factory-kit`, and `.opencode` (missing entry
   points only — a consumer's real directory always wins). The consumer
   carries exactly two Mordecai-owned things: `factory.yaml` at its root
   (its policy) and the workflow files (their triggers). GATE 1 stays
   consumer-owned: `scripts/factory/gate.sh` runs the consumer's validation
   commands, adapted per repo (Convocados' pnpm/Prisma/Android gate does
   not transfer as-is) — the runtime seam is everything around it.
2. Extend the GitHub App installation to the consumer repo (or register a new
   App); set that repo's `FACTORY_APP_ID` variable and `FACTORY_APP_KEY`
   secret, a fresh `FACTORY_REVIEW_KEY`, and `FACTORY_MODEL` = chain head.
3. Start paused (`FACTORY_PAUSED=true`), apply
   `node scripts/factory/actions-policy.mjs --apply` from a reviewed `main`
   checkout, add branch rulesets requiring `CI` + `Factory Review`, and run
   the `factory: setup check` workflow.
4. Smoke-test the configuration seam without any credentials (locally,
   materialize the runtime the same way the action does — checkout at the
   pinned ref into `.factory-runtime/` and link the three entry points):

   ```sh
   FACTORY_CONFIG=./factory.yaml node scripts/smoke-config.mjs
   ```

## Versions and releases

Releases are semver tags on `main`, setup-node shaped:

- Push `vX.Y.Z` → `.github/workflows/release.yml` creates the GitHub Release
  (generated notes) and floats the major tag `vX` onto the same commit.
- Consumers pin `@v1` to receive compatible v1.x updates by changing
  nothing, `@v1.2.0` for an exact release, or a full SHA for maximum
  reproducibility. A major bump is deliberate: update the `@v1` refs in the
  consumer's workflow files (and the `ref: v1` inputs) after reading the
  release notes. Workflow *bodies* live in the consumer, so a release whose
  workflows change must be picked up by copying the new templates too —
  the runtime (scripts, agents, prompts) always flows with the ref.

Current release: **v1.0.0** (`@v1` floats to it).

## Status

Convocados lands submodule consumption first (migration PR #2307: pinned
submodule at `.factory-runtime/`, symlinked entry points); the follow-up
replaces the submodule checkouts with the `factory-runtime@v1` action the
templates now carry, and drops `.gitmodules`. This repo is proven against
both the Convocados policy and the dotfiles example via the smoke script
above.
