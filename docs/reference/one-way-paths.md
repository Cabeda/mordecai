# One-way paths

A machine merges only what a person could undo by reverting one commit. A change that touches a **one-way door** keeps the human gate: the code reverts, but the data, the tokens or the pipeline do not.

This applies when you set `modules.delivery.merge: twoWayDoors`. With `merge: manual` (the default) Mordecai merges nothing.

**The code is the source of truth.** The list below was copied from `ONE_WAY_PATHS` in [`scripts/factory/automerge-eligibility.ts`](../../scripts/factory/automerge-eligibility.ts). If this page and that file disagree, the file wins. Read the file, not this page, before you rely on the list. A change to the list is a one-way door itself, and needs the owner's approval in the pull request thread.

A change is a one-way door if any changed file matches any pattern. Patterns are tested against the repository-relative path. The `i` flag makes a pattern case-insensitive.

Many entries describe Convocados paths (`prisma/`, `src/pages/api/`, `android-app/`, `fly.toml`). They exist because Mordecai first ran there. Check your own layout against the list before you enable `twoWayDoors`. A path that matters to you and that no pattern names is not protected.

| Pattern | Why it is one-way |
|---|---|
| `/^factory\.(ya?ml\|json)$/` | the factory authority configuration |
| `/^prisma\/migrations\//` | a database migration |
| `/^prisma\/schema\.prisma$/` | a schema change |
| `/^src\/lib\/[^/]*(auth\|token\|oauth\|session\|cron\|schedul\|vapid\|apikey\|jwks\|secret\|credential\|admin)[^/]*\.server\.ts$/i` | auth, token or scheduler handling |
| `/^src\/pages\/api\/auth\//` | an auth route |
| `/^src\/pages\/api\/(cron\|internal\|admin)\//` | a privileged route |
| `/^src\/pages\/api\/push\//` | push credentials |
| `/^src\/pages\/api\/.*push[^/]*\.ts$/` | push credentials |
| `/^src\/pages\/api\/me\/(credentials\|api-keys)/` | account credentials |
| `/^src\/lib\/merge[^/]*\.server\.ts$/` | account merging — it hard-deletes users |
| `/(^\|\/)[^/]*(merge\|purge\|delete\|backfill\|invite\|account\|payment\|billing)[^/]*(\/\|$\|\.)/i` | irreversible data or money |
| `/^src\/lib\/invite[^/]*\.server\.ts$/` | invite tokens |
| `/^src\/pages\/api\/events\/\[id\]\/invites\.ts$/` | invite tokens |
| `/^src\/pages\/api\/(me\/calendar-token\|oauth-callback\|invite\/)/` | a token route |
| `/^scheduler\//` | the scheduler service |
| `/^src\/lib\/oauth/` | OAuth and token handling |
| `/^\.github\//` | the workflows that run the factory |
| `/^scripts\/factory(\/\|$)/` | the factory's own decision code |
| `/^\.factory-runtime(\/\|$)/` | the factory runtime pin |
| `/^\.gitmodules$/` | the factory runtime pin |
| `/^factory-kit(\/\|$)/` | the factory's own decision code |
| `/^\.opencode(\/\|$)/` | the roles' instructions |
| `/^AGENTS\.md$/` | the constitution |
| `/^(package\.json\|pnpm-lock\.yaml)$/` | dependencies |
| `/^android-app\/(gradle\|libs\.versions\.toml\|.*\.gradle\.kts?$)/` | the Android build |
| `/^(fly\.toml\|Dockerfile\|deploy\/\|litestream\.ya?ml$)/` | deploy configuration |
| `/^scripts\/[^/]*(schedul\|backfill\|cron)/i` | the scheduler |
| `/^scripts\/(ci-gate\|check-pr-closing-keyword\|route-coverage)/` | a required check |
| `/^(vitest\|stryker\|playwright)\.config\./` | the measurement itself |

## Other conditions to merge

A change that touches no one-way path still merges only when all of these hold. The decision function is `decideFactoryMerge` in the same file.

- The required checks are green on the head. A missing check is not a pass.
- The review verdict is `approve`, is signed, and names that exact head.
- The change is not a draft, not behind its base, has no conflicts, and carries neither `factory:blocked` nor `needs-human`.
- The head branch starts with `factory/`, and the base is `main`.
- The author is the factory App.

The merge uses `--match-head-commit`, so a push between the decision and the merge cannot land untested code.
