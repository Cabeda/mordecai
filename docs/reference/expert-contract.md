# Expert contract

Every expert, built-in or custom, returns one `ExpertResult` JSON document.
Mordecai validates it, renders it and publishes it. The validator is
[`scripts/factory/expert-result.mjs`](../../scripts/factory/expert-result.mjs),
which also exports the JSON Schema as `EXPERT_RESULT_SCHEMA`. It replaces the
reviewer's regex-recovered ledger, the daily skill's JSON example and the
`PilotFinding` shape.

## Shape

```json
{
  "expert": "security",
  "source": "builtin",
  "input": { "kind": "snapshot", "head": "3f2a9c1" },
  "status": "completed",
  "findings": [
    {
      "id": "sec-token-log",
      "title": "Access token is written to the request log",
      "severity": "high",
      "blocking": false,
      "summary": "The auth middleware logs the Authorization header on 401.",
      "evidence": [
        { "path": "src/lib/auth.server.ts", "line": 88, "quote": "log.warn({ headers })" },
        { "command": "npm test -- auth", "output": "1 failing" }
      ],
      "acceptance": ["A test asserts the header is redacted"],
      "fingerprint": "security:src/lib/auth.server.ts:token-log",
      "autonomy": { "door": "two-way", "rollback": "Revert the commit", "decisions": [] },
      "confidence": "high",
      "cost": "S"
    }
  ]
}
```

| Field | Rule |
|---|---|
| `expert` | Name, `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`. |
| `source` | `builtin`, or `custom` (a default-branch file). `custom` requires `sourceHash` (`sha256:` plus 64 hex digits, or bare hex). |
| `input` | `kind` is `pullRequest` or `snapshot`. `head` is the commit reviewed. `patchId` is optional. |
| `status` | `completed`, `failed` or `skipped`. A `failed` or `skipped` result carries no findings and may give a `reason`. `completed` with no findings is a valid quiet run. |
| `findings[].severity` | `critical`, `high`, `medium`, `low`, `info`. |
| `findings[].blocking` | Boolean. Meaningful for pull-request review; daily review sets `false`. |
| `findings[].evidence` | One to 20 entries. Each is exactly one of `{ path, line?, quote? }` or `{ command, output? }`. |
| `findings[].fingerprint` | The dedupe key, stable across runs. 1 to 200 printable characters without `<` or `>`. Unique within a result. |
| `findings[].autonomy` | `door` is `one-way` or `two-way`. `rollback`, `effects` and `decisions` are optional. |
| `findings[].confidence`, `cost` | `high`/`medium`/`low`, and `S`/`M`/`L`. Optional. |
| `findings[].files`, `repro`, `details` | Optional. `files` (paths a fix touches) and `repro` feed the promotion decision. `details` is `[{ label, text }]` for extra context such as trade-offs or measurements. |
| `notes`, `reason` | Optional free text on the result. |

Unknown keys are dropped. Whatever the validator returns is safe to render.

## Limits and sanitizing

- At most 50 findings per result; title 200 characters; summary 4000; quote 1000; 20 evidence entries.
- Paths are repo-relative: no leading `/`, no `..`, no empty or `.` segments, no backslashes or drive letters.
- Every free-text field goes through `sanitizeText(text, maxLength)`. It removes
  - `<!-- factory:... -->` markers and every other HTML comment, including ones assembled by deleting an inner comment or an unterminated `<!--`;
  - ANSI escapes, control characters, bidi overrides and zero-width characters;
  - live mentions: `@name` becomes `@\u200bname`, so publishing never pings a user or team;
  and then caps the length. A model therefore cannot forge a signed marker or a deduplication marker.
- A document that breaks a structural rule or a cap is rejected whole. It is reported, never published.

## Legacy daily findings

The daily skill's earlier shape (`{ "findings": [...] }` or a bare array, with `role`,
`P0`-`P3`, string evidence) still validates. `fromLegacyDailyFinding()` maps one entry and
`parseExpertResults()` accepts every supported `findings.json` shape:

| Legacy | ExpertResult |
|---|---|
| `role` | `expert`, one result per role, `source: builtin`, `input.kind: snapshot` |
| `P0` / `P1` / `P2` / `P3` | `critical` / `high` / `medium` / `low` |
| `"src/a.ts:95 — text"` | `{ path, line, quote }` |
| other evidence strings | `{ command: "observation", output }` |
| `pillar`, `whyNow`, `tradeoffs`, `blastRadius`, `measurement`, `research`, `prototype` | `details` |

Nothing is invented: a legacy entry without a fingerprint or evidence is invalid.

## Daily publisher

`scripts/daily-review/file-issue.mjs` reads `findings.json` on stdin and
`scripts/daily-review/digest.mjs` reads `digest.md` on stdin, exactly as
`factory-daily.yml` calls them. `--publish` (or `FACTORY_DAILY_PUBLISH`, or
`modules.scheduledReview.publish`, default `digest`) selects. The flag and the variable use the
workflows' words (`preview`, `digest`, `issue`); the configuration's `summary`, `digest`, `issues`
and `webhook` map to `preview`, `digest`, `issue` and `preview` (`webhook` has no runtime yet, #151):

| Mode | Behaviour |
|---|---|
| `preview` | No GitHub access. Markdown goes to `$GITHUB_STEP_SUMMARY`, or stdout. |
| `digest` | `file-issue.mjs` files nothing. `digest.mjs` creates one issue titled `Mordecai daily review YYYY-MM-DD`, labelled `factory:digest`, or edits today's. |
| `issue` | `file-issue.mjs` files one `factory:explored` issue per finding, then `digest.mjs` publishes the digest, which links the result. |

Rules for both publishers:

- A marker counts only on an issue authored by the `orchestrator` role's login in `factory.yaml`. A forged marker from anyone else is ignored.
- Finding issues carry `<!-- factory:daily-finding:<sha256(fingerprint)[:32]> -->`. A finding is skipped when such an issue is open, or was closed within 30 days.
- The digest carries `<!-- factory:daily-digest:YYYY-MM-DD -->`.
- At most `FACTORY_DAILY_MAX_ISSUES` issues per run (default 5), highest severity then lowest cost first. The rest are deferred in the digest.
- Findings below the bar (`low`/`info`, `low` confidence, cost `L` unless `critical`, or missing the role-specific evidence in the daily skill) are deferred, not filed.
- A result that fails validation appears in the digest as "expert X returned invalid output" and is not published.
- The publisher never adds `ready-for-agent`. When delivery accepts untriaged work (`modules.triage.mode: handle` with `modules.delivery` enabled), it consults `scripts/factory/promotion.ts` and records on the issue that the evidence bar is met. Delivery decides whether to queue.
- GitHub is reached with `gh api` and argument arrays. Titles and bodies travel in `--input` files, never in arguments.

## See also

- [Add a daily review](../tutorials/add-a-daily-review.md) turns the publisher on.
- [Add an expert](../how-to/add-an-expert.md) says which parts of custom experts run today.
- [`factory.yaml` reference](factory-yaml.md) defines `modules.scheduledReview.publish`.
