# Consuming Mordecai: the opinionated shape

> For new installs use `mordecai init`; this page documents the legacy copied-workflow install. See the [README](../../README.md) and [Review your first pull request](../tutorials/review-your-first-pull-request.md). To move an existing install, see [Migrate from copied workflows](../how-to/migrate-from-copied-workflows.md).

Mordecai is consumed, not copied. A consumer repo makes six decisions and
inherits everything else; this document is the whole contract, and the
lessons that produced it (Convocados migration, December 2026 — see
`retros/2026-12-10-factory-loops.md` and its follow-ups).

## The six decisions (everything else is inherited)

1. **One policy file.** `factory.yaml` at the repo root is the only
   Mordecai-owned configuration: identity, roles, limits, autonomy,
   one-way doors (via the runtime's defaults + your paths). Start from
   `examples/convocados.factory.yaml` (full) or `examples/dotfiles.factory.yaml`
   (minimal, manual merge only).
2. **Workflows are copied once; their bodies are Mordecai's.** Copy
   `.github/workflows/factory-*.yml` from the pinned Mordecai release. You
   own their triggers forever; the bodies change only when you deliberately
   re-copy on a version bump. Every job that touches the runtime starts with
   the setup-node-shaped pair:

   ```yaml
   - uses: actions/checkout@<sha>            # your repo
   - uses: Cabeda/mordecai/.github/actions/factory-runtime@<sha>  # v1.1.0
     with:
       ref: v1.1.0
   ```

   The action materializes Mordecai at that ref into `.factory-runtime/`
   (gitignored, untracked — nothing can stage over it) and symlinks
   `scripts/factory`, `factory-kit`, `.opencode`. A real consumer directory
   at those paths always wins over the link.
3. **Versions are refs, never vendored trees, never submodules.** Pin
   `@v<major>` (floating, receives compatible updates), `@vX.Y.Z` (exact
   release), or a full SHA (this repo's rule for master-bot workflows).
   Mordecai releases are semver tags; `release.yml` floats `v<major>`.
4. **Gate 1 is the one seam you adapt.** `scripts/factory/gate.sh` is yours:
   copy it out of the runtime and replace the command list with your repo's
   checks. Keep the contract — sequential, exit 0/1, `--base <ref>`,
   `--skip-android`/`--skip-e2e` where meaningful, advisory size cap
   (warn, never escalate). Everything the gate *means* (thresholds are a
   ratchet, never game a metric) is Mordecai's and not adaptable.
5. **Labels are fixed.** `ready-for-agent` (queued — only the owner or the
   trusted promoter applies it), `factory:review` (awaiting human),
   `factory:blocked`, `factory:explored`, `wayfinder:grilling`.
6. **Local dev materializes the same way CI does.** Clone the pinned ref
   into `.factory-runtime/` (bootstrap/install-hooks do this, version-aware:
   the cloned ref is recorded in `.factory-runtime/.mordecai-ref` and
   re-cloned when your pin moves — presence is not version).

## Adoption checklist (~30 minutes, in order)

1. Copy the twelve `factory-*.yml` templates from the Mordecai release you
   pin. Do not carry a local `factory-token` action — templates reference
   `Cabeda/mordecai/.github/actions/factory-token@<ref>` remotely.
2. Drop in `factory.yaml` from the closest example; set `owner`, the App
   login, and your one-way paths.
3. Create the GitHub App (or extend its installation), then set repo
   variables `FACTORY_APP_ID`, `FACTORY_MODEL` (chain head) and secrets
   `FACTORY_APP_KEY`, `FACTORY_REVIEW_KEY`. Start paused:
   `FACTORY_PAUSED=true`.
4. Adapt `gate.sh`'s command list (see Profiles). Add
   `node scripts/factory/check-workflows.mjs --consumer` to its cheap
   checks — it is the guard that would have caught the empty-`with:` outage
   below before push.
5. Create the five labels. Run `factory: setup check` (workflow_dispatch)
   and fix what it reports.
6. Add branch rulesets requiring `CI` + `Factory Review` on `main`.
7. Smoke the config seam credential-free:
   `FACTORY_CONFIG=./factory.yaml node scripts/smoke-config.mjs`
   (from your materialized runtime).
8. Unpause (`FACTORY_PAUSED=false`). File one worthless `docs:` issue,
   label it `ready-for-agent`, and watch one full loop before trusting it
   with real work.

## Profiles (what adaptation actually looks like)

- **Web app** (convocados): gate = lint, typecheck, tests+coverage,
  route-coverage, audit; Android steps skip when the diff cannot touch
  Kotlin. CI adds e2e/builds. One-way doors: workflows, migrations, auth,
  deploy config, `factory.yaml`, the runtime symlinks.
- **Android app** (e.g. pos-mobile): gate = lint (detekt/ktlint), unit
  tests **executed** (compile-only test tasks are a gap, not a gate),
  `assembleDebug` for each flavor/module in the Change. No database, no
  deploy adapter: set `mergeTwoWayDoors: true` only after the gate has
  earned it on a pilot issue.
- **Minimal / config repo** (dotfiles): no deploy, no health adapter,
  manual merge (`mergeTwoWayDoors: false`) until trust is earned. Gate =
  config lint + apply-dry-run where one exists.
- **Mordecai itself**: self-hosted with `factory.yaml` at its root
  (bootstrap policy, paused until its App variables are set). Its gate is
  dependency-free candidate validation (syntax checks, smoke-config over
  every example policy, workflow-schema guard, runtime tests).

## Lessons learned (each cost a review round; now rules)

1. **YAML-valid is not GitHub-loadable.** A childless `with:` is null in
   YAML and a load-time rejection on GitHub — the whole file dies and no
   `CI` check is ever created, blocking every merge in the repo. Scripted
   workflow edits must be followed by a shape check, not a parse:
   `check-workflows.mjs` (universal mode) is in Mordecai's own gate for
   this reason. It fails on all 15 occurrences from the original incident.
2. **Presence is not version.** Any materialization guard keyed on
   "does the file exist" silently keeps a stale runtime across pin bumps.
   Record the ref (`.mordecai-ref`) and re-materialize on mismatch — in
   bootstrap scripts and in CI actions alike.
3. **Branch switches must not be able to move the runtime.** Submodule
   gitlinks move in the index while the tree stays stale; an untracked
   materialized directory cannot. That, not vigilance, is why consumption
   is by action-materialized ref.
4. **Merging `main` into every fix round invalidates the signed review**
   (verdicts name the exact head). Integrate only conflicted Changes;
   Gate 1 already measures against the merge base. (Loop-reduction retro.)
5. **One finding per round is the expensive failure mode.** Reviewers
   classify blocker vs follow-up (follow-ups ride an approval), first
   pass is exhaustive, and implementers enumerate every path through the
   seam before fixing. Mechanical deaths refund their attempt budget.
6. **Reviews are comments, not formal reviews.** GitHub refuses a formal
   review by the App on its own PRs; any prompt/script reading
   `--json reviews` reads an empty list. Read the signed verdict comment.
7. **Consumer-main deltas flow upstream, promptly.** `intake.ts` existed
   only in Convocados' vendored copy after extraction; the migration
   surfaced it as a merge conflict. The runtime is the source of truth:
   port consumer-only runtime changes to Mordecai and cut a minor release
   instead of letting vendored copies diverge again.
8. **Pin bumps are atomic across every pin site**: workflow `uses:` refs,
   `ref:` inputs, `MORDECAI_REF` in bootstrap/install-hooks, local
   clone/materialization, and tests that assert the pin. `check-workflows
   --consumer` catches skew between the first two; the rest is grep.
9. **Deterministic failures get deterministic fixes, not agent rounds.**
   Closing keywords, label writes, and hygiene checks are publisher work;
   agent rounds are for judgement. (Classification of which checks may
   spend rounds is tracked as P1b in the retro.)
10. **Size is advisory, never an owner decision.** Over-cap Changes warn
    and proceed; splitting is the factory's call when coherent.

## Two template generations (current state, honestly)

Tagged releases (v1.0.0, v1.1.0) ship the versioned-ref templates this
document describes, and Convocados consumes those. Mordecai's own `main`
additionally carries the trusted-runtime templates from the onboarding
workstream (immutable runtime revision via `RUNTIME_SHA`, handoff
validation) used for self-hosting. They are not yet converged:
`check-workflows --consumer` passes on a consumer pinning a release and
reports the divergence on main's templates, which is intentional — run
universal mode there. Converging the templates into one generation is a
follow-up owned with the onboarding workstream; until then, pin releases,
don't copy from `main`.

## Bumping the pin

1. Read the release notes. 2. Update every `@<ref>` in
`.github/workflows/`, every `ref:` input, `MORDECAI_REF` in
`scripts/worktree-bootstrap.sh` + `scripts/install-hooks.sh`, and any test
asserting the pin — one commit. 3. Re-copy workflow templates only if the
release notes say bodies changed. 4. Run Gate 1 (check-workflows
`--consumer` included). 5. Push; the fix loop owns the rest.
