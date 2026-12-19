# One-way paths

A machine merges only what a person could undo by reverting one commit. A change that touches a **one-way door** keeps the human gate: the code reverts, but the data, the tokens or the pipeline do not.

This applies when you set `modules.delivery.merge: twoWayDoors`. With `merge: manual` (the default) Mordecai merges nothing.

**The code is the source of truth.** The generic rules below are copied from `ONE_WAY_PATHS` in [`scripts/factory/automerge-eligibility.ts`](../../scripts/factory/automerge-eligibility.ts). If this page and that file disagree, the file wins. A change to the list is a one-way door itself, and needs the owner's approval in the pull request thread.

A change is a one-way door if any changed file matches any generic rule or any path you declare. Rules are tested against the repository-relative path. The generic rules are regular expressions; yours are globs.

## Generic rules

These hold for any repository. They protect the factory itself.

| Pattern | Why it is one-way |
|---|---|
| `/^factory\.(ya?ml\|json)$/` | the factory authority configuration |
| `/^\.github\//` | the workflows that run the factory |
| `/^scripts\/factory(\/\|$)/` | the factory's own decision code |
| `/^\.factory-runtime(\/\|$)/` | the factory runtime pin |
| `/^\.gitmodules$/` | the factory runtime pin |
| `/^factory-kit(\/\|$)/` | the factory's own decision code |
| `/^\.opencode(\/\|$)/` | the roles' instructions |
| `/^AGENTS\.md$/` | the constitution |
| `/^(package\.json\|pnpm-lock\.yaml)$/` | dependencies |
| `/^scripts\/(ci-gate\|check-pr-closing-keyword)/` | a required check |
| `/^(vitest\|stryker\|playwright)\.config\./` | the measurement itself |

## Add your own

The generic rules know nothing about your layout. A path that matters to you and that no rule names is not protected, so list yours before you enable `twoWayDoors`: database migrations, authentication and token handling, payment code, deploy configuration, the scheduler.

Declare them in `factory.yaml`:

```yaml
version: 1
modules:
  delivery:
    merge: twoWayDoors
    oneWayPaths:
      - db/migrations/
      - src/auth/**
      - deploy/**
      - "**/*.sql"
```

A legacy-shape file spells the same list `delivery.oneWayPaths`.

Glob syntax, tested against the repository-relative path with `/` separators:

| Glob | Matches |
|---|---|
| `*` | any characters except `/` |
| `**` | any characters including `/`; `**/` also matches zero directories |
| `?` | one character except `/` |
| a trailing `/` | everything under that directory |
| anything else | itself, case-sensitive |

Declared paths only add to the generic rules. They can never remove one: a change to `.github/workflows/ci.yml` stays one-way whatever your list says. A glob that is empty, absolute, longer than 200 characters, or that contains `..`, a backslash or a control character is refused when the file loads, with its key path.

## Other conditions to merge

A change that touches no one-way path still merges only when all of these hold. The decision function is `decideFactoryMerge` in the same file.

- The required checks are green on the head. A missing check is not a pass.
- The review verdict is `approve`, is signed, and names that exact head.
- The change is not a draft, not behind its base, has no conflicts, and carries neither `factory:blocked` nor `needs-human`.
- The head branch starts with `factory/`, and the base is `main`.
- The author is the factory App.

The merge uses `--match-head-commit`, so a push between the decision and the merge cannot land untested code.
