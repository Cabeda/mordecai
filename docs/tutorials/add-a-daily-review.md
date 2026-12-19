# Add a daily review

You will turn on a scheduled review of your codebase, preview its first report, and then choose how it publishes. It takes about 10 minutes. You need a repository that already has Mordecai installed. If you do not have one, start with [Review your first pull request](review-your-first-pull-request.md).

The daily review never queues work for delivery. It never adds `ready-for-agent`.

## 1. Enable the module

Edit `factory.yaml`:

```yaml
version: 1
modules:
  review: {}
  scheduledReview: {}
```

`{}` means "use this release's defaults": every day at 07:17 UTC, the two default experts (`security` and `architecture`), and `publish: digest`. The other built-in experts are `ux`, `qa`, `tester`, `devops`, `sre` and `product`.

A `factory.yaml` without `version: 1` is refused with `factory.yaml needs a \`version: 1\` line`. Add the line, and use the current module names: `review` and `scheduledReview` (the old names `pullRequestReview` and `dailyReview` are errors).

If the file already has a `scheduledReview:` block, edit it in place. Do not add a second one. A second `scheduledReview:` key fails with:

```text
duplicate key: scheduledReview under modules (line N); it is already enabled above — edit that block instead of adding another
```

`init` does not add a module to an existing `factory.yaml`. If `factory.yaml` exists and does not enable `scheduledReview`, `init` exits 2 and prints:

```text
factory.yaml exists and does not enable scheduledReview. Add this under modules, then run mordecai sync again:
```

Add `scheduledReview: {}` under `modules` as shown above, then run `mordecai sync`.

Quote the schedule if you change it. Mordecai's parser accepts an unquoted cron expression, but it warns:

```text
modules.scheduledReview.schedule: quote it ("* * * * *"); other YAML tools read a leading * as an alias
```

To choose your own schedule, time zone, experts or publishing mode:

```yaml
  scheduledReview:
    schedule: "0 8 * * 1-5"       # quote it: other YAML tools read a leading * as an alias
    timezone: Europe/Lisbon
    experts: [architecture, security]
    publish: summary              # summary | digest | issues | webhook
```

## 2. See what it will do

```sh
mordecai explain --module scheduledReview
```

You get the schedule, the experts, and what it publishes. For `publish: summary`, the `Publishes` line reads:

```text
Publishes    a job summary only; nothing is posted
```

## 3. Regenerate the workflow

```sh
mordecai sync --dry-run --sha <commit> --runtime PATH
mordecai sync --sha <commit> --runtime PATH
```

Pass the same pin you gave `init`. `--dry-run` prints the diff and writes nothing. The second command writes `.github/workflows/mordecai.yml` and prints one summary line, such as `updated .github/workflows/mordecai.yml (+A -D lines)`. The cron expression is written into the file, because GitHub does not read schedules from configuration at run time. A schedule change is therefore a workflow change you review. The `timezone` becomes the schedule item's `timezone:` key. Commit `factory.yaml` and the workflow in one pull request. Merge it.

If the repository was installed with `mordecai init`, the App needs `issues: write` to publish a digest or issues. With `publish: summary` it needs only `issues: read`. If you start with a review-only App, grant the extra permission before you switch off `summary`. See [Permissions](../reference/permissions.md).

## 4. Preview the first report

```sh
mordecai try --repo OWNER/REPO --module scheduledReview
```

`try` dispatches the `daily-review` job in preview mode and prints the link. Preview writes the report to the run's job summary and to an artifact. It makes no GitHub writes.

## 5. Choose how it publishes

| `publish` | Result |
|---|---|
| `summary` | The job summary and an artifact only. |
| `digest` | One issue per day titled `Mordecai daily review YYYY-MM-DD`, labelled `factory:digest`. Today's issue is edited, never duplicated. This is the default. |
| `issues` | One `factory:explored` issue per finding, at most 5 per run, deduplicated by fingerprint, plus the digest that links them. |
| `webhook` | Accepted, not yet active (#151): it publishes only the job summary until then. |

Change the value in `factory.yaml`, run `mordecai sync`, and merge the result. A manual run from the Actions tab can override the mode for that run, using the workflow's words: `preview`, `digest` or `issue`.

Findings are validated against the [expert contract](../reference/expert-contract.md) before anything is published. Text is sanitized, and a result that fails validation is reported and never published.

## Next

- [Add an expert](../how-to/add-an-expert.md).
- [Deliver your first issue](deliver-your-first-issue.md).
